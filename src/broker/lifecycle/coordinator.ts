import type {Store} from '../../storage/store.js';
import type {CooperationMembership,RoomDelivery} from '../../shared/room-model.js';
import {pairMemberIds,partnerOf,type BridgeConfig,type Endpoint,type ModelProfile,type Peer,type RegisterInput,type SessionBinding} from '../../types.js';
import type {Adapters} from '../coordinator.js';
import type {ClaudeReleaseGeneration} from '../../hosts/claude/adapter.js';
import type {DeletedSessions} from '../deleted-sessions.js';
import type {PartnerProfileCoordination} from '../profiles/coordination.js';
import type {BrokerHealthCoordinator} from '../health/coordinator.js';
import type {DeliveryHealth} from '../health/delivery.js';
import type {CodexDaemons} from '../../hosts/codex/codex-daemon.js';
import {takeoverMembershipMatches,type TakeoverReturn,type Takeovers} from '../recovery/takeover.js';
import type {TakeoverPermissions} from '../recovery/takeover-permission.js';
import {hostingRecord,writeHosting,closeHostedWindow,type SessionTransfers} from '../recovery/session-hosting.js';
import {managedRecoveryKey,recoveryAttemptUnsettled,recoveryPrecondition,recoveryResultUncertain,recoveryUserStep,recoveryExitFor,unknownRecoveryUserStep,type ManagedRecovery,type ManagedIncident,type RecoveryAuthorization} from '../recovery/managed-recovery.js';
import {returnLegacyTakeover} from '../recovery/legacy-takeover.js';
import {type ManagedConflict,clearManagedConflict} from '../recovery/managed-conflicts.js';
import {reconcileManagedCodexConflict} from '../../hosts/managed-registration.js';
import {claudeAutoHolds,claudeAutoKey,observeClaudeAuto,type ClaudeAutoFallback} from '../../hosts/claude/claude-auto-mode.js';
import {claudeChild,childHandoff,claudeChildLaunchCause,type ClaudeChildRecord,type ClaudeChildLaunchCause} from '../../hosts/claude/claude-child.js';
import {CLAUDE_LAUNCH_DIAGNOSTICS,CLAUDE_UNRESOLVED_LAUNCH_NOTICE} from '../../hosts/claude/claude-capability.js';
import {assertClaudeSession,assertClaudeUnwatched} from '../../hosts/claude/claude-session.js';
import {CLAUDE_RESUME_FLAG_HOLD,claudeResumeFlagCopy} from '../../hosts/claude/claude-resume.js';
import {isNativeResumeObservation,nativeOwnership,nativeOwnershipRecords,NATIVE_RESUME_HANDBACK,saveNativeOwnership,type NativeOwnership} from '../../process/owned-native.js';
import {sameHostImage} from '../../hosts/host-launch.js';
import {ownedProcesses,ownedRecordState,predatesLinuxBoot} from '../../process/owned-processes.js';
import {creationBootChanged,currentCreationBoot} from '../../process/creation-boot.js';
import {probeProcesses,liveProcess} from '../../process/process.js';
import {hasCodexSocketPath} from '../health/probe.js';
import {managedRuntimes,managedRuntimeState,runtimeFor,reconcileManagedRuntimeConflicts,provedManagedSessionLaunch,type ManagedRuntime} from '../../hosts/managed-runtimes.js';
import {commitCodexLaunchProof} from '../recovery/codex-launch-proof.js';
import {boundCodexRuntime} from '../recovery/duplicate-codex-runtime.js';
import {partnerConfigHome} from '../pairing/pair-restore.js';
import {launchInputFingerprint,parkLaunchFailure,launchReadFailureNeedsRecheck} from '../../hosts/launch-park.js';
import {retryableRestartConfigFailure} from '../../hosts/launch-failure.js';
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
import type {CodexRecycleAcceptance} from '../recovery/codex-recycle.js';
import type {OwnedCodexRoute} from '../../hosts/codex/codex-owned-routes.js';
import {codexSocketAlias} from '../../ipc/unix-socket.js';
import {codexDeliveryHoldText} from '../delivery/codex-delivery-hold-text.js';
import type {SessionProfile} from '../../hosts/codex/codex-session-profile.js';
import {codexRestartPending,exitedRestartProfileSource,pendingCodexRestartSource} from '../../hosts/codex/codex-restart-profile.js';
import {processRetirementsKey,retirementRoute,type ClaudeNativeReservation,type ClaudeNativeRetirement,type NativeRetirementRef,type RetirementRecord} from '../../storage/process-retirements.js';
import {detachedFormationLaunch,finishDetachedFormationLaunch,finishFormationActivation,formationActivation,formationCreationPermission,holdRejectedFormationCreation,updateFormationActivation,
  verifyFormationActivationOrigin,verifyFormationActivationTarget,type FormationActivation} from '../rooms/formation-activation.js';
import {bindImplicitPartnerCreation,clearImplicitPartner,implicitPartner,implicitPartnerOrigins,implicitPartnerPending,implicitPartnerWork,markImplicitPartnerCreation,resetImplicitPartnerCreation} from '../pairing/implicit-partner.js';
import {implicitPartnerMayHaveStarted} from '../../storage/settings.js';
import {markOwnedCreationAbsent,ownedCreationWasAbsent} from '../../hosts/owned-launch-policy.js';
import {reloadOutcome,MOD_RELOAD_SETTLE_MS,type ModReloadEvidence} from '../../integration/mod/mod-reload.js';
import {legacyOwnedModReloadStatus,matchesModSource,matchModRefreshPermissions,MOD_RESUME_IDENTITY_HOLD,modResumeIdentityText,modOpenStopUnconfirmed,modRefreshPermissions,modRefreshRecoveryReason,modRefreshStatusView,modStopUnsettled,ownedModRefresh,pendingOwnedModLaunch,pendingOwnedModStop,writeOwnedModRefresh,type ModStopActuator,type OwnedModRefresh} from '../../integration/mod/owned-mod-refresh.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {VERSION} from '../../version.js';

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
}
interface LifecycleHooks {
  stopped():boolean;
  producersPaused():boolean;
  startupBlocked?(id:string):boolean;
  startupRecoveryBlocked?(id:string):boolean;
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
}
export type StoredLaunchProof=ManagedIncident['proof']&{sessionId:string;restorePairId?:string};
const CLAUDE_OPEN_WAIT_MS=10000;
const validModUuid=(value:string|undefined)=>!!value&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const resultConfigMatches=(proof:{sessionId?:string;configHome?:string;profileId?:string;executable?:string}|undefined,value:OwnedModRefresh)=>
  proof?.sessionId===value.sessionId&&!!proof.configHome&&!!value.affinity?.configHome&&sameDirectory(proof.configHome,value.affinity.configHome)&&
  (!value.affinity.profileId||value.affinity.profileId===proof.profileId)&&
  (!value.affinity.executable||!!proof.executable&&sameHostImage(value.affinity.executable,proof.executable,'claude'));
const MOD_REFRESH_WORKLOAD_PROOF_MS=5000;

export function codexRequester(store:Store,peer:Peer):string|undefined{const pair=store.pairFor(peer.id);return pair?store.peer(pair.claude).sessionId??undefined:undefined;}
function legacyRetirementHost(peer:Peer):boolean{return peer.host==='claude'||peer.host==='codex';}
interface OwnedReleaseResult {notes:string[];nativeRetirement?:NativeRetirementRef}
function matchesClaudeLease(binding:SessionBinding|undefined,sessionId:string|null,source:Pick<Endpoint,'bindingEpoch'|'pid'|'procStart'>):binding is SessionBinding{
  return !!binding&&binding.host==='claude'&&binding.sessionId===sessionId&&
    binding.epoch===source.bindingEpoch&&binding.pid===source.pid&&binding.procStart===source.procStart;
}
export function isCodexIdentityError(error:unknown):error is BridgeError{return error instanceof BridgeError&&error.code.startsWith('codex_identity_');}


export class BrokerLifecycleCoordinator {
  private memberRecoveries=new Map<string,Promise<boolean>>();
  private modRefreshPreflights=new Map<string,Promise<boolean>>();
  private restoringMembers=new Set<string>();
  private recoveryDeliveryWaits=new WeakSet<Promise<boolean>>();
  private preparing=new Map<string,Promise<ClaudeChildLaunchCause|void>>();
  private creationChecks=new Map<string,Promise<void>>();
  private retiring=new Set<string>();
  private releases=new Map<string,Promise<OwnedReleaseResult>>();
  private retryAt=new Map<string,number>();
  private recoveryFailures=new Map<string,number>();
  private recoveryAt=new Map<string,number>();
  private subscriptionHolds=new Map<string,{leaseId:string;code:'takeover_unverified'|'owned_subscription_waiting';reason:string;retryAt:number}>();
  private parkChecks=new Map<string,number>();
  private fastObserving?:Promise<void>;
  private restarting=new Map<string,number>();
  private restartChecks=new Map<string,object>();
  readonly transportMigrations:TransportMigrations;
  readonly codexRecycle:CodexRecycleControl;
  constructor(private readonly environment:LifecycleEnvironment,private readonly services:LifecycleServices,private readonly hooks:LifecycleHooks){
    this.transportMigrations=new TransportMigrations(environment.store);
    this.codexRecycle=new CodexRecycleControl({store:environment.store,home:environment.home,codex:environment.adapters.codex,
      recovery:services.managedRecovery,delivery:services.deliveryHealth,stopped:()=>hooks.stopped()||hooks.producersPaused(),
      scope:(room,peer)=>{const pair=environment.store.pairFor(peer.id);return pair?services.runtimeHealth.noticeScope(pair,peer):hooks.roomNoticeScope?.(peer)??room.id;},
      incident:peer=>this.recoveryIncident(peer),
      noExternalHolder:peer=>this.assertNoLiveSessionHolder(peer),fold:(peer,receipt)=>hooks.foldRecycleReceipt?.(peer,receipt)});
  }
  private enabled(id:string):boolean{const peer=this.environment.store.getPeer(id);return !!peer&&hostEnabled(this.environment.config,peer.host)&&memberEnabled(this.environment.store,peer);}
  private requireEnabled(peer:Peer):void{requireHostEnabled(this.environment.config,peer.host);requireMemberEnabled(this.environment.store,peer);}
  private async pumpStage(stage:string,work:()=>unknown|Promise<unknown>):Promise<boolean>{return this.environment.store.faults.run(stage,work);}
  private background(stage:string,work:()=>unknown|Promise<unknown>):void{
    if(this.hooks.producersPaused())return;
    void this.services.runtimeHealth.trackHealth(this.pumpStage(stage,work));
  }
  get pending():boolean{return !!(this.memberRecoveries.size||this.modRefreshPreflights.size||this.fastObserving||this.preparing.size||this.creationChecks.size||this.restarting.size||this.restartChecks.size||this.releases.size||this.codexRecycle.pending());}
  isPreparing(id:string):boolean{return this.preparing.has(id)||this.creationChecks.has(id);}
  isRestarting(id:string):boolean{
    if(this.restarting.has(id)||this.codexRecycle.fenced(id)||this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id))return true;
    const peer=this.environment.store.getPeer(id),refresh=peer&&this.ownedModRefresh(peer);
    return !!refresh?.committed&&!['ready','failed'].includes(refresh.phase);
  }
  isRestartChecking(id:string):boolean{return this.restartChecks.has(id);}
  isRetiring(id:string):boolean{return this.retiring.has(id);}
  deliveryActivationHold(id:string):'startup_route_pending'|'restart_in_progress'|'restart_incomplete'|'peer_retiring'|'session_conflict'|'permission_restore_unverified'|undefined{
    if(this.hooks.startupBlocked?.(id))return'startup_route_pending';
    if(this.services.takeoverPermissions.holdsDelivery(id))return'permission_restore_unverified';
    const hooks=this.hooks.codexHookHold?.(id);if(hooks)return hooks;
    const launch=this.pendingClaudeLaunch(id);
    if(launch?.code&&['claude_mod_permission_changed','claude_mod_permission_unverified','claude_bypass_disabled','claude_inbound_restricted'].includes(launch.code))
      return'permission_restore_unverified';
    if(this.isRestarting(id))return'restart_in_progress';
    const peer=this.environment.store.getPeer(id);
    if(peer&&this.unprovenModResume(peer))return'permission_restore_unverified';
    const refresh=peer&&this.ownedModRefresh(peer);
    if(refresh?.committed&&refresh.phase==='failed'&&!matchesModSource(refresh.source,this.environment.store.endpoint(id))&&
      (!peer||!this.servingPriorMod(peer,refresh)))return'permission_restore_unverified';
    if(peer?.host==='codex'&&peer.owner==='nxbridge'&&peer.sessionId&&codexRestartPending(this.environment.home,id,peer.sessionId))return'restart_incomplete';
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
  preparation(id:string):Promise<ClaudeChildLaunchCause|void>|undefined{return this.preparing.get(id);}
  recoveryWork(id:string):Promise<boolean>|undefined{return this.memberRecoveries.get(id);}
  modRefreshWork(id:string):Promise<boolean>|undefined{return this.modRefreshPreflights.get(id);}
  restoringWork(id:string):Promise<boolean>|undefined{
    if(this.isRestoring(id))return this.modRefreshWork(id)??this.recoveryWork(id);
  }
  async waitForRelease(id:string):Promise<void>{await this.releases.get(id);}
  async waitForReleases():Promise<void>{await Promise.allSettled(this.releases.values());}
  beginRestart(id:string):()=>void{
    this.codexRecycle.requireUnfenced(id);
    if(this.restartChecks.has(id)||this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id))throw new BridgeError('restart_in_progress','这个会话正在检查能不能重启，请稍后再试。');
    return this.holdRestart(id);
  }
  async beginClaudeOpen(peer:Peer,membership:CooperationMembership):Promise<()=>void>{
    const {store}=this.environment,until=performance.now()+CLAUDE_OPEN_WAIT_MS;
    while(true){
      const current=store.getPeer(peer.id);
      if(!current||current.owner!==peer.owner||current.sessionId!==peer.sessionId||!store.membershipMatches(peer.id,membership)||this.hooks.stopped())
        throw new BridgeError('session_changed','等待打开期间原会话或成员归属已经改变。');
      this.requireEnabled(current);
      const stopPending=this.pendingClaudeStop(peer.id);
      const launchPending=this.pendingClaudeLaunch(peer.id);
      if(this.unprovenModResume(current))throw this.modLaunchHold(current,true);
      if(launchPending?.launchOutcomeUnknown)throw this.modLaunchHold(current,true);
      if(!this.isRestarting(peer.id)&&!this.restartChecks.has(peer.id))
        return this.beginRestart(peer.id);
      const remaining=until-performance.now();
      if(remaining<=0){
        if(launchPending)throw this.modLaunchHold(current,true);
        if(stopPending){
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
    return()=>{if(!held)return;held=false;const remaining=this.restarting.get(id)!-1;if(remaining)this.restarting.set(id,remaining);else this.restarting.delete(id);};
  }

  prepareRestart(id:string):{hold:()=>void;release:()=>void}{
    this.codexRecycle.requireUnfenced(id);
    if(this.isRestarting(id)||this.restartChecks.has(id))throw new BridgeError('restart_in_progress','这个会话正在检查能不能重启，请稍后再试。');
    const token={};this.restartChecks.set(id,token);let releaseHold:(()=>void)|undefined;
    return{
      hold:()=>{
        if(this.restartChecks.get(id)!==token)throw new BridgeError('session_changed','重启前的检查已经取消，原会话没有被停止。');
        this.codexRecycle.requireUnfenced(id);
        if(this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id))throw new BridgeError('restart_in_progress','原后台重启结果仍需核验。');
        releaseHold??=this.holdRestart(id);
      },
      release:()=>{if(this.restartChecks.get(id)!==token)return;this.restartChecks.delete(id);releaseHold?.();},
    };
  }
  async requireOpenAllowed(peer:Peer):Promise<void>{
    if(peer.host==='codex')this.codexRecycle.reconcileAuthority(peer);
    this.assertOpenAllowed(peer);
  }
  assertOpenAllowed(peer:Peer):void{this.codexRecycle.requireUnfenced(peer.id);}
  retryPending(id:string):boolean{return (this.retryAt.get(id)??0)>Date.now();}
  delayRetry(id:string,delayMs:number):void{this.retryAt.set(id,Date.now()+delayMs);}
  clearRetryDelay(id:string):void{this.retryAt.delete(id);this.recoveryAt.delete(id);}
  clearBackoff(id:string):void{this.clearRetryDelay(id);this.recoveryFailures.delete(id);}
  launchInputsChanged(id?:string):void{if(id===undefined)this.parkChecks.clear();else this.parkChecks.delete(id);}

  private launchParkHeld(peer:Peer,park:NonNullable<ManagedIncident['launchPark']>,configHome:string,proof:ManagedIncident['proof']):boolean{
    if((this.parkChecks.get(peer.id)??0)>performance.now())return true;
    this.parkChecks.set(peer.id,performance.now()+30000);
    return launchInputFingerprint(this.environment.home,this.environment.config,peer,configHome,proof,park.code)===park.fingerprint;
  }

  async reconcileMembersAtStartup(runtimeEndpoint:(id:string)=>Endpoint|undefined):Promise<void>{
    const {store,adapters}=this.environment;
    for(const peer of store.peers())await this.pumpStage('startup_member:'+peer.id,()=>{
      if(!this.enabled(peer.id))adapters[peer.host].setEnabled?.(peer,runtimeEndpoint(peer.id),false);
      if(peer.host==='codex')this.codexRecycle.reconcileFinishedProfile(peer.id);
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
      for(const peer of peers)if(legacyRetirementHost(peer)&&peer.owner==='nxbridge'&&!store.cooperationFor(peer.id)&&ids.has(peer.id)&&!retained.has(peer.id))
        pending[peer.id]??={attempts:0,nextAt:0};
      this.saveRetirements(pending);
    });
  }

  ownedCodexRoute(id:string):OwnedCodexRoute|undefined{
    if(this.hooks.stopped())return;
    const {store}=this.environment,peer=store.getPeer(id);
    if(!peer?.sessionId||peer.host!=='codex'||peer.owner!=='nxbridge')return;
    const cooperation=store.cooperationFor(id);
    if(!cooperation||cooperation.paused||!this.enabled(id)
      ||this.retiring.has(id)||this.codexRecycle.fenced(id)||store.setting('managedSessionConflict:'+id)
      ||hostingRecord(store,peer)?.released||store.bindings.current(id)?.transitioning)return;
    const endpoint=store.endpoint(id);
    if(endpoint?.mode!=='app-server'||endpoint.daemon||endpoint.pendingContext||!this.services.takeovers.allowsCodexSubscription(peer,endpoint))return;
    return {peer,endpoint};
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
    if(formation?.state==='blocked'||formation?.nextAt&&formation.nextAt>Date.now())
      throw new RuntimeRecoveryHold('room_recovery_held','组队成员暂时暂停启动，原文已保留。');
    if(this.blockUnresolvedNativeLaunch(current)){
      const incident=this.services.managedRecovery.get(current.id),step=incident&&recoveryUserStep(store,current,incident);
      throw new RuntimeRecoveryHold('claude_release_unresolved',CLAUDE_UNRESOLVED_LAUNCH_NOTICE+(step??''));
    }
    if(room.paused||['paused','needsHuman'].includes(current.state)||this.hooks.producersPaused()||this.isRestarting(peer.id))
      throw new RuntimeRecoveryHold('room_recovery_held','房间成员暂时暂停恢复，原文已保留。');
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
    try{await this.prepare(peer,{formation},room);}
    catch(error){
      if(!store.membershipMatches(peer.id,room))throw error;
      const incident=this.services.managedRecovery.get(peer.id);
      if(incident?.pairId===room.id&&incident.sessionId===peer.sessionId&&incident.attempts.at(-1)?.state==='claimed')
        this.services.managedRecovery.settled(incident,error,recoveryResultUncertain(error));
      throw error;
    }
  }

  async reconcileUnregisteredCreation(peer:Peer,mode:'continue'|'retire',authorize:()=>void=()=>{}):Promise<void>{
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
      return this.checkUnregisteredCreation(peer,mode,cooperation,authorize);
    }).finally(()=>{if(this.creationChecks.get(peer.id)===work)this.creationChecks.delete(peer.id);});
    this.creationChecks.set(peer.id,work);
    return work;
  }

  private async checkUnregisteredCreation(peer:Peer,mode:'continue'|'retire',cooperation:CooperationMembership|undefined,authorize:()=>void):Promise<void>{
    const {store,home,adapters}=this.environment,id=peer.id;
    const currentFormation=()=>mode==='continue'?formationActivation(store,id):detachedFormationLaunch(store,id);
    const formation=currentFormation();
    const implicit=implicitPartnerOrigins(store,id).filter(({reservation})=>implicitPartnerMayHaveStarted(reservation));
    const runtimeIds=new Set([formation?.creationRuntimeId,...implicit.map(({reservation})=>reservation.creationRuntimeId)].filter(Boolean));
    const runtimeId=runtimeIds.values().next().value;
    const missing=()=>new RuntimeRecoveryHold('creation_evidence_missing','创建请求可能已提交。缺少可核验的原生归属或退出证据，原任务和预约已保留，暂时无法继续。');
    const guard=()=>{
      const current=store.getPeer(id);
      if(!current||current.owner!=='nxbridge'||current.sessionId||!this.enabled(id)||!store.membershipMatches(id,cooperation)||
        store.bindings.current(id)||this.services.takeovers.get(id)||store.setting('managedSessionConflict:'+id)||hostingRecord(store,current)?.released||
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
          if(peer.host==='codex'&&formation.kind==='new'&&formation.state==='submitted')for(const delivery of store.rooms.holdAttemptedDeliveries(formation.membershipId))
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
        if(!runtime){

          if(mode==='continue'&&formation?.state==='submitted'&&formation.creationRuntimeId&&formation.creationBoot&&!implicit.length&&!records.length){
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
        if((await Promise.all(others.map(({value})=>managedRuntimeState(home,value)))).some(state=>state!=='dead'))throw missing();
        const snapshot=JSON.stringify(others.map(({value})=>value));
        const referenced=(endpoint:Endpoint)=>endpoint.active&&endpoint.peerId!==id&&
          (endpoint.address===runtime.endpoint||endpoint.runtimeId===runtime.id);
        const verify=(threadId?:string)=>{
          guard();
          if(JSON.stringify(memberRuntimes().filter(({value})=>value.id!==runtime.id).map(({value})=>value))!==snapshot||
            store.endpoints().some(referenced)||threadId&&store.peersForSession('codex',threadId).some(other=>other.id!==id&&
            (store.cooperationFor(other.id)||store.endpoint(other.id))))
            throw new BridgeError('runtime_release_pending','原生后台已被另一个成员或窗口引用。');
        };
        verify();
        const note=await adapters.codex.releaseRuntime(store.endpoints().filter(referenced),runtime.endpoint,[peer],{
          runtimeId:runtime.id,unregistered:{peer,guard:verify,settled}
        });
        if(note||!exited)throw new RuntimeRecoveryHold('session_unverified',note??'原 Codex 运行时代次尚未确认退出。');
      }else if(peer.host==='claude'){
        const binding=nativeOwnership(home,id,{includePreviousBoot:true}),child=claudeChild(home,id);
        if(!binding&&!child)throw missing();
        if(mode==='retire'){await adapters.claude.release(peer,undefined,{guard,settled});return;}
        if(binding?.releasedToUser)throw missing();
        if(binding?.phase==='failed'){await adapters.claude.release(peer,undefined,{guard,settled});return;}
        const registration=binding?.handle?await adapters.claude.manualCopyRegistration(peer):
          child?.hasSession?await adapters.claude.discover(child.sessionId,id):undefined;
        guard();
        if(registration){store.adopt(id,registration);return;}
        const identity=nativeOwnership(home,id,{includePreviousBoot:true}),worker=claudeChild(home,id);
        const ownedWorker=worker?.hasSession&&worker.phase!=='user'&&worker.phase!=='handoff';
        const sessionId=identity?.phase==='bound'&&!identity.releasedToUser?identity.sessionId:ownedWorker?worker.sessionId:undefined;
        if(!sessionId)throw missing();
        store.updatePeer(id,{sessionId,state:'offline',launchFailure:undefined});
      }
    }catch(error){
      const current=store.getPeer(id);
      if(error instanceof RuntimeRecoveryHold&&current?.sessionId===null&&current.launchFailure?.code!==error.code&&store.membershipMatches(id,cooperation))
        store.updatePeer(id,{launchFailure:{at:Date.now(),code:error.code,message:error.message}});
      throw error;
    }
  }

  async prepare(peer:Peer,{extraReason,provisional,claimedAttempt,migration,authorization,formation,modRefresh,openingClaude}:{
    extraReason?:string;provisional?:{peerId:string;sessionId:string;authorize?:()=>void;authorizeCreation?:()=>void;beforeCreate?:()=>void;persistDraft?:()=>void};
    claimedAttempt?:string;migration?:TransportMigration;authorization?:RecoveryAuthorization;formation?:FormationActivation;
    modRefresh?:{affinity?:OwnedModRefresh['affinity'];guard:()=>void;claim:(workerLaunchId?:string)=>void};
    openingClaude?:true;
  }={},room?:CooperationMembership):Promise<ClaudeChildLaunchCause|void>{
    if(this.hooks.startupBlocked?.(peer.id))throw new RuntimeRecoveryHold('startup_route_pending','原生历史正在补证，尚未启动或唤醒会话。');
    const {store,adapters}=this.environment;
    this.requireEnabled(peer);
    const refresh=this.ownedModRefresh(peer);
    const normalRefreshRecovery=refresh&&this.modRefreshRecoveryIncident(peer,refresh);
    if(!modRefresh&&(this.pendingClaudeLaunch(peer.id)||this.unprovenModResume(peer)))throw this.modLaunchHold(peer);
    if(this.pendingClaudeStop(peer.id)||refresh?.committed&&refresh.phase!=='ready'&&!modRefresh&&!normalRefreshRecovery&&!(refresh.phase==='failed'&&authorization))
      throw new RuntimeRecoveryHold('claude_mod_restart_pending',(refresh?this.modLaunchStatusView(peer,refresh).status_text?.zh:undefined)??'后台 Claude 插件更新的原生结果仍需核验；nxbridge 会继续核对，原会话和消息保留原状态。');
    if(this.services.takeovers.get(peer.id))throw new BridgeError('foreground_active','前台接管仍在使用原后台，未启动另一运行时。');
    this.codexRecycle.requireUnfenced(peer.id);
    try{this.services.profileCoordination.profiles.initialize(peer);}catch(error){if(!modRefresh&&!normalRefreshRecovery)store.updatePeer(peer.id,{state:'offline',launchFailure:{at:Date.now(),...(error instanceof BridgeError?{code:error.code}:{}),message:describeError(error).slice(0,1200)}});throw error;}
    if(claudeAutoHolds(store,peer))throw new BridgeError('claude_start_pending','自动权限恢复尚未结算，未重复启动原会话；请运行 nxbridge open claude 或 doctor。');
    if(hostingRecord(store,peer)?.released)throw new BridgeError('awaiting_window','后台托管已释放，请按平时方式打开原会话；未自动恢复后台。');
    if(store.endpoint(peer.id)?.pendingContext&&peer.owner==='user')return;
    if(this.hooks.stopped()||this.retiring.has(peer.id)||store.claudeRetirement(peer.id)||!(room?store.membershipMatches(peer.id,room):store.pairFor(peer.id))&&!provisional)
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
    if(retained?.awaitingIdentity||this.services.deletedSessions.pendingCreation(peer.id)){
      if(!paired||provisional)throw implicitPartnerPending();
      await this.reconcileUnregisteredCreation(peer,'continue');
      const resumed=this.preparing.get(peer.id);if(resumed)return resumed;
      peer=store.peer(peer.id);
    }
    if(peer.host==='codex'&&!peer.sessionId&&!retained&&managedRuntimes(this.environment.home).some(({value})=>value.peerId===peer.id&&(value.unregisteredCreation||value.sessionId))){
      await this.reconcileUnregisteredCreation(peer,'continue');
      const resumed=this.preparing.get(peer.id);if(resumed)return resumed;
    }
    const launch=store.setting<StoredLaunchProof>('managedLaunchProof:'+peer.id);
    const activeRuntime=peer.host==='codex'?store.endpoint(peer.id)?.runtimeId:undefined;
    if(peer.host==='codex'&&(!launch?.runtimeId||launch.sessionId!==peer.sessionId||activeRuntime&&(!launch.profileSource||activeRuntime!==launch.runtimeId)))this.rememberManagedLaunch(peer.id);
    const pairId=paired?.id,sessionId=peer.sessionId;
    let createdSessionId:string|undefined,creationMarked=false;
    const guardScope=()=>{
      const current=store.peer(peer.id),pair=store.pairFor(peer.id),sourcePair=provisional?store.pairFor(provisional.peerId):undefined;

      const selected=!!provisional&&!!pair&&pair.id===sourcePair?.id&&partnerOf(pair,peer.id)===provisional.peerId;
      if(!selected)provisional?.authorize?.();
      const intent=provisional?implicitPartner(store,provisional.peerId):undefined;
      this.requireEnabled(current);
      this.codexRecycle.requireUnfenced(current.id);
      if(this.services.takeovers.get(peer.id))throw new BridgeError('foreground_active','前台接管仍在使用原后台，未启动另一运行时。');
      if(claudeAutoHolds(store,current))throw new BridgeError('claude_start_pending','自动权限恢复尚未结算，未重复启动原会话；请运行 nxbridge open claude 或 doctor。');
      const membershipChanged=room?!store.membershipMatches(peer.id,room)||store.cooperationFor(peer.id)?.paused||
        this.hooks.producersPaused()||this.isRestarting(peer.id)&&!claimedAttempt&&!migration&&!modRefresh&&!openingClaude||['paused','needsHuman'].includes(current.state):
        !selected&&pair?.id!==pairId||pair?.paused;
      if(this.hooks.stopped()||membershipChanged||!provisional&&current.sessionId!==(createdSessionId??sessionId)||provisional&&(!this.enabled(provisional.peerId)||store.peer(provisional.peerId).sessionId!==provisional.sessionId||!selected&&(intent?.peerId!==peer.id||intent.sessionId!==provisional.sessionId||store.cooperationFor(provisional.peerId)))||current.owner!==peer.owner||this.retiring.has(peer.id)||store.setting('managedSessionConflict:'+peer.id))throw new BridgeError('session_changed','恢复期间成员、归属或会话已经改变，未启动。');
      if(formation){
        verifyFormationActivationTarget(store,peer.id,formation,createdSessionId??sessionId);

        if(!creationMarked)return verifyFormationActivationOrigin(store,this.environment.config,formation);
      }
    };
    const guard=()=>{guardScope();modRefresh?.guard();};
    let launchCause:ClaudeChildLaunchCause|undefined;
    let recovery=peer.owner==='nxbridge'&&peer.sessionId?this.services.managedRecovery.get(peer.id):undefined;
    const beforeLaunch=async(cause?:ClaudeChildLaunchCause,workerLaunchId?:string)=>{
      guard();await this.assertNoLiveSessionHolder(peer);guard();
      if(!modRefresh&&(this.pendingClaudeLaunch(peer.id)||this.unprovenModResume(peer)))throw this.modLaunchHold(peer);
      if(!provisional&&peer.owner==='nxbridge'&&peer.sessionId){
        if(hostingRecord(store,peer)?.phase==='adopting')return;
        if(modRefresh){modRefresh.claim(workerLaunchId);return;}
        if(migration){this.transportMigrations.launchGuard(migration);return;}
        if(cause==='foreground-handback'){launchCause=cause;return;}
        const incident=this.recoveryIncident(peer,room);

        if(claimedAttempt){
          if(incident.state!=='recovering'||incident.attempts.at(-1)?.id!==claimedAttempt)throw new BridgeError('incident_changed','消息连接恢复的启动额度已改变，未重复启动。');
        }else{this.services.managedRecovery.absent(incident);this.services.managedRecovery.claim(incident,extraReason,authorization);}
        recovery=incident;
      }
    };
    const work=(async()=>{
      if(!peer.sessionId){
        if(room&&formation?.kind!=='new')throw new BridgeError('room_session_required','该房间成员没有可核验的原会话。');
        const source=formation?guardScope():
          provisional?store.peer(provisional.peerId):pairId?store.peer(partnerOf(store.pairFor(peer.id)!,peer.id)):undefined;
        const targetHost=peer.host==='claude'?'claude':'codex';
        const permission=formation?formationCreationPermission(store,formation,source!,targetHost):source?.permission??'unknown';
        const beforeCreate=(scope?:CodexCreationScope)=>{

          if(paired&&!provisional&&!formation){
            guard();
            const requester=store.getPeer(partnerOf(paired,peer.id));
            if(!requester||!this.enabled(requester.id))throw new BridgeError('member_disabled','发起成员或宿主已停用，未继续创建后台。');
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
            if(!creationMarked)updateFormationActivation(store,peer.id,formation,'submitted',undefined,scope?.runtimeId,scope?.boot);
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
          const registration=await adapters.codex.create(peer,source?.host==='claude'?source.sessionId??undefined:codexRequester(store,peer),guard,permission,beforeCreate,
            formation?{allowBypassFallback:false}:undefined);
          if(formation&&store.peer(peer.id).sessionId===registration.sessionId)createdSessionId=registration.sessionId;
          if(formation)guard();
          store.adopt(peer.id,registration);
          createdSessionId=registration.sessionId;
        }
        else{
          store.setSetting('ownedClaudePolicy:'+peer.id,{sessionId:null,inboundAccept:permission!=='bypass'});
          const sessionId=await adapters.claude.create(peer,guard,permission,beforeCreate);
          if(formation&&store.peer(peer.id).sessionId===sessionId)createdSessionId=sessionId;
          if(formation)guard();
          store.setSetting('ownedClaudePolicy:'+peer.id,{sessionId,inboundAccept:permission!=='bypass'});

          store.updatePeer(peer.id,{sessionId});
          createdSessionId=sessionId;
          for(let i=0;i<50;i++){
            if(i===0||i%10===0){const discovered=await adapters.claude.discover(sessionId,peer.id);if(formation)guard();if(discovered)store.adopt(peer.id,discovered);}
            if(store.endpoint(peer.id))return;
            if(this.hooks.stopped())return;await delay(200);
          }
          throw new BridgeError('plugin_unavailable','后台 Claude 已启动，但插件尚未发布 inbox；请运行 doctor。');
        }
      }else if(peer.host==='codex'){
        let readInterruptedHistory:(()=>Promise<SessionProfile|undefined>)|undefined,prepareRoute=guard;
        const attach=async(endpoint:Endpoint)=>{
          try{await adapters.codex.restoreRegisteredRoute(peer,endpoint,()=>({verify:hostingRecord(store,peer)?.phase==='adopting'||this.hooks.codexHookHold?.(peer.id)==='restart_incomplete'||peer.pauseReason==='restart_incomplete'||codexRestartPending(this.environment.home,peer.id,sessionId!),prepare:prepareRoute,readInterruptedHistory}));}
          catch(error){
            const runtime=runtimeFor(this.environment.home,{endpoint:endpoint.address})?.value;
            if(error instanceof RuntimeRecoveryHold||!(error instanceof BridgeError)||error.code!=='policy_verification_incomplete'||peer.owner!=='nxbridge'||!runtime?.dedicated||runtime.peerId!==peer.id||runtime.sessionVerification?.sessionId!==peer.sessionId)throw error;
            await withCodexRestartTiming({kind:'verification_recovery'},timing=>store.event('codex.restart.timing',timing),async()=>{
              traceCodexRestartTarget(peer,endpoint);
              guard();
              const unsettled=room?store.rooms.unsettledSince(room.membershipId!)!==undefined:(()=>{
                const pair=store.pairFor(peer.id)!,counts=store.deliveryCounts(pair.id,partnerOf(pair,peer.id));
                return counts.unknown+counts.sending+counts.runtimeQueued>0;
              })();
              if(unsettled)throw new BridgeError('delivery_unsettled','权限核验被中断且仍有未结算投递，保留原运行时及消息。');
              const result=await adapters.codex.restart(peer,endpoint,()=>timeCodexRestart('guard',guard),{verificationRecovery:true,requesterSession:codexRequester(store,peer)});guard();
              traceCodexRestartReplacement(undefined,result.pid);
              store.deactivate(peer.id,endpoint.epoch);store.event('codex.verification.restarted',{peerId:peer.id,sessionId:peer.sessionId,oldPid:result.oldPid,pid:result.pid});
            },true);
          }
        };
        const previous=this.ownedCodexRoute(peer.id)?.endpoint??store.endpoints(peer.id).filter(e=>e.mode==='app-server'&&(hostingRecord(store,peer)?.phase!=='adopting'||runtimeFor(this.environment.home,{endpoint:e.address})?.value.peerId===peer.id)).sort((a,b)=>a.seenAt-b.seenAt).at(-1);
        if(previous){
          if(await adapters.codex.routeExited(peer,previous)){
            const historyGuard=()=>{
              guard();const active=store.endpoint(peer.id),native=active?.native??active,prior=previous.native??previous;
              if(active&&(active.epoch!==previous.epoch||active.address!==previous.address||active.bindingEpoch!==previous.bindingEpoch||active.runtimeId!==previous.runtimeId||native?.pid!==prior.pid||native?.procStart!==prior.procStart))
                throw new RuntimeRecoveryHold('owned_subscription_waiting','核验退出期间原托管端点已改变，等待重新核验。');
            };
            prepareRoute=historyGuard;
            readInterruptedHistory=async()=>{
              historyGuard();await this.assertNoLiveSessionHolder(peer);historyGuard();
              return adapters.codex.interruptedHistory(peer,previous,historyGuard);
            };
            historyGuard();
            store.deactivate(peer.id,previous.epoch);
          }else try{await attach(previous);return;}catch(error){
            if(isCodexIdentityError(error)){
              guard();
              if(!room){await this.hooks.migrateCodexIdentity(peer,previous,error);return;}
              if(this.hooks.migrateRoomCodexIdentity){await this.hooks.migrateRoomCodexIdentity(peer,previous,error,room);return;}
              throw error;
            }
            if(error instanceof RuntimeRecoveryHold||peer.owner!=='nxbridge')throw error;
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
            const address=await timeCodexRestart('start_replacement',()=>adapters.codex.ensureEndpoint(peer.cwd,peer.id,codexRequester(store,peer),sessionId!,partnerConfigHome(store,peer,proof?.configHome??original?.configHome),beforeLaunch,proof,readInterruptedHistory));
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
        const saved=store.setting<ManagedIncident['proof']&{sessionId:string}>('managedLaunchProof:'+peer.id),interrupted=this.transportMigrations.get(peer.id),affinity=modRefresh?.affinity??(normalRefreshRecovery?refresh.affinity:undefined)??{...(saved?.sessionId===peer.sessionId?saved:{}),configHome:partnerConfigHome(store,peer),...(interrupted?.sessionId===peer.sessionId&&interrupted.attempts&&['unknown','restarting'].includes(interrupted.state)?{modelProfile:interrupted.profile}:{})};
        guard();await adapters.claude.wake(peer,undefined,undefined,beforeLaunch,affinity);guard();
        if(modRefresh)return;
        const registration=await adapters.claude.discover(peer.sessionId,peer.id);
        if(!registration)throw new BridgeError('plugin_unavailable','恢复的 Claude 尚未发布同一会话的 inbox。');
        store.adopt(peer.id,registration);
      }
    })().then(async()=>{if(room)guard();if(modRefresh)return launchCause;await this.verifyOwnedClaudeLaunch(peer.id);if(room)guard();const actual=store.peer(peer.id);if(actual.host==='codex')this.services.profileCoordination.profiles.observed(actual,actual);await this.services.profileCoordination.verifyInitial(actual,true);if(room)guard();await this.services.profileCoordination.reconcile(store.peer(peer.id));if(formation){guard();finishFormationActivation(store,peer.id,formation);}return launchCause;});
    this.preparing.set(peer.id,work);let handoffToTakeover=false;
    try{
      const cause=await work;if(provisional)guard();
      if(retained&&originId&&store.peer(peer.id).sessionId){
        const paired=store.pairFor(peer.id);
        if(paired&&partnerOf(paired,peer.id)===originId)clearImplicitPartner(store,originId,retained.reservation);
      }
      if(peer.host==='codex')this.rememberManagedLaunch(peer.id);
      this.retryAt.delete(peer.id);this.recoveryAt.delete(peer.id);this.recoveryFailures.delete(peer.id);
      if(!migration&&!modRefresh&&!cause&&recovery?.state==='recovering'&&recovery.sessionId===sessionId&&recovery.pairId===store.cooperationFor(peer.id)?.id&&
        (!room||store.membershipMatches(peer.id,room)))
        this.services.managedRecovery.settled(recovery);
      const saved=store.setting<StoredLaunchProof>('managedLaunchProof:'+peer.id);
      if(saved?.nativeLaunchId&&saved.sessionId===peer.sessionId&&saved.restorePairId&&saved.restorePairId===store.pairFor(peer.id)?.id)store.setSetting('managedLaunchProof:'+peer.id,null);
      if(store.peer(peer.id).launchFailure)store.updatePeer(peer.id,{launchFailure:undefined});
      return cause;
    }
    catch(failure){
      const creationAbsent=ownedCreationWasAbsent(failure);
      if(creationMarked&&creationAbsent&&!store.getPeer(peer.id)?.sessionId)store.transaction(()=>{
        if(formation)holdRejectedFormationCreation(store,peer.id,formation,failure);
        else{
          this.services.deletedSessions.setSelectedCreation(peer.id,false);
          if(retained&&originId)resetImplicitPartnerCreation(store,originId,retained.reservation);
        }
      });
      if(peer.host==='codex'&&failure instanceof BridgeError&&failure.code==='foreground_active'&&this.services.takeovers.get(peer.id)?.kind==='remote')handoffToTakeover=true;
      else{
        if(!modRefresh&&failure instanceof RuntimeRecoveryHold&&store.cooperationFor(peer.id)&&(!room||store.membershipMatches(peer.id,room))){
          if(!migration)this.codexRecycle.noteHold(peer,failure);
          const incident=this.recoveryIncident(peer);
          if(sessionObservationPending(failure.code)&&recoveryAttemptUnsettled(incident))this.services.managedRecovery.settled(incident,failure,true);
          else this.services.managedRecovery.blocked(incident,failure);
          this.publishRecovery(incident,peer,describeError(failure));
          throw failure;
        }
        const error=this.services.profileCoordination.profiles.launchError(store.getPeer(peer.id)??peer,failure);if(!modRefresh&&!normalRefreshRecovery&&peer.owner==='nxbridge'&&this.enabled(peer.id)&&!isCodexIdentityError(error)&&
          (!room||store.membershipMatches(peer.id,room)&&store.getPeer(peer.id)?.owner==='nxbridge'&&store.getPeer(peer.id)?.sessionId===sessionId&&
            !['paused','needsHuman'].includes(store.peer(peer.id).state))){store.updatePeer(peer.id,{state:'offline',launchFailure:{at:Date.now(),...(error instanceof BridgeError?{code:error.code}:{}),message:describeError(error).slice(0,1200)}});if(error instanceof BridgeError&&error.code==='bootstrap_policy_unsupported'&&store.pairFor(peer.id)){const key=(error as BridgeError&{bootstrapProbeKey?:string}).bootstrapProbeKey;writeHosting(store,peer,{verifying:false,reason:error.code,userStep:error.message,bootstrapProbeKey:key,nextAt:key?Number.MAX_SAFE_INTEGER:Date.now()+30000});}}throw creationAbsent?markOwnedCreationAbsent(error):error;
      }
    }
    finally{this.preparing.delete(peer.id);}
    if(handoffToTakeover)await this.repairExistingCodexSubscription(store.peer(peer.id));
  }
  ownedClaudeLaunchReady(peer:Peer):boolean{
    if(peer.host!=='claude'||peer.owner!=='nxbridge')return true;
    const expected=this.environment.store.setting<{sessionId:string|null;verified?:boolean;context?:string}>('ownedClaudePolicy:'+peer.id);
    return !expected||expected.verified===true&&(expected.sessionId!==peer.sessionId||expected.context===this.ownedClaudeContext(peer.id));
  }
  private ownedClaudeContext(peerId:string):string{
    const endpoint=this.environment.store.endpoint(peerId);return JSON.stringify([endpoint?.pid,endpoint?.procStart,endpoint?.bindingEpoch]);
  }
  ownedClaudeLaunchFailure(peer:Peer):Peer['launchFailure']{
    const value=peer.host==='claude'&&peer.owner==='nxbridge'?this.environment.store.setting<{sessionId:string;failure?:Peer['launchFailure']}>('ownedClaudePolicy:'+peer.id):undefined;
    return value&&value.sessionId===peer.sessionId?value.failure:undefined;
  }
  async verifyOwnedClaudeLaunch(peerId:string,wait=true):Promise<void>{
    const {store}=this.environment;
    const expected=store.setting<{sessionId:string;inboundAccept:boolean;verified?:boolean;context?:string;failure?:Peer['launchFailure']}>('ownedClaudePolicy:'+peerId);
    if(!expected)return;
    if(expected.sessionId!==store.peer(peerId).sessionId){store.setSetting('ownedClaudePolicy:'+peerId,null);return;}
    if(this.ownedClaudeLaunchReady(store.peer(peerId)))return;
    const until=Date.now()+(wait?10000:0);
    try{
    while(true){
      const peer=store.peer(peerId),endpoint=store.endpoint(peerId);
      if(peer.owner!=='nxbridge'||peer.sessionId!==expected.sessionId)throw new BridgeError('session_changed','新后台权限核验期间会话已改变，原任务未提交。');
      const mode=endpoint?.nativePermission?.mode,decision=endpoint?.nativeDecision,knownMode=!!mode&&mode!=='unknown';
      if(knownMode&&mode!=='bypassPermissions'||decision&&decision.bash!=='allow')throw new BridgeError('claude_bypass_disabled','原生 Claude 未采用无人审批的全部放行策略，组织或项目设置可能限制了它；后台尚未接收任务，请由用户或管理员检查原生权限策略。');
      if(endpoint&&(mode==='bypassPermissions'||decision?.bash==='allow'&&decision.rule===undefined)){
        if(!expected.inboundAccept||endpoint.nativeInbound&&endpoint.nativeInbound.policy!=='unknown'){
          if(expected.inboundAccept&&endpoint.nativeInbound?.policy!=='accept')throw new BridgeError('claude_inbound_restricted',`原生 Claude 没有采用本次启动请求的入站接收策略（${endpoint.nativeInbound?.source??'unknown'}：${endpoint.nativeInbound?.policy??'unknown'}），后台尚未接收任务；请由用户检查对应的组织或项目设置。`);
          store.setSetting('ownedClaudePolicy:'+peerId,{...expected,verified:true,context:this.ownedClaudeContext(peerId),failure:undefined});
          store.event('claude.launch.verified',{peerId,sessionId:peer.sessionId,mode:mode??'unknown',decision:decision?.bash,inbound:endpoint?.nativeInbound?.policy,inboundSource:endpoint?.nativeInbound?.source});return;
        }
      }
      if(this.hooks.stopped()||Date.now()>=until)throw new BridgeError('claude_policy_unverified','新后台已经创建，但原生权限与入站策略尚未核验；任务未提交，原草稿保留，稍后重试原操作即可。');
      await delay(200);
    }
    }catch(error){
      store.setSetting('ownedClaudePolicy:'+peerId,{...expected,verified:false,failure:{at:Date.now(),code:(error as BridgeError).code,message:describeError(error).slice(0,1200)}});throw error;
    }
  }
  async recover(peer:Peer,extraReason?:string):Promise<boolean>{
    const {store}=this.environment;
    const membership=store.cooperationFor(peer.id);
    const current=()=>{const target=store.getPeer(peer.id);return target?.sessionId===peer.sessionId&&target?.owner===peer.owner&&store.membershipMatches(peer.id,membership);};
    if(this.hooks.startupBlocked?.(peer.id)||this.pendingClaudeStop(peer.id)||this.pendingClaudeLaunch(peer.id)||this.unprovenModResume(peer))return false;
    if(!this.enabled(peer.id)||!membership||membership.paused||peer.host==='agy')return false;
    if(this.codexRecycle.fenced(peer.id))return false;
    if(peer.owner==='user'&&store.setting('legacyTakeoverNeedsUser:'+peer.id))return false;
    const hosting=hostingRecord(store,peer);
    const previousIncident=this.services.managedRecovery.get(peer.id),park=hosting?.launchPark??previousIncident?.launchPark;
    if(park){
      const retryable=retryableRestartConfigFailure(park.code)||launchReadFailureNeedsRecheck(park.code);
      if(!retryable){
        const proof=park.proof??store.setting<ManagedIncident['proof']>('managedLaunchProof:'+peer.id)??previousIncident?.proof??{},configHome=park.configHome??hosting?.configHome??previousIncident?.configHome??'';
        if(this.launchParkHeld(peer,park,configHome,proof))return false;
      }
      if(hosting?.launchPark)writeHosting(store,peer,{launchPark:undefined,bootstrapProbeKey:undefined,reason:undefined,userStep:undefined,nextAt:undefined});
      if(previousIncident?.launchPark)this.services.managedRecovery.rearm(previousIncident);
      this.recoveryAt.delete(peer.id);this.retryAt.delete(peer.id);this.parkChecks.delete(peer.id);
      if(!retryable)store.event('recovery.inputs_changed',{peerId:peer.id,code:park.code});
    }
    if(peer.host==='codex'&&hosting?.reason==='bootstrap_policy_unsupported'&&hosting.bootstrapProbeKey){
      const proof=store.setting<ManagedIncident['proof']&{sessionId:string}>('managedLaunchProof:'+peer.id);
      try{const key=this.environment.adapters.codex.bootstrapProbeKey(peer,hosting.configHome,proof);if(key!==hosting.bootstrapProbeKey){writeHosting(store,peer,{reason:undefined,userStep:undefined,bootstrapProbeKey:undefined,nextAt:undefined});this.recoveryAt.delete(peer.id);}}catch{                              }
    }
    if((this.recoveryAt.get(peer.id)??0)>Date.now()||(hostingRecord(store,peer)?.nextAt??0)>Date.now())return false;
    let incident:ManagedIncident|undefined;
    if(peer.owner==='nxbridge'&&peer.sessionId){const previous=this.services.managedRecovery.get(peer.id);if(previous?.sessionId===peer.sessionId&&previous.state!=='closed')incident=previous;
      const watching=incident?.recycle?.trigger==='loaded_unleased'&&!this.codexRecycle.fenced(peer.id);
      if(incident&&!watching&&!extraReason&&!this.services.managedRecovery.due(incident))return false;}
    try{
      if(peer.host==='codex'&&hostingRecord(store,peer)?.phase==='adopting'){await this.services.transfers.adopt(peer);return true;}
      if(peer.owner==='nxbridge'){
        const active=store.endpoint(peer.id);
        const issue=active?(await this.services.runtimeHealth.probeRuntime(peer)).deliveryIssue:undefined;
        if(!current()||this.pendingClaudeStop(peer.id)||this.pendingClaudeLaunch(peer.id))return false;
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

        const endpoint=store.endpoints(peer.id).filter(e=>e.mode==='app-server').sort((a,b)=>a.seenAt-b.seenAt).at(-1);
        if(!endpoint)return false;
        await this.environment.adapters.codex.connect(endpoint.address);
        const current=store.endpoints(peer.id).filter(e=>e.mode==='app-server').sort((a,b)=>a.seenAt-b.seenAt).at(-1);
        if(current?.epoch!==endpoint.epoch||current.bindingEpoch!==endpoint.bindingEpoch||store.peer(peer.id).sessionId!==peer.sessionId)return false;
        store.saveEndpoint({...current,active:true,seenAt:Date.now()});
      }
      this.recoveryAt.delete(peer.id);this.recoveryFailures.delete(peer.id);
      if(!current())return false;
      const pairId=membership.id,engine=this.services.managedRecovery;
      if(incident&&incident.pairId===pairId&&incident.state!=='ready')engine.settled(incident);
      const recovered=engine.get(peer.id);
      if(recovered?.state==='ready'&&recovered.sessionId===peer.sessionId&&recovered.pairId===pairId&&(!incident||recovered.id===incident.id))
        this.publishRecovery(recovered,peer,'restored same session; no task replayed');
      return true;
    }catch(error){
      if(!current()||error instanceof RuntimeRecoveryHold||isCodexIdentityError(error))return false;
      if(peer.owner==='nxbridge'&&peer.sessionId)incident=this.recoveryIncident(peer);
      if(incident){
        const refresh=this.ownedModRefresh(peer);
        const failureCause=(error as BridgeError|null)?.code;
        if(refresh&&refresh.failureCause!==failureCause&&this.modRefreshRecoveryIncident(peer,refresh))
          writeOwnedModRefresh(store,peer.id,{...refresh,failureCause});
        if(recoveryPrecondition(error))this.services.managedRecovery.blocked(incident,error,parkLaunchFailure(error,this.environment.home,this.environment.config,peer,incident.configHome,incident.proof));
        else if(!['recovery_backoff','recovery_exhausted','recovery_rate_limited','recovery_not_exhausted'].includes((error as BridgeError).code)){
          const migration=this.transportMigrations.get(peer.id),interrupted=migration?.sessionId===peer.sessionId&&migration.attempts>0&&['unknown','restarting'].includes(migration.state);
          const unsettled=recoveryAttemptUnsettled(incident)||interrupted;
          if(!unsettled&&sessionObservationPending((error as BridgeError).code))this.services.managedRecovery.blocked(incident,error);
          else this.services.managedRecovery.settled(incident,error,unsettled&&recoveryResultUncertain(error));
        }
        this.publishRecovery(incident,peer,'recovery held: '+describeError(error));return false;
      }
      const failures=(this.recoveryFailures.get(peer.id)??0)+1,wait=Math.min(60000,1000*2**Math.min(failures-1,6));
      this.recoveryFailures.set(peer.id,failures);this.recoveryAt.set(peer.id,Date.now()+wait);
      store.event('recovery.failed',{peerId:peer.id,retryInMs:wait,error:describeError(error)});return false;
    }
  }
  private recoveryIncident(peer:Peer,room?:CooperationMembership):ManagedIncident{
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
    const proof=runtime?{runtimeId:runtime.id,configHome:runtime.configHome,executable:runtime.executable,version:runtime.version,profileId:runtime.profileId,profileSource:runtime.profileSource}:saved?.sessionId===peer.sessionId?saved:{};
    const incident=this.services.managedRecovery.observe(peer,pair,endpoint,proof);
    if(!incident.notice){const health=this.services.runtimeHealth.peerHealth(peer),children=store.peers().filter(child=>child.kind==='subagent'&&['busy','starting','needsHuman','unknown'].includes(child.state)&&(child.rootPeerId===peer.id||child.parentId===peer.sessionId)).map(child=>child.sessionId!).filter(Boolean).slice(0,32);incident.notice={incident_id:incident.id,partner:peer.name,happened:'native endpoint unavailable at '+displayTimestamp(incident.openedAt),nxbridge_did:'read-only reconciliation',msgs:{held:0,uncertain:0},wake:false,...(health&&!['ready','failed'].includes(health.state)||children.length?{interrupted:{turn_id:health?.turnId,tools:health?.tools.slice(0,16)??[],children,effects:'prior tool effects require history inspection; nothing replayed'}}:{})};store.setSetting(managedRecoveryKey(peer.id),incident);}
    return incident;
  }
  private publishRecovery(incident:ManagedIncident,peer:Peer,did:string):void{
    const {store}=this.environment;
    const membership=store.cooperationFor(peer.id),pair=store.pairFor(peer.id);
    if(!membership||membership.id!==incident.pairId||incident.membershipId!==undefined&&incident.membershipId!==membership.membershipId||incident.sessionId!==peer.sessionId)return;
    const recipients=store.cooperationMembers(membership.id).filter(id=>id!==peer.id).map(id=>store.peer(id));
    if(!recipients.length)return;
    let bootstrapToClaude=false,modelStep:string|undefined;
    const published=this.services.managedRecovery.publishNotice(incident,current=>{
      if(current.recycle&&(current.recycle.phase!=='handback'||current.state==='ready'))return;
      bootstrapToClaude=current.state==='blocked'&&current.preconditionCode==='bootstrap_required'&&recipients.length===1&&recipients[0]?.host==='claude';
      const counts=store.incomingDeliveryCounts(peer.id),extra=current.state==='exhausted'&&current.attempts.filter(row=>!row.extra&&!row.user).length===3&&!current.attempts.some(row=>row.extra),unfinished=current.state==='ready'&&current.attempts.length>0&&!!current.notice?.interrupted;
      const prior={...current.notice!};delete prior.ai_action;delete prior.user_step;
      const view=this.publicRecoveryIncident(peer,current),facts={...view,preconditionCode:current.preconditionCode};
      const step=recoveryUserStep(store,peer,facts);
      modelStep=recoveryUserStep(store,peer,facts,false);
      return{...prior,incident_id:current.id,partner:peer.name,nxbridge_did:view===current||current.state==='ready'?did:view.error??view.precondition??'read-only reconciliation',msgs:{held:counts.held+counts.accepted,uncertain:counts.unknown+counts.sending+counts.runtimeQueued},wake:!current.wakeAdmitted&&(extra||unfinished),...(bootstrapToClaude?{ai_action:'attempt nxbridge bootstrap once; it verifies independent launch before handover. If refused, tell the user in the originating window to run nxbridge bootstrap in ordinary PowerShell outside Claude/Codex. Keep pending messages; do not resend.'}:extra?{ai_action:'inspect recovery; request recover_partner retry once with recorded reason'}:unfinished?{ai_action:'inspect original history, partial work and unresolved effects; decide whether a NEW authorized check-progress instruction is needed'}:{}),...(step?{user_step:step}:{})};
    });
    if(!published)return;
    const payload=published.notice;
    const message='nxbridge runtime notice (not partner task or user approval): '+JSON.stringify({...payload,user_step:modelStep});
    if(!published.noticeAdmitted||payload.wake)for(const recipient of recipients)
      this.services.deliveryHealth.enqueue(membership.id,recipient.id,{id:published.noticeId+(published.noticeAdmitted?':action':''),message,state:'pending',source:'managed_recovery',kind:(pair?'':'room:')+'managed_recovery:'+peer.id,scope:pair?this.services.runtimeHealth.noticeScope(pair,recipient):this.hooks.roomNoticeScope?.(recipient),incidentId:published.id,recovery:payload,wake:payload.wake,tier:bootstrapToClaude?3:undefined});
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
      const members=[...store.pairs().flatMap(pair=>pairMemberIds(pair)),...store.activeGroupMembers()];
      for(const id of members){
        if(this.hooks.stopped())return;
        await this.pumpStage('managed_exit:'+id,async()=>{
        const initial=store.peer(id),membership=store.cooperationFor(id),pair=store.pairFor(id);
        if(!membership||initial.host==='agy'||!this.enabled(id)||!initial.sessionId||!['root','fork'].includes(initial.kind))return;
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
          this.services.deliveryHealth.enqueue(membership.id,recipientId,{id:'legacy-takeover:'+id,source:'pair_anomaly',
            kind:(pair?'':'room:')+'legacy_takeover:'+id,state:'pending',
            scope:pair?this.services.runtimeHealth.noticeScope(pair,recipient):this.hooks.roomNoticeScope?.(recipient),
            factKey:JSON.stringify([id,peer.sessionId]),message:`nxbridge runtime notice (not partner task or user approval): earlier takeover ownership cannot be verified; no automatic launch or stop. User: open original ${peer.host} config home in ${peer.cwd} and run ${legacy.user_step}; same-session continuity is preserved when verified.`});
        }
        const takeover=this.services.takeovers.get(id);if(takeover)await this.returnTakeover(id,takeover.id);
        if(!(peer=current()))return;
        const endpoints=store.endpoints(id),endpoint=endpoints.filter(ep=>ep.active&&!ep.daemon).sort((a,b)=>b.seenAt-a.seenAt)[0];
        if(endpoint?.pid&&!liveProcess(endpoint.pid)){if(peer.host==='codex'&&peer.owner==='user')closeHostedWindow(store,peer,endpoint.epoch);else{store.deactivate(id,endpoint.epoch);if(peer.state!=='paused')store.updatePeer(id,{state:'offline'});}}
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
        if(membership.kind==='room'&&peer.host==='codex'&&!this.preparing.has(id)&&!this.restarting.has(id)&&!this.services.takeovers.get(id))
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
  recoveryStatus(peer:Peer){
    const {store}=this.environment;
    if(store.setting('managedSessionConflict:'+peer.id)){
      const scope=store.cooperationFor(peer.id),exit=scope?.kind==='room'?recoveryExitFor(store,peer.id):undefined;
      const user_step=exit?'如果不想继续等待，'+exitWaitingStep(exit):scope?.kind==='pair'?'nxbridge pair':undefined;
      return{incident_id:'conflict:'+peer.id,state:'blocked',attempts_used:0,attempts_max:3,precondition:'session_conflict',user_step,held:0,uncertain:0};
    }
    const legacy=store.setting<{sessionId:string;user_step:string}>('legacyTakeoverNeedsUser:'+peer.id);if(legacy?.sessionId===peer.sessionId)return{incident_id:'legacy:'+peer.id,state:'blocked',attempts_used:0,attempts_max:3,precondition:'legacy_takeover_unverified',user_step:legacy.user_step,held:0,uncertain:0};
    const adopted=store.setting<{at:number;sessionId:string}>('managedAdopted:'+peer.id);if(adopted?.sessionId===peer.sessionId&&Date.now()-adopted.at<60000)return{incident_id:'adopted:'+peer.id,state:'ready',attempts_used:0,attempts_max:3,held:0,uncertain:0,adopted:true};
    const value=this.services.managedRecovery.get(peer.id);if(!value||value.sessionId!==peer.sessionId||value.state==='closed')return undefined;
    const launch=this.pendingClaudeLaunch(peer.id);
    const unproven=this.unprovenModResume(peer);
    if(value.state==='unknown'&&(unproven?.recoveryId===value.id||launch&&!launch.launchOutcomeUnknown&&this.modRefreshRecoveryIncident(peer,launch)?.id===value.id))return undefined;
    const room=store.cooperationFor(peer.id);
    if(!room||value.pairId!==room.id||value.membershipId!==undefined&&value.membershipId!==room.membershipId)return undefined;
    if(value.state==='blocked'&&['owned_subscription_waiting','owned_subscription_waiting_idle'].includes(value.preconditionCode??'')&&['busy','ready'].includes(peer.state)){
      const endpoint=store.endpoint(peer.id),pid=endpoint?.native?.pid??endpoint?.pid;

      if(endpoint?.active&&pid&&liveProcess(pid))return undefined;
    }
    const counts=store.incomingDeliveryCounts(peer.id);
    const view=this.publicRecoveryIncident(peer,value),userStep=recoveryUserStep(store,peer,{...view,preconditionCode:value.preconditionCode});
    return{incident_id:value.id,since:value.openedAt,state:value.state==='pending'?'recovering':value.state,attempts_used:value.attempts.filter(row=>!row.extra&&!row.user).length,attempts_max:3,extra_used:value.attempts.some(row=>row.extra),next_at:value.nextAt||undefined,precondition:view.preconditionCode,user_step:userStep,held:(counts?.held??0)+(counts?.accepted??0),uncertain:(counts?.unknown??0)+(counts?.sending??0)+(counts?.runtimeQueued??0),
      ...(value.state==='exhausted'&&view.error?{error:view.error}:{}),
      ...(value.recycle?{recycle:this.codexRecycle.summary(peer,value)}:{})};
  }
  async acceptCodexRecycle(peer:Peer,acceptance:CodexRecycleAcceptance):Promise<string|undefined>{
    if(this.hooks.startupBlocked?.(peer.id))throw new RuntimeRecoveryHold('startup_route_pending','会话正在核对交接记录，暂不回收。');
    if(this.preparing.has(peer.id)||this.restarting.has(peer.id)||this.retiring.has(peer.id))throw new BridgeError('restart_in_progress','原会话还有一次生命周期操作，暂不回收。');
    const previous=this.services.managedRecovery.get(peer.id);
    await this.codexRecycle.advance(peer,acceptance);
    return this.codexRecycle.acceptanceText(peer,previous,acceptance);
  }
  async nativeSessionState(peer:Peer):Promise<'alive'|'dead'|'unknown'>{
    const all=this.environment.store.endpoints(peer.id).sort((a,b)=>b.seenAt-a.seenAt),active=all.filter(ep=>ep.active),endpoints=active.length?active:all.slice(0,1);if(!endpoints.length)return'dead';
    const states=await Promise.all(endpoints.map(async endpoint=>{
      const native=endpoint.native??endpoint;if(!native.pid||!native.procStart)return'unknown' as const;
      const state=(await probeProcesses([{pid:native.pid,procStart:native.procStart}]))[0]??'unknown';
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
  returnClaudeChild(peer:Peer,child:ClaudeChildRecord,handoffId:string):void{
    const endpoint=this.environment.store.endpoint(peer.id),profile=endpoint?.nativeProfile;

    const current=profile?.model&&endpoint?.pid===child.foreground?.pid&&endpoint?.procStart===child.foreground?.startedAt?{model:profile.model,...(profile.effortUnverified||profile.runtimeEffort!==undefined||profile.effortOverride!==undefined||profile.effective?.effort!==undefined?{effort:nativeProfileEffort(profile)}:{})}:undefined;
    if(current&&profile?.effortUnverified)this.environment.store.event('partner.profile.unverified',{peerId:peer.id,sessionId:peer.sessionId,field:'effort',action:'host_default'});
    childHandoff(this.environment.home,peer.id,'stopped',handoffId,current);
  }
  async returnTakeover(peerId:string,leaseId:string,outcome?:TakeoverReturn):Promise<boolean>{
    if(this.hooks.startupBlocked?.(peerId))return false;
    const {store}=this.environment;
    const lease=this.services.takeovers.get(peerId);if(!lease)return true;if(lease.id!==leaseId)return false;
    if(lease.adopted&&!lease.adopted.retirementChecked&&store.peer(peerId).host==='codex'&&lease.adopted.endpoint&&takeoverMembershipMatches(store,lease)){
      const original=lease.adopted.endpoint;
      lease.adopted.retirementChecked=true;store.setSetting('takeover:'+peerId,lease);
      const references=()=>store.endpoints().filter(ep=>{const peer=store.peer(ep.peerId);return ep.active&&!(ep.mode==='app-server'&&peer.host==='codex'&&peer.kind==='subagent');});
      const guard=()=>{
        if(this.services.takeovers.get(peerId)?.id!==lease.id||!takeoverMembershipMatches(store,lease)||store.getPeer(peerId)?.sessionId!==lease.sessionId||
          references().some(endpoint=>endpoint.address===original.address))
          throw new BridgeError('session_changed','原接管租约、会话或持有者已变化，未释放旧后台。');
      };
      try{
        const note=await this.environment.adapters.codex.releaseRuntime(references(),original.address,[{...store.peer(peerId),owner:'nxbridge'}],
          {runtimeId:original.runtimeId,guard});
        if(note)store.event('takeover.old_runtime_retained',{peerId,note});
      }catch(error){
        if((error as BridgeError).code!=='session_changed')throw error;
        store.event('takeover.old_runtime_retained',{peerId,note:describeError(error)});
      }
    }
    if(!await this.services.takeovers.returned(peerId,leaseId,outcome))return false;
    try{
    const peer=store.peer(peerId);if(peer.sessionId!==lease.sessionId||!takeoverMembershipMatches(store,lease))return true;
    this.services.profileCoordination.profiles.clear(peer);
    if(peer.host==='codex'&&hostingRecord(store,peer)?.released){
      closeHostedWindow(store,peer);writeHosting(store,peer,{phase:'releasing'});
      try{await this.services.transfers.release(store.peer(peerId));}catch(error){store.event('hosting.release_pending',{peerId,reason:describeError(error)});}return true;
    }
    if(lease.adopted){store.deactivate(peerId);const binding=store.bindings.current(peerId);if(binding)store.bindings.save({...binding,active:false});if(lease.adopted.endpoint)store.saveEndpoint({...lease.adopted.endpoint,active:false,seenAt:Date.now()});store.updatePeer(peerId,{owner:'nxbridge',state:'offline'});store.setSetting('managedAdopted:'+peerId,null);store.event('takeover.custody_returned',{peerId,sessionId:peer.sessionId});return true;}
    const child=peer.host==='claude'?claudeChild(this.environment.home,peerId):undefined;
    if(child&&lease.handoffId&&['handoff','user'].includes(child.phase))this.returnClaudeChild(peer,child,lease.handoffId);
    if(lease.kind==='child'||lease.endpoint?.pid&&!liveProcess(lease.endpoint.pid)){store.deactivate(peerId);if(peer.owner==='nxbridge'&&peer.state!=='paused')store.updatePeer(peerId,{state:'offline'});}
    return true;
    }finally{await this.services.takeoverPermissions.synchronize(peerId,true);}
  }
  completeClaudeAuto(peer:Peer,discovered:RegisterInput,value:ClaudeAutoFallback):ClaudeAutoFallback{
    const {store}=this.environment;
    if(discovered.sessionId===value.old_session_id)throw new BridgeError('session_changed','原生权限恢复没有创建新的会话 ID，未覆盖原上下文。');
    const provisional=store.peers().find(candidate=>candidate.id!==peer.id&&candidate.host==='claude'&&candidate.sessionId===discovered.sessionId&&store.endpoints(candidate.id).some(ep=>ep.pid===discovered.endpoint.pid&&ep.procStart===discovered.endpoint.procStart));
    const observed=provisional?store.endpoint(provisional.id):undefined,permission=observed?.nativePermission??discovered.endpoint.nativePermission;

    if(permission&&permission.mode!=='unknown'&&permission.mode!=='default')throw new BridgeError('policy_verification_failed','手动副本的实际权限模式与启动要求不符，保留启动记录，未继续投递。');
    const binding=store.bindings.current(peer.id),completed={...value,phase:'ready' as const,phase_at:Date.now(),session_id:discovered.sessionId,mode_checked:permission?.mode==='default',error:undefined};
    store.transaction(()=>{
      store.deactivate(peer.id);if(binding)store.bindings.save({...binding,active:false});
      store.adopt(peer.id,{...discovered,contextReason:'fork',endpoint:{...observed,...discovered.endpoint}},provisional?.id);
      store.setSetting(claudeAutoKey(peer.id),completed);store.event('claude.auto.replaced',{peerId:peer.id,oldSessionId:value.old_session_id,sessionId:discovered.sessionId});
    });return completed;
  }
  private notifyClaudeAuto(peer:Peer,value:ClaudeAutoFallback):void{
    const pair=this.environment.store.pairFor(peer.id);if(!pair||pair.id!==value.pair_id||!['ready','unknown','blocked'].includes(value.phase)||value.notified_phase===value.phase)return;
    const id=randomUUID(),recipient=this.environment.store.peer(pair.codex),blocked=`The ${value.tool} action was denied and NOT done; no task or message replayed.`;
    const text=value.phase==='ready'?`Claude auto mode classifier unavailable; nxbridge used a native Manual copy with history. Member/pair retained; old_session_id=${value.old_session_id}; session_id=${value.session_id}. ${blocked} Inspect progress, then send a NEW instruction only if still authorized. Actions needing approval wait for the user in nxbridge open claude.`:value.phase==='blocked'?`Claude auto mode classifier unavailable; original session retained: ${value.error}. Messages continue normally; checked actions remain denied. ${blocked} User can run nxbridge open claude.`:`Claude auto mode classifier unavailable; recovery needs inspection: ${value.error}. ${blocked} Uncertain replacement launch will not be repeated. Run nxbridge open claude or doctor; do not resume old sessions or stop user windows.`;
    this.services.deliveryHealth.enqueue(pair.id,recipient.id,{id,message:'nxbridge runtime notice (not partner task or user approval): '+text,state:'pending',source:'claude_auto_mode',kind:'claude_auto_mode:'+peer.id,factKey:value.old_session_id+':'+value.phase,scope:this.services.runtimeHealth.noticeScope(pair,recipient),wake:true});
    this.environment.store.setSetting(claudeAutoKey(peer.id),{...value,notice_id:id,notified_phase:value.phase});
  }
  async sweepClaudeAuto():Promise<void>{
    const {store,home}=this.environment;
    for(const pair of store.pairs()){
      const peer=store.peer(pair.claude),endpoint=store.endpoint(peer.id);
      if(endpoint)observeClaudeAuto(store,peer,endpoint);
      let value=store.setting<ClaudeAutoFallback>(claudeAutoKey(peer.id));
      if(!value||value.pair_id!==pair.id||value.old_session_id!==peer.sessionId&&value.session_id!==peer.sessionId)continue;
      if(value.phase==='ready'&&!value.mode_checked&&peer.owner==='nxbridge'&&!this.services.takeovers.get(peer.id)&&value.session_id===peer.sessionId&&endpoint?.nativePermission?.mode&&endpoint.nativePermission.mode!=='unknown'){
        value={...value,mode_checked:true,...(endpoint.nativePermission.mode!=='default'?{phase:'unknown' as const,error:'副本首次上报的实际权限不是手动模式，未再次创建副本。'}:{})};store.setSetting(claudeAutoKey(peer.id),value);
      }
      if(['ready','resolved','unknown','blocked'].includes(value.phase)){this.notifyClaudeAuto(peer,value);continue;}
      if(pair.paused||this.hooks.startupBlocked?.(peer.id)||!this.enabled(pair.claude)||!this.enabled(pair.codex)||peer.owner!=='nxbridge'||this.retiring.has(peer.id)||this.isRestarting(peer.id)||this.preparing.has(peer.id)||this.services.takeovers.get(peer.id))continue;
      const save=(patch:Partial<ClaudeAutoFallback>)=>{
        if(JSON.stringify(store.setting(claudeAutoKey(peer.id)))!==JSON.stringify(value))throw new BridgeError('fallback_changed','权限恢复状态已经改变，未覆盖较新的处理结果。');
        value={...value!,...(patch.phase&&patch.phase!==value!.phase?{phase_at:Date.now()}:{}),...patch};store.setSetting(claudeAutoKey(peer.id),value);
      };
      const guard=()=>{
        const current=store.peer(peer.id),active=store.pairFor(peer.id);
        if(this.hooks.stopped()||!this.enabled(peer.id)||!this.enabled(pair.codex)||current.owner!=='nxbridge'||current.sessionId!==value!.old_session_id||active?.id!==pair.id||active.paused||this.pendingClaudeStop(peer.id)||this.services.takeovers.get(peer.id)||this.retiring.has(peer.id))throw new BridgeError('session_changed','权限恢复期间配对、后台归属或会话已经改变。');
      };
      let stopIssued=false;
      const releaseRestart=this.holdRestart(peer.id);
      try{
        if(value.phase==='pending'){
          if(endpoint?.nativePermission?.mode&&!['auto','unknown'].includes(endpoint.nativePermission.mode)){save({phase:'resolved',session_id:peer.sessionId!,error:undefined});continue;}
          if(endpoint&&endpoint.epoch!==value.source_epoch){save({phase:'blocked',error:'原后台进程代次已经改变，未停止或创建替代会话。'});continue;}
          const original=nativeOwnership(home,peer.id);
          if(original?.native&&peer.state==='offline'&&(await probeProcesses([{pid:original.native.pid,procStart:original.native.startedAt}]))[0]==='dead'){save({phase:'blocked',error:'原后台在空闲核验前已退出，保留原会话，交由普通恢复处理。'});continue;}
          const health=endpoint?.nativeHealth;
          if(peer.state==='ready'&&health&&['ready','failed'].includes(health.state)&&!value.idle_at)save({idle_at:Date.now()});
          if((endpoint?.nativeBackground?.crons??0)>0||value.idle_at&&Date.now()-value.idle_at>=120000){save({phase:'blocked',error:(endpoint?.nativeBackground?.crons??0)>0?'原会话有定时任务，保留原会话继续运行。':'轮次结束后两分钟仍未能核验空闲，保留原会话继续运行。'});continue;}
          if(!endpoint||endpoint.epoch!==value.source_epoch||peer.state!=='ready'||!health||!['ready','failed'].includes(health.state)||health.tools.length||endpoint.nativeBackground?.tasks!==0||endpoint.nativeBackground.crons!==0||endpoint.nativeBackground.observedAt<value.denied_at||store.restartUnsettled(peer.id)||store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))continue;
          const source=nativeOwnership(home,peer.id);
          if(!source||source.phase!=='bound'||source.releasedToUser||source.sessionId!==peer.sessionId||source.native?.pid!==endpoint.pid||source.native.startedAt!==endpoint.procStart||claudeChild(home,peer.id)){save({phase:'blocked',error:'无法核验可切换的原生后台归属，未停止或创建替代会话。'});continue;}
          guard();save({phase:'stopping',source});
        }
        if(value.phase==='stopping'){
          guard();
          const oldGone=!nativeOwnership(home,peer.id)&&!ownedProcesses(home).records.some(record=>record.peerId===peer.id&&record.role==='claude-native')&&value.source?.native&&(await probeProcesses([{pid:value.source.native.pid,procStart:value.source.native.startedAt}]))[0]==='dead';
          const stop=()=>{guard();stopIssued=true;};
          if(!oldGone)await this.environment.adapters.claude.release(peer,agent=>{
            guard();const fresh=store.peer(peer.id),ep=store.endpoint(peer.id);
            if(agent.status!=='idle'||fresh.state!=='ready'||ep?.epoch!==value!.source_epoch||ep.nativeBackground?.tasks!==0||ep.nativeBackground.crons!==0||ep.nativeBackground.observedAt<value!.denied_at||store.restartUnsettled(peer.id)||store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))throw new BridgeError('session_busy','后台尚有工作、审批或未结算投递，等待空闲后处理自动模式故障。');
            return stop;
          });
          guard();store.deactivate(peer.id);save({phase:'launching',requested_mode:'default'});

          const sessionId=await this.environment.adapters.claude.createManualCopy(peer,value.source!,guard);
          save({phase:'binding',session_id:sessionId});
        }else if(value.phase==='launching'){
          const proof=nativeOwnership(home,peer.id);
          if(!proof?.handle){save({phase:'unknown',error:CLAUDE_LAUNCH_DIAGNOSTICS.manualOutcomeUnknown.zh});continue;}
          save({phase:'binding'});
        }
        if(value.phase==='binding'){
          guard();const discovered=await this.environment.adapters.claude.manualCopyRegistration(peer);
          if(!discovered){if(Date.now()-(value.phase_at??value.at)>=60000)save({phase:'unknown',error:'手动副本在一分钟内未完成身份核验，保留启动记录，未重复启动。'});continue;}
          guard();
          value=this.completeClaudeAuto(peer,discovered,value);
        }
      }catch(error){

        const code=(error as BridgeError).code;
        if(code==='fallback_changed'){}
        else if(value.phase==='pending')save({phase:'blocked',error:describeError(error).slice(0,1200)});
        else if(value.phase==='stopping'&&!stopIssued&&['session_busy','session_changed','member_disabled'].includes(code))save({phase:'pending',error:undefined});
        else if(value.phase==='launching'&&nativeOwnership(home,peer.id)?.handle)save({phase:'binding',error:describeError(error)});
        else if(value.phase==='binding'&&!['policy_verification_failed','session_changed','process_record_changed','claude_launch_unverified'].includes(code))save({...(Date.now()-(value.phase_at??value.at)>=60000?{phase:'unknown' as const}:{}),error:describeError(error).slice(0,1200)});
        else save({phase:'unknown',error:describeError(error).slice(0,1200)});
      }finally{
        releaseRestart();
        value=store.setting<ClaudeAutoFallback>(claudeAutoKey(peer.id))!;
        this.notifyClaudeAuto(store.peer(peer.id),value);
      }
    }
  }
  private async repairExistingCodexSubscription(peer:Peer):Promise<void|typeof SKIPPED>{
    const {store,adapters}=this.environment,pair=store.pairFor(peer.id),membership=store.cooperationFor(peer.id);
    if(peer.host!=='codex'||peer.owner!=='nxbridge'||!peer.sessionId||!membership||this.preparing.has(peer.id)||this.codexRecycle.fenced(peer.id))return;
    const endpoint=store.endpoint(peer.id)??store.endpoints(peer.id).filter(ep=>ep.mode==='app-server'&&!ep.daemon&&!ep.pendingContext).sort((a,b)=>b.seenAt-a.seenAt)[0];
    if(!endpoint||endpoint.mode!=='app-server'||endpoint.daemon||endpoint.pendingContext)return;
    if(adapters.codex.hasSubscription(peer,endpoint)){this.subscriptionHolds.delete(peer.id);return;}
    const lease=this.services.takeovers.get(peer.id),previous=this.subscriptionHolds.get(peer.id);
    if(lease&&previous?.leaseId===lease.id&&previous.retryAt>Date.now())return SKIPPED;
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

      await adapters.codex.attach(peer,endpoint,{prepare:guard,...(this.services.takeovers.get(peer.id)?{subscribeLoaded:{purpose:'takeover' as const,authorize:()=>this.services.takeovers.codexSubscriptionGuard(peer,endpoint)}}:{})});guard();
      this.subscriptionHolds.delete(peer.id);
    }catch(error){
      const current=this.services.takeovers.get(peer.id);

      if(current&&error instanceof BridgeError){
        const code=error.code==='takeover_unverified'?'takeover_unverified':'owned_subscription_waiting';
        const reason=describeError(error).slice(0,1200);
        this.subscriptionHolds.set(peer.id,{leaseId:current.id,code,reason,retryAt:Date.now()+5000});
        if(previous?.leaseId!==current.id||previous.code!==code)store.event('codex.subscription.held',{peerId:peer.id,leaseId:current.id,code,reason});
        return SKIPPED;
      }
      this.codexRecycle.noteHold(peer,error);throw error;
    }
    finally{this.restoringMembers.delete(peer.id);}
  }
  private async recoverPairedPeer(id:string,hasPending:boolean):Promise<void|typeof SKIPPED>{
    const {store}=this.environment;
    const peer=store.getPeer(id),pair=store.pairFor(id);
    if(this.hooks.stopped()||!peer)return;
    if(this.pendingClaudeStop(id)&&await this.reconcileDetachedClaudeStop(peer))return;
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
    if(this.blockUnresolvedNativeLaunch(peer))return;
    if(!pair||pair.paused||!this.enabled(id)||claudeAutoHolds(store,peer)||this.retiring.has(id)||this.isRestarting(id)
      ||store.setting('managedSessionConflict:'+id)||hostingRecord(store,peer)?.released||peer.state==='needsHuman'
      ||peer.state==='paused'&&!(peer.host==='codex'&&peer.owner==='nxbridge'&&peer.pauseReason==='restart_incomplete')){
      if(peer.host==='codex')this.codexRecycle.reconcileAuthority(peer);
      return;
    }
    if(this.services.takeovers.get(id)){
      if(peer.host==='codex'){this.codexRecycle.reconcileAuthority(peer);return this.repairExistingCodexSubscription(peer);}
      return;
    }
    if(this.hooks.startupBlocked?.(id))return this.repairExistingCodexSubscription(peer);
    if(peer.state==='ready')this.services.deliveryHealth.promoteIdleNotices(pair.id,id);
    if(peer.host==='codex'){
      if(peer.owner==='nxbridge'&&!this.preparing.has(id)){
        if(await this.codexRecycle.advance(peer))return;
      }else this.codexRecycle.reconcileAuthority(peer);
    }

    const child=process.platform==='linux'&&peer.host==='claude'?claudeChild(this.environment.home,id):undefined;
    if(peer.owner==='nxbridge'&&child&&['handoff','user'].includes(child.phase))return;
    if(peer.owner==='nxbridge')this.transportMigrations.reconcile(id);
    for(const endpoint of store.endpoints(id))if(endpoint.active&&!endpoint.daemon&&endpoint.pid&&!liveProcess(endpoint.pid))store.deactivate(id,endpoint.epoch);
    const endpoint=store.endpoint(id);
    if(endpoint?.pendingContext)return;
    let restore:(()=>Promise<unknown>)|undefined;
    if(peer.owner==='nxbridge'){
      const health=this.services.runtimeHealth,recovery=this.services.managedRecovery;
      const failedProbe=endpoint&&health.runtimeProbeDue(peer,endpoint);
      const needsProbe=endpoint&&(peer.host!=='codex'||endpoint.mode!=='app-server'||endpoint.daemon
        ||hasCodexSocketPath(endpoint.address)||!['ready','busy'].includes(peer.state)||failedProbe
        ||(recovery.get(id)?.state??'closed')!=='closed');

      const availability=needsProbe?await health.probeRuntime(peer,!!failedProbe):undefined;
      if(this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id))return;
      if(availability?.deliveryIssue==='claude_inbox_missing'){
        this.services.managedRecovery.ready(id,false);
        await this.repairClaudeInbox(peer,endpoint!);return;
      }
      if(availability?.deliveryIssue==='codex_socket_target_missing'){
        this.services.managedRecovery.ready(id,false);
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
      const restartPending=peer.sessionId&&codexRestartPending(this.environment.home,id,peer.sessionId);
      if(ownedRoute&&this.environment.adapters.codex.hasSubscription(peer,ownedRoute.endpoint)
        &&(restartPending||this.hooks.codexHookHold?.(id)==='restart_incomplete'||peer.pauseReason==='restart_incomplete')){
        this.restoringMembers.add(id);
        try{
          const source=ownedRoute.endpoint,native=source.native??source;
          if(restartPending&&pendingCodexRestartSource(this.environment.home,id,peer.sessionId!,{runtimeId:source.runtimeId,pid:native.pid,procStart:native.procStart,configHome:source.configHome})){
            if(!(await this.environment.adapters.codex.hookRestartReadiness(peer,source)).ready)return;
            await this.hooks.restartCodexTransport(peer,source,{beforeStop:()=>this.requireEnabled(store.peer(id))});
          }else await this.prepare(peer);
        }finally{this.restoringMembers.delete(id);}
        return;
      }
      const reconciliation=ownedRoute&&this.environment.adapters.codex.reconcileOwnedRoute?.(ownedRoute,()=>this.recover(ownedRoute.peer));
      if(reconciliation){
        this.restoringMembers.add(id);
        try{await reconciliation;}finally{this.restoringMembers.delete(id);}
        return;
      }

      if(!claudeChildLaunchCause(child)&&(availability||!endpoint||peer.state==='offline'))recovery.ready(id,!!availability&&peer.state!=='offline'&&availability.state==='reachable');
      if(!peer.sessionId){if(hasPending&&!peer.launchFailure)restore=()=>this.prepare(peer);}
      else if(!endpoint||peer.state==='offline')restore=()=>this.recover(peer);
    }else if(peer.host==='codex'&&peer.sessionId&&!endpoint)restore=()=>this.recover(peer);
    if(restore){this.restoringMembers.add(id);try{await restore();}finally{this.restoringMembers.delete(id);}}
  }

  private blockUnresolvedNativeLaunch(peer:Peer):boolean{
    const {store,home}=this.environment,pair=store.cooperationFor(peer.id);
    if(peer.host!=='claude'||peer.owner!=='nxbridge'||!peer.sessionId||!pair||this.preparing.has(peer.id)||this.releases.has(peer.id))return false;
    const prior=this.services.managedRecovery.get(peer.id);
    if(!prior&&peer.launchFailure?.code!=='claude_start_pending')return false;
    const binding=nativeOwnership(home,peer.id);

    if(binding?.phase!=='intent'||binding.handle||binding.native||binding.sessionId!==peer.sessionId||Date.now()-binding.createdAt<30000)return false;
    if(prior&&prior.state!=='closed'&&prior.pairId===pair.id&&prior.sessionId===peer.sessionId&&prior.preconditionCode==='claude_release_unresolved'){
      if(peer.state==='ready')store.updatePeer(peer.id,{state:'unknown'});
      return true;
    }
    const incident=this.recoveryIncident(peer),message=CLAUDE_UNRESOLVED_LAUNCH_NOTICE;
    this.services.managedRecovery.blocked(incident,new DeliveryError('claude_release_unresolved',message,true));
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
    return this.transportMigrations.observe(peer,store.pairFor(peer.id)?.id??'',endpoint,paths);
  }
  transportStatus(peer:Peer):unknown{
    const value=this.transportMigrations.get(peer.id),migration=value?.sessionId===peer.sessionId?value:undefined;
    const endpoint=this.environment.store.endpoint(peer.id);
    let limitation:unknown;
    if(process.platform==='darwin'&&peer.host==='codex'&&endpoint?.address.startsWith('unix://')){
      try{limitation={code:'native_fixed_directory',path:codexSocketAlias(endpoint.address.slice(7)),reason:'Codex 原生保护 socket 固定在系统临时目录；当前接口不能迁到持久目录。路径丢失后只在核验安全空闲和原连接后恢复同一会话。'};}catch{}
    }
    return migration||limitation?{...(migration?{id:migration.id,state:migration.state,source:migration.source,paths:migration.paths,attempts:migration.attempts,max_attempts:1,code:migration.code,reason:migration.reason,next_at:migration.nextAt,replacement:migration.replacement}:{}),...(limitation?{limitation}:{})}:undefined;
  }
  private async restartCodexTransport(peer:Peer,endpoint:Endpoint,migration?:TransportMigration,extraReason?:string):Promise<void>{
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
          if(migration)this.transportMigrations.claim(migration,store.peer(peer.id),store.endpoint(peer.id)!,membership.id);else engine.claim(incident!,extraReason);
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
      if(migration)this.transportMigrations.failed(migration,error);
      else{
        if(recoveryAttemptUnsettled(incident!)&&(recoveryResultUncertain(error)||(error as BridgeError).code==='restart_incomplete'))engine.settled(incident!,error,true);
        else if(!['recovery_exhausted','recovery_rate_limited','recovery_uncertain','recovery_not_exhausted'].includes((error as BridgeError).code))engine.blocked(incident!,error);
        this.publishRecovery(incident!,store.peer(peer.id),'Codex socket recovery held: '+describeError(error));
      }
    }finally{this.restoringMembers.delete(peer.id);}
  }


  private async repairClaudeInbox(peer:Peer,endpoint:Endpoint,extraReason?:string,migration?:TransportMigration):Promise<void>{
    if(this.hooks.startupBlocked?.(peer.id))return;
    const {store}=this.environment,pair=store.cooperationFor(peer.id),current=store.peer(peer.id);
    if(this.hooks.stopped()||!pair||pair.paused||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||store.endpoint(peer.id)?.epoch!==endpoint.epoch||this.isRestarting(peer.id)||this.retiring.has(peer.id)||this.services.takeovers.get(peer.id))return;
    peer=current;
    const engine=this.services.managedRecovery;
    let incident=migration?undefined:this.recoveryIncident(peer);
    const parked=engine.get(peer.id);
    if(parked?.launchPark?.code===CLAUDE_RESUME_FLAG_HOLD&&parked.sessionId===peer.sessionId){
      if(this.launchParkHeld(peer,parked.launchPark,parked.configHome,parked.proof))return;
      engine.rearm(parked);
      if(!migration)incident=engine.get(peer.id);
    }
    if(!migration&&!extraReason&&!engine.due(incident!))return;
    const blocked=(code:string,message:string)=>{
      if(migration)this.transportMigrations.hold(migration,code,message,code==='claude_inbox_migration_unsupported');
      else{engine.blocked(incident!,new BridgeError(code,message));this.publishRecovery(incident!,peer,message);}
    };
    let attemptId:string|undefined,stopSubmitted=false;
    try{
      await this.restartIdleClaude(peer,endpoint,pair,{
        blocked:(code,message)=>{if(migration||!['session_busy','question_pending'].includes(code))blocked(code,message);},
        prepared:profile=>{if(migration&&profile)this.transportMigrations.rememberProfile(migration,profile);},
        commit:()=>{if(migration)this.transportMigrations.claim(migration,store.peer(peer.id),store.endpoint(peer.id)!,pair.id);else attemptId=engine.claim(incident!,extraReason).id;stopSubmitted=true;},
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
      if(!stopSubmitted&&error instanceof BridgeError&&error.code===CLAUDE_RESUME_FLAG_HOLD){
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
      if(migration){if((error as BridgeError).code==='claude_inbox_migration_unsupported')blocked((error as BridgeError).code,describeError(error));else this.transportMigrations.failed(migration,error);}
      else{
        if(!recoveryAttemptUnsettled(incident!)||recoveryPrecondition(error)||['runtime_workload_active','runtime_workload_unverified','session_busy'].includes((error as BridgeError).code))engine.blocked(incident!,error);
        else if(!['recovery_exhausted','recovery_rate_limited','recovery_uncertain'].includes((error as BridgeError).code))engine.settled(incident!,error,recoveryResultUncertain(error));
        this.publishRecovery(incident!,store.peer(peer.id),'message connection recovery held: '+describeError(error));
      }
    }
  }

  private claudeRestartHold(peer:Peer,endpoint:Endpoint):[code:string,message:string]|undefined{
    const {store}=this.environment;
    const health=endpoint.nativeHealth,background=endpoint.nativeBackground;
    if(peer.state!=='ready'||health&&(!['ready','failed'].includes(health.state)||health.tools.length||health.humanRequests?.length))
      return ['session_busy','等待原会话结束当前工作并发布完整空闲快照。'];
    if(!health||background?.tasks===undefined||background.crons===undefined)
      return ['claude_inbox_idle_unverified','等待 Claude 发布能核验轮次、后台任务和定时任务的完整空闲快照。'];
    if(background.tasks||background.crons||background.observedAt<health.lastProgressAt)
      return ['claude_inbox_scheduled_work','等待后台任务、定时任务结束和空闲快照更新。'];
    if(store.restartUnsettled(peer.id))
      return ['claude_inbox_delivery_unsettled','原会话还有未结算的投递；可用 nxbridge status 查看接收情况。'];
    if(store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))
      return ['question_pending','等待原会话的问题结算。'];
    if(store.peers().some(child=>child.kind==='subagent'&&['busy','starting','needsHuman','unknown'].includes(child.state)&&
      (child.rootPeerId===peer.id||child.parentId===peer.sessionId)))
      return ['runtime_workload_active','等待原会话的子代理结束工作。'];
  }

  private claudeRestartAuthority(peer:Peer,pair:CooperationMembership):boolean{
    const {store}=this.environment,legacy=store.pairFor(peer.id),current=store.getPeer(peer.id);
    return !!current&&current.owner==='nxbridge'&&current.sessionId===peer.sessionId&&store.membershipMatches(peer.id,pair)&&
      !store.cooperationFor(peer.id)?.paused&&!['paused','needsHuman'].includes(current.state)&&this.enabled(peer.id)&&
      (!legacy||this.enabled(legacy.codex))&&!this.hooks.stopped()&&!this.hooks.producersPaused()&&!this.hooks.startupBlocked?.(peer.id)&&
      !this.services.takeovers.get(peer.id)&&!this.services.takeoverPermissions.holdsDelivery(peer.id)&&!this.retiring.has(peer.id)&&!this.releases.has(peer.id)&&
      !claudeAutoHolds(store,current)&&!hostingRecord(store,current)?.released&&!store.setting('managedSessionConflict:'+peer.id);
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
    blocked:(code:string,message:string)=>void;
    prepared:(profile:ModelProfile|undefined,source:NonNullable<OwnedModRefresh['affinity']>)=>void;
    check?:()=>void;
    retry?:OwnedModRefresh;
    commit:(actuator?:ModStopActuator)=>void;
    resume:()=>Promise<void>;
  }):Promise<void>{
    const {store,adapters}=this.environment;
    const canStop=()=>{
      const pending=this.pendingClaudeStop(peer.id),retry=operation.retry;
      if(this.pendingClaudeLaunch(peer.id))return false;
      if(!pending||!retry)return !pending&&!retry;
      return pending.phase==='failed'&&pending.code==='claude_mod_stop_unconfirmed'&&pending.stopActuator!==undefined&&
        (pending.stopAttempts??1)===1&&matchesModSource(pending.source,endpoint)&&JSON.stringify(pending)===JSON.stringify(retry);
    };
    if(!canStop()||!this.claudeRestartAuthority(peer,pair)||this.preparing.has(peer.id)||this.restarting.has(peer.id)||this.restartChecks.has(peer.id))return;
    const blocked=this.claudeRestartHold(store.peer(peer.id),endpoint);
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
      if(!this.claudeRestartAuthority(peer,pair))throw new BridgeError('session_changed','操作期间房间、会话或后台归属已改变。');
    };
    let releaseRestart:(()=>void)|undefined;
    const idle=()=>{
      guard();operation.check?.();
      if(!canStop())throw new BridgeError('session_busy','原后台停止结果仍需核验，未再次停止。');
      if(!releaseRestart&&(this.preparing.has(peer.id)||this.restarting.has(peer.id)||this.restartChecks.has(peer.id)))
        throw new BridgeError('session_busy','原会话已有另一项操作，未停止。');
      const current=store.peer(peer.id),ep=store.endpoint(peer.id);
      if(!ep||ep.pendingContext||ep.epoch!==endpoint.epoch||ep.bindingEpoch!==endpoint.bindingEpoch||ep.pid!==endpoint.pid||ep.procStart!==endpoint.procStart)
        throw new BridgeError('session_changed','后台连接或原生代次已改变，未停止会话。');
      const held=this.claudeRestartHold(current,ep);if(held)throw new BridgeError(...held);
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
      const profile=await adapters.claude.preflightRestart(peer,endpoint);idle();
      operation.prepared(profile,{configHome,executable:source.proof.executable,profileId:source.proof.profileId,modelProfile:profile});
      this.rememberManagedLaunch(peer.id);
      await adapters.claude.release(peer,async agent=>{
        if(agent.status!=='idle'||agent.pid!==endpoint.pid)throw new BridgeError('session_busy','原生 Claude 并未确认空闲，已保留原会话。');
        const checkedActuator=actuator&&(actuator.kind==='native'?actuator.handle===agent.id:
          actuator.launchId===agent.worker?.launchId&&actuator.worker.pid===agent.worker?.worker?.pid&&
          actuator.worker.startedAt===agent.worker?.worker?.startedAt)?actuator:undefined;
        if(operation.retry&&!checkedActuator)throw new BridgeError('process_record_changed','本次停止执行器与原请求不符，未再次停止。');
        idle();
        const progress=store.endpoint(peer.id)!.nativeHealth!.lastEventAt;
        await adapters.claude.assertIdleWorkload(peer,endpoint);
        const sampled=performance.now();

        return()=>{
          takeFence();idle();
          if(store.endpoint(peer.id)?.nativeHealth?.lastEventAt!==progress||performance.now()-sampled>MOD_REFRESH_WORKLOAD_PROOF_MS)
            throw new BridgeError('session_busy','停止前的工作状态证据已有变化，等待重新核验。');
          assertUnwatched();
          operation.commit(checkedActuator);
        };
      },{guard,retainNativeProof:source.kind==='native'});
      takeFence();guard();store.deactivate(peer.id,endpoint.epoch);
      if(!store.endpoint(peer.id))store.updatePeer(peer.id,{state:'offline'});
      await operation.resume();
    }finally{if(releaseRestart){releaseRestart();this.restoringMembers.delete(peer.id);}}
  }

  private ownedModRefresh(peer:Peer):OwnedModRefresh|undefined{
    const {store}=this.environment;return ownedModRefresh(store,peer,store.cooperationFor(peer.id));
  }

  private pendingClaudeStop(id:string):OwnedModRefresh|undefined{
    return pendingOwnedModStop(this.environment.store,id);
  }
  private pendingClaudeLaunch(id:string):OwnedModRefresh|undefined{
    return pendingOwnedModLaunch(this.environment.store,id);
  }
  private unprovenModResume(peer:Peer):OwnedModRefresh|undefined{
    const value=this.environment.store.setting<OwnedModRefresh>('modReloadRestart:'+peer.id);
    if(peer.host==='claude'&&peer.owner==='nxbridge'&&value?.sessionId===peer.sessionId&&value.code===MOD_RESUME_IDENTITY_HOLD)return value;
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
      const oldProcessGone=predatesLinuxBoot(proof.bootId)||(await probeProcesses([{pid:value.source.pid,procStart:value.source.procStart}]))[0]==='dead';
      const observation=oldProcessGone?await adapters.claude.observeResumeHandle?.(proof)?.catch(()=>undefined):undefined;
      const noHolder=observation?.originalAbsent&&await this.assertNoLiveSessionHolder(peer).then(()=>true,()=>false);
      if(!current()||fingerprint()!==changed)return;
      if(!noHolder){writeOwnedModRefresh(store,id,{...value,retryAt:Date.now()+30000});return;}

      saveNativeOwnership({...proof,phase:'failed',failure:receipt});
    }else if(!current())return;
    store.transaction(()=>{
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
      return {state:value.phase,target_revision:value.targetRevision,hold_code:value.code,status_text:exit?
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
    if(!initial||!localSpawnAbsent&&(this.isPreparing(id)||this.restarting.has(id)||this.restartChecks.has(id)||!this.enabled(id)))return;
    const current=()=>{
      const member=store.getPeer(id);
      return member?.host==='claude'&&member.owner==='nxbridge'&&member.sessionId===initial.sessionId&&
        (localSpawnAbsent||this.enabled(id)&&!this.hooks.stopped()&&!this.hooks.producersPaused())&&!this.services.takeovers.get(id)&&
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
        return {epoch:ep.epoch,bindingEpoch:ep.bindingEpoch,pid:ep.pid,procStart:ep.procStart};
    };
    const engine=this.services.managedRecovery;
    const finish=(result:'failed'|'ready'|'old',replacement?:OwnedModRefresh['replacement'])=>{
      const member=current();if(!member)return;
      const scoped=sameScope(),membership=store.cooperationFor(id);
      store.transaction(()=>{
        if(result==='failed'&&replacement){
          const active=store.endpoints(id).find(ep=>ep.active&&matchesModSource(replacement,ep));
          if(active)store.deactivate(id,active.epoch);
          const binding=store.bindings.current(id);
          if(binding&&binding.epoch===replacement.bindingEpoch&&binding.pid===replacement.pid&&binding.procStart===replacement.procStart)
            store.bindings.save({...binding,active:false});
          if(!store.endpoint(id))store.updatePeer(id,{state:'offline'});
        }
        let incident=this.modRefreshRecoveryIncident(member,initial);
        if(result==='failed'&&scoped&&membership)incident??=this.recoveryIncident(member,membership);
        if(incident?.state==='unknown'){
          if(result==='failed')engine.absent(incident);else engine.settled(incident);
        }
        if(result==='failed'&&!scoped){writeOwnedModRefresh(store,id,null);return;}
        if(result==='failed'&&incident&&!incident.ownedModRefreshProjection)
          store.setSetting(managedRecoveryKey(id),{...incident,ownedModRefreshProjection:true});
        writeOwnedModRefresh(store,id,{...initial,
          ...(membership?{roomId:membership.id,membershipId:membership.membershipId}:{}),
          phase:result==='ready'?'ready':'failed',at:Date.now(),launchPendingSince:undefined,launchOutcomeUnknown:undefined,
          nativeLaunchId:undefined,workerLaunchId:undefined,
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
            nativeLaunchId:undefined,workerLaunchId:undefined,roomId:incident.pairId,membershipId:incident.membershipId??null,
            recoveryId:incident.id,retryAt:undefined,retries:undefined});
        });return;
      }
    }
    const identity=proof?.proof.native;
    let ep=currentMemberEndpoint(store,peer);
    const routed=generation(ep,peer),submittedGeneration=routed??initial.replacement;
    if((exact?.phase==='failed'||child?.phase==='failed')&&!store.endpoint(id)){
      finish('failed');return;
    }
    let alive=false;
    if(identity&&(identity.pid!==initial.source.pid||identity.startedAt!==initial.source.procStart)){
      const [state]=await probeProcesses([{pid:identity.pid,procStart:identity.startedAt}]);
      const member=current(),latest=resume()?.proof.native;
      if(!member||latest?.pid!==identity.pid||latest.startedAt!==identity.startedAt)return;
      if(state==='dead'){
        const active=store.endpoint(id);
        if(active&&(!submittedGeneration||!matchesModSource(submittedGeneration,active)))return;
        finish('failed',submittedGeneration);return;
      }
      if(state!=='alive'){if(timedOut)lapse();return;}
      alive=true;
      ep=currentMemberEndpoint(store,member);
    }
    if(!ep&&!store.endpoint(id)&&(initial.retryAt??0)<=Date.now()&&(exact?.handle||child?.phase==='active')){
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
    const policy=matchModRefreshPermissions(initial.permissions,modRefreshPermissions(ep));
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
      if(healthy&&active.modRevision&&this.ownedClaudeLaunchReady(refreshed)&&matchModRefreshPermissions(initial.permissions,modRefreshPermissions(active))==='same'){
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
  private async reconcileDetachedClaudeStop(peer:Peer):Promise<boolean>{
    const {store,home}=this.environment,id=peer.id,pending=this.pendingClaudeStop(id);
    if(!pending||this.ownedModRefresh(peer))return false;
    const membership=store.cooperationFor(id);
    if(membership&&this.releases.has(id))return true;
    if(this.restarting.has(id)||(await probeProcesses([{pid:pending.source.pid,procStart:pending.source.procStart}]))[0]!=='dead')return true;
    const current=this.pendingClaudeStop(id),member=store.getPeer(id);
    if(!current||JSON.stringify(current)!==JSON.stringify(pending))return !!current;
    if(member&&this.ownedModRefresh(member)||this.restarting.has(id)||!store.membershipMatches(id,membership))return true;
    const proof=nativeOwnership(home,id,{includePreviousBoot:true});
    if(pending.stopActuator?.kind==='native'||pending.stopHandle||proof?.phase==='bound'&&!claudeChild(home,id)){
      if(member?.owner!=='nxbridge'||member.sessionId!==pending.sessionId||
        this.services.takeovers.get(id))return true;
      const saved=store.claudeRetirement(id),observed=!saved&&this.modStopReservation(member,pending);
      const retirement=saved??(observed&&{memberSessionId:pending.sessionId,reservation:observed.reservation,
        lease:observed.lease,routes:observed.source.active?[retirementRoute(observed.source)]:[]});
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

    store.transaction(()=>{
      if(member?.owner==='nxbridge'&&member.sessionId===pending.sessionId&&!this.services.takeovers.get(id)){
        const binding=store.bindings.current(id);
        if(!binding||matchesClaudeLease(binding,pending.sessionId,pending.source)){
          if(store.endpoints(id).some(ep=>ep.active&&matchesModSource(pending.source,ep)))store.deactivate(id,pending.source.epoch);
          if(binding)store.bindings.save({...binding,active:false});
          if(!store.endpoint(id))store.updatePeer(id,{state:'offline'});
        }
      }
      writeOwnedModRefresh(store,id,null);
    });
    return false;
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

  private legacyOwnedModStatus(peer:Peer){
    if(peer.host!=='claude'||peer.owner!=='nxbridge'||!peer.sessionId||!this.enabled(peer.id))return;
    const {store,home}=this.environment,pair=store.cooperationFor(peer.id),ep=currentMemberEndpoint(store,peer);
    if(!pair||!ep||ep.modRevision===MOD_REVISION&&(!ep.modVersion||ep.modVersion===VERSION))return;
    const stale=this.hooks.modReloadEvidence?.(peer);
    if(!stale||!reloadOutcome(store,peer.id,MOD_REVISION,stale)?.legacy)return;
    let handle:string|undefined;

    if(this.claudeRestartAuthority(peer,pair)&&ep.pid&&ep.procStart&&ep.configHome&&liveProcess(ep.pid)){
      try{
        const source=this.claudeOwnedGeneration(peer,ep);
        if(source?.kind==='native'&&source.proof.id&&source.proof.handle&&source.proof.peerId===peer.id&&
          sameDirectory(source.proof.home,home)&&sameDirectory(source.proof.configHome,ep.configHome)){
          const record=assertClaudeSession(source.proof.configHome,peer.sessionId,{pid:ep.pid,procStart:ep.procStart});
          if(record.pid===ep.pid&&record.kind==='bg')handle=source.proof.handle;
        }
      }catch{                                 }
    }
    return legacyOwnedModReloadStatus(handle);
  }

  modRefreshStatus(peer:Peer){
    const value=this.ownedModRefresh(peer)??this.pendingClaudeStop(peer.id)??this.pendingClaudeLaunch(peer.id)??this.unprovenModResume(peer);
    if(!value)return this.legacyOwnedModStatus(peer);
    if(value.code===MOD_RESUME_IDENTITY_HOLD)return this.modLaunchStatusView(peer,value);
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
    return modRefreshStatusView({...value,code});
  }

  private async advanceOwnedModRefresh(peer:Peer):Promise<boolean>{
    const {store,home,config,adapters}=this.environment,id=peer.id,pair=store.cooperationFor(id);
    if(!pair||!peer.sessionId||!['root','fork'].includes(peer.kind))return false;
    let value=ownedModRefresh(store,peer,pair);
    if(!value&&this.pendingClaudeLaunch(id))return true;
    if(!this.enabled(id))return !!value?.committed;
    const endpoint=currentMemberEndpoint(store,peer);
    const currentMod=(ep:Endpoint|undefined)=>ep?.modRevision===MOD_REVISION&&(!ep.modVersion||ep.modVersion===VERSION);
    const evidence=()=>this.hooks.modReloadEvidence?.(store.peer(id));
    const needsRestart=(stale:ModReloadEvidence|undefined)=>{
      if(!stale)return false;
      const outcome=reloadOutcome(store,id,MOD_REVISION,stale);
      return !outcome?.legacy&&(outcome?.kind==='unavailable'||outcome?.kind==='unconfirmed_limit');
    };
    if(value&&!value.committed&&endpoint&&(!matchesModSource(value.source,endpoint)||currentMod(endpoint))){
      writeOwnedModRefresh(store,id,null);value=undefined;
    }
    const parked=this.services.managedRecovery.get(id),park=parked?.launchPark;
    if(value?.phase==='waiting'&&value.code===CLAUDE_RESUME_FLAG_HOLD&&park?.code===CLAUDE_RESUME_FLAG_HOLD&&parked?.sessionId===peer.sessionId){
      if(this.launchParkHeld(peer,park,park.configHome??parked.configHome,park.proof??parked.proof))return false;
      this.services.managedRecovery.rearm(parked);this.parkChecks.delete(id);
      if(!value.committed&&endpoint&&matchesModSource(value.source,endpoint))this.services.managedRecovery.settled(parked);
    }
    if(!value){
      const stale=evidence();
      if(!endpoint?.pid||!endpoint.procStart||!stale||!needsRestart(stale))return false;
      const startedAt=Date.now();
      value={targetRevision:MOD_REVISION,sessionId:peer.sessionId,roomId:pair.id,membershipId:pair.membershipId,
        scope:stale.scope,source:{epoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch,pid:endpoint.pid,procStart:endpoint.procStart},phase:'waiting',at:startedAt,startedAt};
      writeOwnedModRefresh(store,id,value);
    }
    const initial=value;
    const scopeCurrent=()=>{
      const current=store.getPeer(id),refresh=current&&this.ownedModRefresh(current);
      return !!current&&current.owner==='nxbridge'&&current.sessionId===peer.sessionId&&store.membershipMatches(id,pair)&&
        refresh?.scope===initial.scope&&(!value?.committed||!modStopUnsettled(value)||JSON.stringify(refresh)===JSON.stringify(value));
    };
    const save=(phase:OwnedModRefresh['phase'],patch:Partial<OwnedModRefresh>={})=>{
      if(!scopeCurrent())return;
      const next={...value!,phase,at:phase===value!.phase?value!.at:Date.now(),code:undefined,reason:undefined,
        ...(phase!==value!.phase?{retryAt:undefined,retries:undefined}:{}),
        failureSource:undefined,failureCause:undefined,...patch};
      if(JSON.stringify(next)!==JSON.stringify(value))writeOwnedModRefresh(store,id,next);
      value=next;
    };
    const retryLater=(code:string|undefined,reason:string|undefined)=>{
      const retries=Math.min((value!.retries??0)+1,5),retryAt=Date.now()+Math.min(60000,5000*2**(retries-1));
      save(value!.phase,{...value,code,reason,retryAt,retries});
    };
    const fail=(code:string,reason:string|undefined,failureSource?:OwnedModRefresh['failureSource'],failureCause?:string)=>{
      save('failed',{code,reason,failureSource,failureCause});
      if(scopeCurrent()){
        const view=modRefreshStatusView(value!);
        store.event('claude.mod_restart.failed',{peerId:id,target:value!.targetRevision,code:view.hold_code,reason:view.reason});
      }
    };
    const handToRecovery=(code:string,reason:string|undefined,exited?:OwnedModRefresh['replacement'])=>{
      if(!scopeCurrent())return;

      store.transaction(()=>{
        const current=store.peer(id),previous=exited&&this.modRefreshRecoveryIncident(current,value!);
        if(exited){
          store.deactivate(id,exited.epoch);
          const binding=store.bindings.current(id);
          if(binding&&binding.epoch===exited.bindingEpoch&&binding.pid===exited.pid&&binding.procStart===exited.procStart)
            store.bindings.save({...binding,active:false});
          if(!store.endpoint(id))store.updatePeer(id,{state:'offline'});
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
    const canReconcile=()=>scopeCurrent()&&this.claudeRestartAuthority(peer,pair);
    const recovery=this.modRefreshRecoveryIncident(peer,value);
    const trackRoomStability=pair.kind==='room'&&recovery?.state==='ready';
    let liveReplacement:OwnedModRefresh['replacement'];
    const observeRoomStability=(healthy:boolean)=>{
      if(trackRoomStability){
        const current=this.modRefreshRecoveryIncident(store.peer(id),value!);
        if(current?.id===recovery?.id&&current?.state==='ready')this.services.managedRecovery.ready(id,healthy);
      }
    };
    const keepPriorMod=async(ep:Endpoint)=>{
      const alreadyServing=!!value!.servingPriorMod&&matchesModSource(value!.servingPriorMod,ep)&&this.servingPriorMod(peer,value!);
      if(alreadyServing&&!trackRoomStability)return true;
      if(!ep.modRevision||(value!.retryAt??0)>Date.now())return false;
      const serving={epoch:ep.epoch,bindingEpoch:ep.bindingEpoch,pid:ep.pid!,procStart:ep.procStart!};
      const address=ep.address;
      let reachable=false;
      try{reachable=(await this.services.runtimeHealth.probeRuntime(peer,!alreadyServing)).state==='reachable';}
      catch(error){
        observeRoomStability(false);
        if(!alreadyServing&&canReconcile())retryLater(value!.code,describeError(error).slice(0,1200));
        return false;
      }
      if(!canReconcile()){observeRoomStability(false);return false;}
      const current=store.peer(id),active=currentMemberEndpoint(store,current);
      const sameRoute=!!active?.modRevision&&active.address===address&&matchesModSource(serving,active)&&replacementPolicy(current,active)==='same';
      observeRoomStability(reachable&&sameRoute&&!!liveReplacement&&matchesModSource(liveReplacement,active));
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
      save(value.phase,{...value,replacement:{epoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch,pid:endpoint.pid!,procStart:endpoint.procStart!}});
    const guard=()=>{
      if(!canReconcile())
        throw new BridgeError('session_changed','更新插件期间原会话、房间或后台归属已改变。');
    };
    const resume=async()=>{
      await this.prepare(store.peer(id),{modRefresh:{affinity:value!.affinity,guard,claim:workerLaunchId=>{
        if(value!.phase!=='stopped')throw new BridgeError('claude_mod_restart_pending','原会话已有未结算的启动请求，等待核验。');
        const active=store.endpoint(id);
        if(active)throw new BridgeError('session_changed','原会话已重新发布连接，等待核验当前进程。');
        const native=nativeOwnership(home,id);
        save('launching',{launchPendingSince:Date.now(),...(workerLaunchId?{workerLaunchId}:native?.phase==='intent'&&native.sessionId===peer.sessionId?{nativeLaunchId:native.id}:{})});
      }}},pair.kind==='room'?pair:undefined);
      if(!this.pendingClaudeLaunch(id)){

        save('verifying',{code:store.endpoint(id)?undefined:'plugin_unavailable'});
        if(ready())save('ready');
      }
    };
    const stopped=async()=>{
      const native={pid:initial.source.pid,procStart:initial.source.procStart};
      const state=(await probeProcesses([native]))[0];guard();
      if(state!=='dead'){
        const failureSource=state==='alive'?'running':'exit_unverified';
        if(value!.phase!=='failed'&&Date.now()-value!.at>=MOD_RELOAD_SETTLE_MS)fail('claude_mod_stop_unconfirmed',value!.reason,failureSource);
        else if(value!.phase==='failed'&&value!.failureSource!==failureSource)
          save('failed',{code:value!.code,reason:value!.reason,failureSource});
        return false;
      }
      if(value!.stopActuator?.kind==='native'){
        const initialReservation=this.modStopReservation(peer,value!);
        if(!initialReservation){
          if(value!.phase!=='failed'&&Date.now()-value!.at>=MOD_RELOAD_SETTLE_MS)
            fail('claude_mod_stop_unconfirmed','缺少原生停止回执所需的配置目录、执行器或原窗口代次。','exit_unverified');
          return false;
        }
        const {reservation,legacy,lease,source}=initialReservation;
        const check=()=>{
          guard();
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
      store.deactivate(id,initial.source.epoch);
      if(!store.endpoint(id))store.updatePeer(id,{state:'offline'});
      save('stopped');
      return true;
    };
    const retryStopEvidence=(ep:Endpoint|undefined):boolean=>{
      const stale=evidence();
      return !!ep&&!!ep.modRevision&&!currentMod(ep)&&stale?.scope===initial.scope&&needsRestart(stale)&&
        matchesModSource(initial.source,ep)&&matchModRefreshPermissions(value!.permissions,modRefreshPermissions(ep))==='same';
    };
    try{
      const priorReplacement=value.replacement;
      if(value.committed&&value.phase!=='stopping'&&!probeLateStop){
        if(priorReplacement&&(!endpoint||matchesModSource(priorReplacement,endpoint))){
          if(this.preparing.has(id)||this.restarting.has(id)||this.restartChecks.has(id)||!canReconcile()){observeRoomStability(false);return true;}
          const [state]=await probeProcesses([{pid:priorReplacement.pid,procStart:priorReplacement.procStart}]);
          if(this.preparing.has(id)||this.restarting.has(id)||this.restartChecks.has(id)||!canReconcile()){observeRoomStability(false);return true;}
          const fresh=store.endpoint(id);
          if(fresh&&!matchesModSource(priorReplacement,fresh)){observeRoomStability(false);return true;}
          if(state==='dead'){
            handToRecovery('claude_mod_launch_failed',value.reason,priorReplacement);return true;
          }
          if(state!=='alive'){observeRoomStability(false);return true;}
          liveReplacement=priorReplacement;
        }
        if(ready()){
          save('ready',{servingPriorMod:undefined});return false;
        }
        if(value.targetRevision!==MOD_REVISION&&this.servingPriorMod(store.peer(id),value)&&needsRestart(evidence())){

          writeOwnedModRefresh(store,id,null);return false;
        }
      }
      if(recovery){
        if(this.preparing.has(id)||this.isRestarting(id)||this.restartChecks.has(id)||!canReconcile()){observeRoomStability(false);return true;}
        if(endpoint&&replacement(endpoint)){
          const policy=replacementPolicy(peer,endpoint);
          if(policy==='same')return !await keepPriorMod(endpoint);
          observeRoomStability(false);
          const code=policy==='changed'?'claude_mod_permission_changed':'claude_mod_permission_unverified';
          if(value.code!==code)save('failed',{code,failureSource:'exited'});
        }else{
          observeRoomStability(false);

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
        if(!needsRestart(stale))return false;
        let affinity:OwnedModRefresh['affinity'];
        let permissions=modRefreshPermissions(endpoint);
        if(!permissions){
          if(value.code!=='claude_mod_permission_unverified')save('waiting',{code:'claude_mod_permission_unverified',reason:'等待原后台发布可核验的原生权限和入站策略。'});
          return false;
        }
        await this.restartIdleClaude(peer,endpoint,pair,{
          blocked:(code,reason)=>{if(value?.code!==code||value.reason!==reason)save('waiting',{code,reason});},
          check:()=>{const fresh=evidence(),ep=store.endpoint(id);
            if(fresh?.scope!==initial.scope||!needsRestart(fresh)||!ep)
              throw new BridgeError('session_changed','当前插件或过期证据已改变，未停止原会话。');
            const observed=modRefreshPermissions(ep);
            if(matchModRefreshPermissions(permissions,observed)!=='same')
              throw new BridgeError('claude_mod_permission_unverified','原生权限或入站策略的证据已变化，等待重新核验。');
            permissions=observed;},
          prepared:(_profile,source)=>{affinity=source;},
          commit:stopActuator=>save('stopping',{affinity,permissions,committed:true,stopAttempts:1,
            stopActuator,stopHandle:stopActuator?.kind==='native'?stopActuator.handle:undefined}),
          resume:async()=>{
            if(!value!.committed)save('stopping',{affinity,permissions,committed:true});
            if(!await stopped())return;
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
              blocked:()=>{},prepared:()=>{},retry:value,
              check:()=>{if(!retryStopEvidence(currentMemberEndpoint(store,store.peer(id))))
                throw new BridgeError('session_busy','当前插件、原进程的工作状态或权限已有变化，等待重新核验。');},
              commit:()=>save('stopping',{stopAttempts:2,at:Date.now()}),
              resume:async()=>{if(await stopped())await resume();}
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
      const code=(error as BridgeError).code??'claude_mod_restart_failed',reason=describeError(error).slice(0,1200);
      const phase=value!.phase;
      const pending=this.pendingClaudeLaunch(id),latest=store.getPeer(id);
      if(phase==='launching'&&ownedCreationWasAbsent(error)&&latest&&JSON.stringify(pending)===JSON.stringify(value)){
        await this.reconcileModLaunch(latest,true);return !!this.pendingClaudeLaunch(id);
      }
      if(!scopeCurrent())return false;
      if(!this.enabled(id)||code==='member_disabled'||code==='host_disabled')return !!value!.committed;
      if(phase==='waiting'&&code===CLAUDE_RESUME_FLAG_HOLD){
        if(this.claudeRestartAuthority(peer,pair)){
          const incident=this.recoveryIncident(peer,pair),parked=parkLaunchFailure(error,home,config,peer,incident.configHome,incident.proof);
          this.services.managedRecovery.blocked(incident,error,parked);
          save('waiting',{code,reason,retryAt:undefined,retries:undefined});
        }
      }else if(phase==='waiting'&&!['session_not_found','claude_idle_stop_unsupported'].includes(code)){
        if(this.claudeRestartAuthority(peer,pair))retryLater(code,reason);
      }else if(phase==='stopping'&&(value!.stopAttempts??1)===1&&error instanceof BridgeError&&code==='session_busy'){
        save('waiting',{committed:undefined,stopAttempts:undefined,stopHandle:undefined,stopActuator:undefined,code,reason});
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
    const pending=this.memberRecoveries.get(id);if(pending)return pending;
    if(this.hooks.producersPaused()||(this.hooks.startupRecoveryBlocked??this.hooks.startupBlocked)?.(id))return Promise.resolve(false);
    const peer=this.environment.store.getPeer(id);

    if(peer?.host==='codex'&&peer.owner==='nxbridge'&&peer.sessionId&&(peer.pauseReason==='restart_incomplete'||this.hooks.codexHookHold?.(id)==='restart_incomplete'||codexRestartPending(this.environment.home,id,peer.sessionId)))this.restoringMembers.add(id);
    const work=this.pumpStage('member_recovery:'+id,()=>this.recoverPairedPeer(id,hasPending)).finally(()=>{
      if(!this.modRefreshPreflights.has(id))this.restoringMembers.delete(id);
      if(this.memberRecoveries.get(id)===work)this.memberRecoveries.delete(id);
    });
    this.memberRecoveries.set(id,work);return work;
  }

  queuedRecoveryDue(id:string):boolean{
    const {store}=this.environment;
    if(this.memberRecoveries.has(id)||!store.faults.ready('member_recovery:'+id)||this.hooks.startupRecoveryBlocked?.(id)
      ||this.preparing.has(id)||this.isRetiring(id)||this.isRestarting(id)||(this.recoveryAt.get(id)??0)>Date.now())return false;
    const peer=store.getPeer(id),pair=store.pairFor(id);
    if(!peer||!pair||pair.paused||!this.enabled(pair.claude)||!this.enabled(pair.codex)||['paused','needsHuman'].includes(peer.state)
      ||claudeAutoHolds(store,peer)||store.setting('managedSessionConflict:'+id))return false;
    const hosting=hostingRecord(store,peer),endpoint=store.endpoint(id),incident=this.services.managedRecovery.get(id);
    if(hosting?.released||hosting?.launchPark||(hosting?.nextAt??0)>Date.now()||endpoint?.pendingContext||this.services.takeovers.get(id))return false;
    if(endpoint&&this.services.runtimeHealth.runtimeProbeDue(peer,endpoint))return true;
    if(incident&&incident.state!=='closed'&&incident.state!=='ready')return this.services.managedRecovery.due(incident);
    if(!peer.sessionId)return peer.owner==='nxbridge'&&!peer.launchFailure;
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

    this.environment.store.faults.sync('member_recovery_schedule',()=>{
      const accepted=targets?undefined:new Set(this.environment.store.pendingRecipients());
      for(const pair of this.environment.store.pairs())for(const id of pairMemberIds(pair))
        recoveries.set(id,this.schedulePairedRecovery(id,targets?.has(id)??this.hooks.queuedDelivery(id,accepted?.has(id))));
      for(const id of this.environment.store.activeGroupMembers()){
        const peer=this.environment.store.peer(id);
        if(peer.host==='claude'&&peer.owner==='nxbridge')recoveries.set(id,this.schedulePairedRecovery(id,false));
      }
      for(const id of this.environment.store.ongoingCodexRecycles())if(!recoveries.has(id))recoveries.set(id,this.schedulePairedRecovery(id,false));
      for(const id of this.environment.store.ownedModRefreshMembers())if(!recoveries.has(id)&&this.pendingClaudeLaunch(id))recoveries.set(id,this.schedulePairedRecovery(id,false));
    });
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
    this.environment.store.setSetting('managedLaunchProof:'+id,{sessionId:peer.sessionId,nativeLaunchId:proof.id,configHome:proof.configHome,executable:proof.executable,profileId:proof.profileId,version:proof.hostVersion});
  }
  retirements():Record<string,RetirementRecord>{return this.environment.store.setting<Record<string,RetirementRecord>>(processRetirementsKey)??{};}
  submittedLaunchPending(id:string):boolean{
    const {store,home}=this.environment,peer=store.getPeer(id);
    return !!detachedFormationLaunch(store,id)||implicitPartnerOrigins(store,id).some(({reservation})=>implicitPartnerMayHaveStarted(reservation))||
      peer?.host==='codex'&&!peer.sessionId&&managedRuntimes(home).some(({value})=>value.peerId===id&&!!(value.unregisteredCreation||value.sessionId));
  }
  private saveRetirements(pending:Record<string,RetirementRecord>):void{this.environment.store.setSetting(processRetirementsKey,pending);}
  cancelRetirements(ids:readonly string[]):void{
    const pending=this.retirements();for(const id of ids)if(!pending[id]?.claudeNative)delete pending[id];this.saveRetirements(pending);
  }
  resetRetirement(id:string):void{
    this.updateRetirement(id,{attempts:0,nextAt:0,error:undefined,code:undefined});
  }
  private updateRetirement(id:string,update:Partial<RetirementRecord>):void{
    const pending=this.retirements();
    pending[id]={attempts:0,nextAt:0,...pending[id],...update};
    this.saveRetirements(pending);
  }
  scheduleDueRetirements():void{
    const {store}=this.environment;
    const due=Object.entries(this.retirements()).filter(([id,value])=>value.nextAt<=Date.now()&&this.enabled(id)&&!store.cooperationFor(id)&&legacyRetirementHost(store.peer(id))).map(([id])=>id);
    if(due.length)this.background('retirements',()=>this.releaseOwned(due));
  }
  queueRetirements(ids:string[]):string[]{
    const {store}=this.environment;
    const pending=this.retirements();
    const release=ids.filter(id=>{const peer=store.peer(id);return legacyRetirementHost(peer)&&peer.owner==='nxbridge'&&!store.cooperationFor(id);});
    for(const id of release)pending[id]??={attempts:0,nextAt:0};
    this.saveRetirements(pending);return release;
  }
  async releaseOwned(ids:string[]):Promise<string[]>{
    return(await this.releaseOwnedByMember(ids)).flatMap(({notes})=>notes);
  }
  async releaseOwnedByMember(ids:string[],deadline?:number):Promise<OwnedReleaseResult[]>{
    return Promise.all([...new Set(ids)].map(id=>{
      const peer=this.environment.store.getPeer(id);
      if(!peer||!legacyRetirementHost(peer))return {notes:[]};
      const active=this.releases.get(id);if(active)return active;
      if(peer.host==='claude'&&peer.owner==='nxbridge'&&!this.environment.store.cooperationFor(id)&&!this.preparing.has(id)&&!this.restarting.has(id))
        this.fenceClaudeReservation(peer);
      this.retiring.add(id);
      const work=this.releaseMember(id,deadline).finally(()=>{this.retiring.delete(id);this.releases.delete(id);});this.releases.set(id,work);return work;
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
    const initial=store.bindings.current(id);
    const route=initial&&store.endpoints(id).find(ep=>ep.mode==='claude-inbox'&&matchesClaudeLease(initial,native.sessionId!,ep));
    const leased=!!(initial&&route&&native.native?.pid===initial.pid&&native.native.startedAt===initial.procStart&&
      sameDirectory(native.configHome,initial.configHome)&&(!route.nativeSession?.userSurface||route.nativeSession.userSurface==='composer'));

    const previousRoute=initial&&store.endpoints(id).find(ep=>ep.mode==='claude-inbox'&&matchesClaudeLease(initial,peer.sessionId,ep));
    const abandonedCopy=priorCopy?.phase==='bound'&&!priorCopy.releasedToUser&&priorCopy.id!==native.id&&priorCopy.sessionId===peer.sessionId&&
      !!priorCopy.native&&sameDirectory(priorCopy.configHome,native.configHome);
    const preserveLease=!!(abandonedCopy&&
      initial&&previousRoute&&(!previousRoute.nativeSession?.userSurface||previousRoute.nativeSession.userSurface==='composer')&&
      priorCopy!.native?.pid===initial.pid&&priorCopy!.native.startedAt===initial.procStart&&sameDirectory(priorCopy!.configHome,initial.configHome));
    const routes=store.endpoints(id).filter(ep=>ep.active);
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
      if(JSON.stringify(record)!==JSON.stringify(retirement)||member?.owner!=='nxbridge'||member.sessionId!==retirement.memberSessionId||
        !this.enabled(id)||!store.membershipMatches(id,membership)||this.services.takeovers.get(id)||hostingRecord(store,member)?.released||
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
        observeStopOnly:observeStopOnly||retirement.stopAcknowledged===true,deadline,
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
            for(const ep of store.endpoints(id))if(ep.active&&routes.includes(retirementRoute(ep))&&
              !(retirement.preserveLease&&matchesClaudeLease(current,retirement.memberSessionId,ep)))store.deactivate(id,ep.epoch);
            if(!store.endpoint(id))store.updatePeer(id,{state:'offline'});
            finishReservations();
            this.updateRetirement(id,{claudeNative:{...retirement,settled:receipt}});
          });
          retirement.settled=receipt;
        }});
      if(!retirement.settled)throw new BridgeError('claude_native_retirement_waiting','尚未确认 Claude 后台预约和进程已经退出，已保留原窗口租约。');
    }
    adapters.claude.cleanupNativeRetirement(id,reservation,retirement.settled,guard);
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
    const finish=()=>{
      if(auto)store.setSetting(claudeAutoKey(id),{...auto,phase:'resolved'});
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
      if(member?.owner!=='nxbridge'||member.sessionId!==peer.sessionId||!this.enabled(id)||store.cooperationFor(id)||this.services.takeovers.get(id)||
        this.pendingClaudeStop(id)||this.pendingClaudeLaunch(id)||hostingRecord(store,member)?.released||store.setting('managedSessionConflict:'+id)||
        binding?.key!==initial?.key||binding?.epoch!==initial?.epoch||binding?.sessionId!==initial?.sessionId||
        store.endpoints(id).some(ep=>ep.active&&!previousRoutes.has(routeId(ep))))
        throw authorityChanged();
    };
    const replacement=!!(auto?.source&&native&&native.id!==auto.source.id);
    guard();
    if(replacement&&!native?.sessionId&&native?.handle){await adapters.claude.manualCopyRegistration(peer);guard();native=nativeOwnership(home,id,{includePreviousBoot:true});}
    const target=replacement&&native?.sessionId?{...peer,sessionId:native.sessionId}:peer;
    const child=claudeChild(home,id);
    const nativeRetirement=target.sessionId===native?.sessionId&&this.newClaudeRetirement(peer,native,replacement?auto?.source:undefined);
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
    if(owned||child&&!initial){
      if(child?.launchId&&child.worker&&child.native&&child.configHome)generation={
        kind:'child',peerId:id,sessionId:child.sessionId,configHome:child.configHome,address:child.address,
        launchId:child.launchId,bootId:child.bootId,worker:child.worker,native:child.native,wrapper:child.wrapper,
      };
      else throw new BridgeError('claude_release_pending','无法确认 Claude 后台的停止代次，已保留窗口与会话。');
    }

    const source=auto?.source,priorCopy=replacement&&initial&&source?.phase==='bound'&&!source.releasedToUser&&source.sessionId===peer.sessionId&&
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
        store.deactivate(id);store.updatePeer(id,{state:'offline'});
      }
      finish();
    });

    let confirmed=false;
    await adapters.claude.release(target,undefined,{guard,...(generation?{generation,settled:()=>{confirmed=true;}}:{})});
    if(generation&&!confirmed)throw new BridgeError('claude_release_pending','尚未确认 Claude 后台代次已经退出，已保留原窗口租约。');
    settle();
  }
  private async releaseMember(id:string,deadline?:number):Promise<OwnedReleaseResult>{
    const {store,adapters}=this.environment;
      if(!this.enabled(id))return{notes:[]};
      await this.preparing.get(id)?.catch(()=>{});
      await this.creationChecks.get(id)?.catch(()=>{});
      while(this.restarting.has(id))await delay(20);
      const cooperation=store.cooperationFor(id),peer=store.peer(id);
      if(!store.membershipMatches(id,cooperation))return{notes:[]};
      const implicit=implicitPartnerOrigins(store,id);
      const detached=detachedFormationLaunch(store,id);
      const submitted=!!detached||implicit.some(({reservation})=>implicitPartnerMayHaveStarted(reservation));
      let failure:unknown,completed=false,nativeRetirement:NativeRetirementRef|undefined;
      const guard=()=>{
        const current=store.getPeer(id);
        if(!current||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||!this.enabled(id)||store.cooperationFor(id)||
          store.bindings.current(id)||this.pendingClaudeStop(id)||this.services.takeovers.get(id))
          throw new BridgeError('retirement_authority_changed','成员归属已变化，保留后台。');
      };
      try{
        if(peer.owner!=='nxbridge'||cooperation||!memberEnabled(store,peer))return{notes:[]};
        if(this.services.takeovers.get(id))throw new BridgeError('foreground_active','接管窗口仍存活，未回收后台。');
        if(this.pendingClaudeLaunch(id)||this.pendingClaudeStop(id)&&await this.reconcileDetachedClaudeStop(peer))
          throw new BridgeError('claude_native_retirement_waiting','Claude 原生启动或停止结果仍待核验，已保留退役记录。');
        if(submitted&&peer.host!=='claude')guard();
        const ep=store.endpoint(id)??store.endpoints(id).filter(value=>value.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0];
        const sourceRuntime=peer.host==='codex'&&(!peer.sessionId||!ep?.address)?
          runtimeFor(this.environment.home,{peerId:id})?.value:undefined;
        if(!peer.sessionId&&(submitted||sourceRuntime?.unregisteredCreation||sourceRuntime?.sessionId)){
          await this.reconcileUnregisteredCreation(peer,'retire');
          completed=true;
          return{notes:[]};
        }
        if(submitted&&
          !(peer.host==='codex'?sourceRuntime||peer.sessionId&&ep:peer.sessionId||nativeOwnership(this.environment.home,id,{includePreviousBoot:true})||claudeChild(this.environment.home,id)))
          throw new BridgeError('session_unverified','创建请求可能已提交，但缺少可核验的原生归属，已保留预约。请用 nxbridge status 查看或等待原生登记。');
        this.rememberManagedLaunch(id);
        if(peer.host==='claude'){
          await this.releaseClaudeMember(peer,submitted,()=>{
            for(const {sourceId,reservation} of implicit)clearImplicitPartner(store,sourceId,reservation);
            if(detached)finishDetachedFormationLaunch(store,id,detached);
          },attempt=>{nativeRetirement=attempt;},deadline);
          completed=true;
          return{notes:[]};
        }
        guard();if(ep&&(!submitted||peer.sessionId))await adapters.codex.release(peer,ep,guard);guard();
        store.deactivate(id);store.updatePeer(id,{state:'offline'});
        if(peer.host==='codex'){
          const references=store.peers().filter(value=>(value.owner==='user'||!!store.cooperationFor(value.id))&&!(value.host==='codex'&&value.kind==='subagent')).flatMap(value=>store.endpoints(value.id));
          const address=sourceRuntime?.endpoint??ep?.address;
          const note=address?
            await adapters.codex.releaseRuntime(references,address,[peer],{guard,runtimeId:sourceRuntime?.id??ep?.runtimeId}):undefined;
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
              const held=await adapters.codex.releaseRuntime(references,replacement.endpoint,[peer],{runtimeId:replacement.runtimeId,guard:guardReplacement});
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
        const current=store.getPeer(id),disabled=current?.owner==='nxbridge'&&current.sessionId===peer.sessionId&&!store.cooperationFor(id)&&!this.enabled(id);
        if(!disabled){
          if(failure){
            const code=failure instanceof BridgeError?failure.code:undefined;
            const observing=code==='claude_native_retirement_waiting';
            const attempts=(pending[id]?.attempts??0)+(observing?0:1),wait=observing?2000:[0,30000,120000][attempts]??120000;
            const exhausted=!observing&&attempts>=3||code==='claude_release_unresolved'||code==='creation_evidence_missing';
            const error=describeError(failure),first=pending[id]?.code!==code||pending[id]?.error!==error;
            pending[id]={...pending[id],attempts,nextAt:exhausted?Number.MAX_SAFE_INTEGER:Date.now()+wait,error,code};
            if(first||!observing)store.event('release.failed',{peerId:id,retryInMs:exhausted?null:wait,exhausted,error});
          }
          else if(completed||!pending[id]?.claudeNative)delete pending[id];
          this.saveRetirements(pending);
        }
      }
      if(!failure)return{notes:[]};
      const pending=failure instanceof BridgeError&&failure.code==='claude_native_retirement_waiting';
      return{notes:[`${peer.name} 回收未完成：${describeError(failure)}`],...(pending&&nativeRetirement?{nativeRetirement}:{})};
  }
}
