import {BrokerLifecycleCoordinator,codexRequester,isCodexIdentityError,type StoredLaunchProof} from './lifecycle/coordinator.js';
import {BrokerHealthCoordinator} from './health/coordinator.js';
import {projectStatus,roomStatusLines} from './health/status-projection.js';
import {StatusQuietClock} from '../shared/status-visibility.js';
import {SelectionResolver} from './pairing/selection-resolver.js';
import {text,host,actorSchema,targetSchema,restartSchema,runtimeRouteSchema,profileSchema,processSchema,registerSchema,mcpRegisterSchema,hookClientSchema,mcpHookClientSchema,claudeHookClientSchema,modDiagnosticsSchema,modReadDiagnosticsSchema,questionDiagnosticsSchema} from './requests/contracts.js';
import {formatMemberCandidates,memberControlFields,memberControlTargetSchema,nativeControlCaller,roomControlMember,terminalControlMember} from './member-control-target.js';
import { codexHookContext } from '../hosts/codex/codex-hook-context.js';
import { VERSION } from '../version.js';
import {isDeepStrictEqual} from 'node:util';
import {lstatSync,statSync} from 'node:fs';
import { z } from 'zod';
import { permissionGuidance, permissionFacts } from '../integration/mcp/permission-guidance.js';
import {codexHookApproval,observeCodexPermission} from '../hosts/codex/codex-permission.js';
import { authorizeDaemonWake, daemonContextChanged, daemonWakeAuthorized } from '../hosts/codex/daemon-wake.js';
import { changeNotices, settleChangedPair } from './pairing/pair-changes.js';
import { Store, type PendingMessageFacts } from '../storage/store.js';
import { managedRegistration, managedCodexRegistration, managedDescendant, clearManagedChildConflict } from '../hosts/managed-registration.js';
import {codexRuntimeChild,codexRuntimeEndpoint,codexRuntimeRoute,codexUserWindow,type CodexRuntimeRoute} from '../hosts/codex/codex-lineage.js';
import {codexOpenRestartEligible} from '../hosts/codex/codex-open.js';
import { addManagedConflict, clearManagedConflict } from './recovery/managed-conflicts.js';
import {observeBrokerReachable,brokerOutageDiagnostic} from './broker-outage.js';
import { codexContextReceipts, type CodexAdapter, type CodexContextReceipt, type CodexThread, type CodexRestartOptions, type CodexVerificationSubject, type ConfirmCodexTailTurn, type VerifyCodexRestartDeliveries } from '../hosts/codex/adapter.js';
import type {CodexHandoffFailure} from '../hosts/codex/codex-handoff.js';
import { readCodexHistory, type HistoryCheckpoint } from '../hosts/codex/codex-history.js';
import type {ClaudeAdapter} from '../hosts/claude/adapter.js';
import type {AgyAdapter} from '../hosts/agy/adapter.js';
import {ClaudeMcpAuthority,CLAUDE_ROOT_TOOLS} from '../hosts/claude/mcp-authority.js';
import type {CommonHostOps} from '../hosts/host-contract.js';
import {liveProcess} from '../process/process.js';
import {escapeInboxBody,peerAddress} from '../hosts/claude/claude-inbox.js';
import {assertClaudeSession} from '../hosts/claude/claude-session.js';
import {BridgeError,DeliveryError,RuntimeRecoveryHold,describeError} from '../shared/errors.js';
import { redactDiagnosticText,redactDiagnosticView } from '../shared/diagnostic-redaction.js';
import {DEFAULT_RETENTION} from '../config/defaults.js';
import {hostLabel,pairMemberIds,WAKE_NOTICE, ROOM_WAKE_NOTICE,HEALTH_WAKE_NOTICE,OWN_CHILDREN_WAKE_NOTICE,completionWakeId,ownChildrenWakeId,ownChildrenWakeMarker,isEmbeddedWake,otherHost,partnerOf,type Actor,type BridgeConfig,type Endpoint,type Message,type Peer,type Pair,type PeerState,type RegisterInput,type SessionBinding,type Host} from '../types.js';
import {delay,displayTimestamp} from '../shared/time.js';
import {sameDirectory} from '../shared/files.js';
import {settleFileRead} from '../shared/file-observation.js';
import {retirementStatus,retirementViews} from './recovery/retirement-state.js';
import {verifiedLaunchStatus} from '../hosts/session-launch.js';
import {type ServiceOrigin} from '../ipc/ipc.js';
import { Questions,type PartnerQuestion } from '../integration/mcp/questions.js';
import type {QuestionPresentation,TaskUserProvenance,UserQuestionDestination} from '../integration/mcp/question-audience.js';
import { fileHintFields } from './delivery/file-references.js';
import { References } from './delivery/references.js';
import { SubagentCompletions, SUBAGENT_PROGRESS_STALE_MS } from './subagent-completions.js';
import { subagentObservationReason } from './subagent-observation-text.js';
import { TurnEndCoordinator } from './turn-end.js';
import {StartupRoutes,STARTUP_SERVING_METHODS,waitForStartupCatchup} from './startup-routes.js';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import {TurnEndEvidence} from './turn-end-evidence.js';
import type {CompletionHold} from './turn-end-text.js';
import { runtimeProfile } from './profiles/runtime-profile.js';
import { type PartnerProfiles, codexProfileSchema, hasProfile, partnerProfileAction } from './profiles/partner-profile.js';
import { PartnerProfileCoordination } from './profiles/coordination.js';
import { frozenProfileStatus, profileDefaults, syncFrozenProfiles } from './profiles/frozen-profile.js';
import { modelError, modelPeerName, modelStatus, referenceDeny } from '../integration/mcp/model-output.js';
import { manualCodexRestart, type RestartSelector } from '../hosts/codex/codex-restart.js';
import { captureUserLaunch, captureDaemonLaunch, profileMetadata, setPreferredProfiles } from '../hosts/launch-profiles.js';
import { launchStatus, selectHostLaunch, prepareOwnedLaunch, assertLaunchPreconditions } from '../hosts/host-launch.js';
import { loadBridgeConfig } from '../config/configuration.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {TurnHealthTracker,RECENT_PROGRESS_MS,type TurnHealth} from './health/turn-health.js';
import { ForegroundHealth, nativeHealthSchema } from './health/foreground-health.js';
import {providerBlocked,modelRequestText} from '../hosts/codex/codex-model-request.js';
import { InHostConfiguration, modelConfigurationSchema, type ConfigurationSession } from '../config/config-in-host.js';
import {configurationText} from '../config/config-text.js';
import { CLAUDE_LAUNCH_DIAGNOSTICS, claudeBackground } from '../hosts/claude/claude-capability.js';
import { claudeChild, childCall, childHandoff, findClaudeChild, recordClaudeForeground, stopClaudeChild } from '../hosts/claude/claude-child.js';
import { processIdentity, probeProcesses, processProbeStatus, processAncestryStatus, codexProcessIdentity } from '../process/process.js';
import { ownedProcessState } from '../process/process-stop.js';
import { WindowsIdentitySession } from '../process/windows/windows-identity-session.js';
import { hook as executeHook,type HookExecution } from '../integration/hooks/hook-control.js';
import {CLAUDE_MOD_END_METHOD,CLAUDE_SESSION_END_METHOD} from '../integration/hooks/hook-client.js';
import {codexHookContextBudget} from '../integration/hooks/hook-output.js';
import {registeredNeutralRules} from '../shared/member-rule-capability.js';
import {claudeIdentity,claudePosixHookHost} from '../hosts/claude/identity.js';
import { hookGuardTimeout } from '../integration/hooks/hook-output.js';
import {CLAUDE_MOD_END_REQUEST_MS,hookBudget,hookDeadline,remainingTime} from '../shared/time-budget.js';
import {DeliveryHealth,isRoomHealthNotice,isStaleDeliveryNotice} from './health/delivery.js';
import {roomNoticeScope,runtimeNoticeText,type RuntimeAvailability,type RuntimeNotice} from './health/contracts.js';
import { readCodexThread } from '../hosts/codex/codex-evidence.js';
import { codexThreadIdle } from '../hosts/codex/codex-thread-state.js';
import { RuntimeIncidents } from './health/runtime-incidents.js';
import { SKIPPED } from './fault-boundary.js';
import { CommunicationTips } from './delivery/communication-tips.js';
import { IdleNotices } from './health/idle-notices.js';
import { PairAnomalies,hookPairIssues } from './pairing/pair-anomalies.js';
import { reloadStatusView, reloadBlockerLabel, recordReloadAttempt, RELOAD_BLOCKERS, RELOAD_RESULTS, RELOAD_TRIGGERS } from '../integration/mod/mod-reload.js';
import { MOD_REVISION } from '../mod-revision.js';
import {ownedProcesses,ownedRecordMatchesGeneration} from '../process/owned-processes.js';
import { nativeOwnership, nativeOwnershipRecords, saveNativeOwnership } from '../process/owned-native.js';
import { migrateLegacyOwnership } from '../process/legacy-owned.js';
import { processOwnershipSummary } from '../process/process-audit.js';
import { retireUnconfirmedContainers } from '../process/process-cleanup.js';
import { pruneDeadProcessRecords } from '../process/process-records.js';
import { claudeRecoveryBoundary, claudeRecoveryWorkChanged, hookContextMatches, registrationWindow, windowKey } from '../integration/hooks/session-bindings.js';
import { preSubmitError } from '../storage/storage-errors.js';
import { contextNotice } from './health/context-notices.js';
import type { TargetSelector } from './pairing/admin-target.js';
import {runtimeFor,localCodexEndpoint,saveManagedRuntime,reconcileManagedRuntimeConflicts,managedRuntimes} from '../hosts/managed-runtimes.js';
import {assertBrokerOwner} from './broker-owner.js';
import {boundCodexRuntime,planDuplicateCodexRetirement,referencesCodexDuplicate} from './recovery/duplicate-codex-runtime.js';
import {supportsDuplicateCodexKeeper,supportsDuplicateCodexStop} from '../hosts/codex/codex-duplicate-retirement.js';
import {commitCodexLaunchProof} from './recovery/codex-launch-proof.js';
import {completeRestartProfile} from '../hosts/codex/codex-restart-profile.js';
import { Recovery } from './recovery/recovery.js';
import {RoomCoordinator,resolveRoomMember,roomRequestFingerprint,type RoomCoordinatorPorts,type RoomMemberFactChange,type RoomRosterChange,type RoomSendRequest} from './rooms/coordinator.js';
import {currentMemberEndpoint,observedMemberFacts} from './rooms/member-facts.js';
import {roomOutboundStatus,type RoomOutboundReason} from './rooms/outbound-status.js';
import {currentUserMembership,nativeRequestOrigin,observedUserOrigin,questionPresentationSurface,sameUserOrigin,type NativeRoomUser} from './rooms/native-user.js';
import {plainClaudeQuestion,supportsQuestionForm,type UserWindowOrigin} from '../shared/native-user.js';
import {RoomServices} from './rooms/services.js';
import {resolveRoomReceiptByToken} from './rooms/runtime.js';
import {RoomFormationService} from './rooms/formation-service.js';
import {RoomFormationHosts} from './rooms/formation-hosts.js';
import {hostEnabled,hostOffResult,requireHostEnabled} from '../config/host-enabled.js';
import {RoomEngineAdmission} from './rooms/engine-admission.js';
import type {MemberRulesComposer} from './rooms/instructions.js';
import {roomImageSelection} from './rooms/images.js';
import type {CooperationMembership,Room,RoomAttachment} from '../shared/room-model.js';
import {IMAGE_LIMITS} from '../media/contracts.js';
import {isPassiveRoomCopy,roomWakeWork} from './rooms/wake-policy.js';
import {receivedRoomMessage,roomAlias,roomHeader,roomMemberName} from './rooms/presentation.js';
import {formatPendingHintLine,roomPendingProjection,type PendingInboxProjection} from './rooms/pending-projection.js';
import {catchUpCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {codexMessageReadTool,codexToolOutputReceipts} from '../hosts/codex/codex-history.js';
import {resolvePairMessageId,resolveRoomMessageId,shortRoomMessageId} from './rooms/message-ids.js';
import {SHORT_MESSAGE_ID_MIN,ambiguousMessageError} from '../shared/message-ids.js';
import {agyRecoveryBlockedNotice,deliveryHeldNotice,launchFailureText,managedClaudeContextHold,memberJoinedText,nativeRequestNotice,roomReplyHint,roomSendResult} from '../integration/room-copy.js';
import {modelRoomError,pairOnlyRoomError} from '../integration/mcp/room-error.js';
import {TopicRelease} from './rooms/topic-release.js';
import {claudeSessionEndSchema,imageCaptureSchema,roomReceiptSchema,roomReadSchema,roomSendSchema} from './requests/contracts.js';
import { installedCacheStatus } from '../install/installation.js';
import { registerPendingCodex } from './pending-windows.js';
import { WindowRecovery,continuationRepairText,type RelationshipOperation } from './recovery/window-recovery.js';
import {formationHoldText} from '../integration/room-formation-view.js';
import {ResourceHealth} from './health/resource-health.js';
import { ModReadServer, type ModReadOperation } from '../integration/mod/mod-read-server.js';
import { mod, type ModExecution } from '../integration/mod/mod-control.js';
import { bindModReadReceipt, readModReadReceipt, type ModReadReceipt } from '../integration/mod/mod-read-receipt.js';
import {lossNotices,pairLoss,pairLossKey,type PairLossCause} from './pairing/pair-loss.js';
import { pairLossView, restorableOwnedPartner, partnerConfigHome, refreshRestoreObservations, verifyOwnedPartnerHistories } from './pairing/pair-restore.js';
import {verifySessionHistory} from './recovery/session-history.js';
import {LINEAGE_DRAFT_HELD,selectionMessageId,type SendIntent} from './pairing/pair-selection.js';
import { EmbeddedWakeSignals } from '../ipc/embedded-wake.js';
import { CodexWakeSignals, CODEX_WAKE_RETRY_MS, codexWakeScope } from '../hosts/codex/codex-wake.js';
import { readMessages, readMessagesSchema } from './delivery/message-history.js';
import { nativeInboundSchema, nativeDecisionSchema, nativeProfileSchema,claudeTurnStopSchema,claudeTurnCompletedSchema,claudeHumanPromptSchema,modContextRecoverySchema } from '../integration/mod/mod-protocol.js';
import { DeletedSessions, sessionPresence } from './deleted-sessions.js';
import { nativeAutoModeSchema, nativeBackgroundSchema, observeClaudeAuto, claudeAutoKey, claudeAutoStatus, claudeAutoHolds, type ClaudeAutoFallback } from '../hosts/claude/claude-auto-mode.js';
import {ClaudeInbound,inboundAdmission,inboundWarning} from '../hosts/claude/claude-inbound.js';
import { CodexHookTrust, hookApprovalRequired, readCodexHookTrust } from '../hosts/codex/codex-hook-trust.js';
import {configHomeKey,hookOpenRestartNotice} from '../hosts/codex/codex-hook-text.js';
import {recordMcpCleanup} from './health/mcp-cleanup.js';
import type {McpCleanupReceipt} from '../process/posix/mcp-groups.js';
import {CodexHooks} from './lifecycle/codex-hooks.js';
import {restartCodexClient} from '../hosts/codex/codex-restart-client.js';
import { CodexDaemons, daemonPermission } from '../hosts/codex/codex-daemon.js';
import { CodexDirectDelivery } from '../hosts/codex/codex-direct.js';
import { noticeSignal } from './health/notice-policy.js';
import { disabledMember, memberEnabled, memberOffResultFor, requireMemberEnabled, writeMemberControls } from './member-control.js';
import { ManagedRecovery, recoverPartnerSchema, recoveryPrecondition } from './recovery/managed-recovery.js';
import { isExternalTerminal, requireExternalTerminal, terminalOriginSchema, HOSTING_TERMINAL_MESSAGE, type TerminalOrigin } from '../hosts/user-origin.js';
import { ConfigurationReload } from '../config/config-reload.js';
import {clearImplicitPartner,implicitPartner,implicitPartnerPending,implicitPartnerWork} from './pairing/implicit-partner.js';
import {explicitPairChoiceKey,implicitPartnerKey,implicitPartnerMayHaveStarted} from '../storage/settings.js';
import {detachedFormationLaunch,formationLaunchPending,recheckFormationCreation,sourcePermission} from './rooms/formation-activation.js';
import { observedCodexTakeoverWindow, Takeovers } from './recovery/takeover.js';
import {TakeoverPermissions} from './recovery/takeover-permission.js';
import {takeoverRestoreUnavailable} from '../hosts/codex/codex-takeover-permission.js';
import {takeoverPermissionStatus} from './recovery/takeover-permission-copy.js';
import type {TakeoverPermissionEvidence} from '../hosts/takeover-permission.js';
import { ProviderRecovery } from './recovery/provider-recovery.js';
import { captureLegacyTakeovers } from './recovery/legacy-takeover.js';
import {hostingRecord,hostingGate,hostingStatus,writeHosting,closeHostedWindow,codexForegroundEnd,codexForegroundEndKey,type CodexForegroundEnd,SessionTransfers} from './recovery/session-hosting.js';
import {CodexDeliveryGate} from './delivery/codex-delivery-gate.js';
import {ProviderPauseRuntime} from './health/provider-pause-runtime.js';
import {isGroupHealthWake} from './health/group-health-notices.js';
import {TAKEOVER_VERIFY_STEPS} from './delivery/codex-delivery-hold-text.js';
import { readSessionProfile, sessionFile } from '../hosts/codex/codex-session-profile.js';
import { stopCodexRuntime } from '../hosts/codex/codex-restart.js';
import { timeCodexRestart, traceCodexRestartHeld, traceCodexRestartReplacement, traceCodexRestartTarget, withCodexRestartTiming } from '../hosts/codex/codex-restart-timing.js';
import { CodexForegroundWindows, matchingCodexForegroundWindows, type CodexForegroundWindow } from '../hosts/codex/codex-foreground.js';
import type {CustodyAcquisition,CustodySeal,ParkedCustody} from './broker-custody.js';
import {startupReservationNoticeObserver} from './broker-startup.js';

const RECEIVE_BATCH_BYTES=1024*1024;
const DELIVERY_NOTICE_PICKUP='nxbridge pickup notice: outgoing delivery status pending -> claude.receive_messages()';
const CLAUDE_START_DISPLAY_MS=120_000;

const CLAUDE_CONTEXT_UNVERIFIED={
  user_text:'nxbridge 暂时无法确认本窗口当前的会话，本窗口的 nxbridge 收发先暂停，消息保留原状态。如果一直这样，请在 Claude 空闲时关闭这个窗口，再用 claude --resume 选回当前会话。',
  model_message:"nxbridge cannot verify this window's current session; nxbridge calls from this window are paused and messages keep their recorded state. If it persists, tell the user: close this window when idle and reopen the session with claude --resume.",
};
function awaitingClaudeStart(binding:SessionBinding):boolean{
  return binding.transitioning&&binding.contextEndAt!==undefined&&Date.now()<binding.contextEndAt+CLAUDE_START_DISPLAY_MS;
}
const receivedNotice=(notice:RuntimeNotice)=>({notice_id:notice.id,source:notice.source??'runtime_monitor',message:notice.message});
type RestartRequest=RestartSelector&{request_id?:string};

export interface Adapters extends Record<Host,CommonHostOps> {
  codex:CodexAdapter;
  claude:ClaudeAdapter;
  agy:AgyAdapter;
}

interface TurnRecoveryNotice {
  request_id?:string;pair_id:string;peer_id:string;session_id:string|null;turn_id?:string;notice_id:string;
  action:'continue_failed'|'interrupt_stalled';providerIssue:boolean;
}

const QUIET_OFF_METHODS=new Set(['hook','hook.client','hook.client.mcp','hook.client.claude',CLAUDE_SESSION_END_METHOD,CLAUDE_MOD_END_METHOD,'context.end','receive',
  'observe','peer.state','peer.prompt','peer.turn.stop','peer.turn.completed','room.status','messages.pending-hint','recovery.facts']);

function claudeSessionRecordAbsent(configHome:string,pid:number):boolean{
  const dir=path.join(configHome,'sessions');
  try{return lstatSync(path.join(dir,pid+'.json'),{throwIfNoEntry:false})===undefined&&statSync(dir,{throwIfNoEntry:false})?.isDirectory()===true;}
  catch{return false;}
}

export class Broker {
  private readonly statusQuietClock=new StatusQuietClock();
  private roomServices?:RoomServices;
  private roomFormation?:RoomFormationService;
  private formationHosts?:RoomFormationHosts;
  private readonly claudeMcpAuthority=new ClaudeMcpAuthority();
  private readonly memberLifecycle:BrokerLifecycleCoordinator;
  readonly profiles:PartnerProfiles;
  private readonly profileCoordination:PartnerProfileCoordination;
  private readonly takeoverPermissions:TakeoverPermissions;
  readonly questions:Questions;
  readonly references:References;
  readonly subagentCompletions:SubagentCompletions;
  readonly turnEnds:TurnEndCoordinator;
  private readonly turnEndEvidence=new TurnEndEvidence();
  readonly recovery:Recovery;
  roomCoordinator?:RoomCoordinator;
  private topicRelease?:TopicRelease;
  private roomRuntime?:{pump?:()=>Promise<void>;stop?:(releaseOwned:boolean)=>Promise<void>|void};
  readonly managedRecovery:ManagedRecovery;
  private takeovers:Takeovers;
  private transfers:SessionTransfers;
  private codexDelivery:CodexDeliveryGate;
  readonly providerPauses:ProviderPauseRuntime;
  readonly communicationTips:CommunicationTips;
  readonly configuration:InHostConfiguration;
  private readonly configurationReload:ConfigurationReload;
  private configurationWindows=new Map<string,{epoch:string;pid:number;procStart:string}>();
  private timer?:NodeJS.Timeout;
  private pumping?:Promise<void>;
  private pumpRequested=false;
  private readonly deliveryWakes=new Set<string>();
  private stopped=false;
  private handoff:'room_draining'|'draining'|'acquiring'|'sealed'|undefined;
  private startupActive=false;
  private startupServing=false;
  private startupCatchups=new Map<string,Promise<void>>();
  private duplicateRetirement?:Promise<boolean>;
  private readonly startupRoutes=new StartupRoutes(id=>{
    if(this.stopped)return;
    this.store.event('broker.route.recovery_pending',{memberId:id});
    queueMicrotask(()=>void this.pump());
  });
  private promotedObservers?:ReadonlySet<string>;
  private scheduling=false;
  private admitted=0;
  private questionWaits=0;
  private engineAdmission?:RoomEngineAdmission;
  private detachObservers:(()=>void)[]=[];
  private codexSubscriptionChecks=new Map<string,Promise<unknown>>();
  private codexObservationChecks=new Map<string,Promise<void>>();
  private codexObservationRefresh=new Set<string>();
  private codexForeground:CodexForegroundWindows;
  private readonly codexTranscript:(peer:Peer,limitedDiscovery?:boolean)=>string|undefined;
  private readonly codexTranscriptDiscovery=new Map<string,{scope:string;at:number;file?:string}>();
  private readonly selectionResolver:SelectionResolver;
  private pairChanges=0;
  private lifecycle=new Map<string,Promise<unknown>>();
  private changingMembers=new Map<string,{scope:string;count:number}>();
  private windowRecovery:WindowRecovery;
  private startupContinuingQuestions?:Set<string>;
  readonly deletedSessions:DeletedSessions;
  readonly daemons:CodexDaemons;
  private identityConflicts=new Map<string,{endpoint:string;pid:number;procStart:string;error:BridgeError;attempts:number}>();
  private wakeSignals:EmbeddedWakeSignals;
  private codexWake:CodexWakeSignals;
  private codexDirect:CodexDirectDelivery;
  private codexWakeWork=new Map<string,Promise<void|typeof SKIPPED>>();
  private restartRequests=new Set<string>();
  private lastReconcile=0;
  private lastMaintenance=0;
  private recordMaintenance?:Promise<void>;
  private reconciling=new Map<string,Promise<boolean>>();
  private reconcileOffline=new Map<string,{endpoint:Endpoint;sessionId:string|null;retryAt:number}>();
  readonly health=new TurnHealthTracker();
  readonly foregroundHealth:ForegroundHealth;
  readonly deliveryHealth:DeliveryHealth;
  readonly claudeInbound:ClaudeInbound;
  readonly idleNotices:IdleNotices;
  readonly pairAnomalies:PairAnomalies;
  private hookTrust:CodexHookTrust;
  private codexHooks:CodexHooks;
  private hookChecks=new Map<string,Promise<void>>();
  private hookIdentity?:WindowsIdentitySession;
  private hookReceipts=new Map<string,{ack:()=>Promise<void>;timer:NodeJS.Timeout}>();
  readonly incidents:RuntimeIncidents;
  private readonly modReads:ModReadServer;
  private readonly runtimeHealth:BrokerHealthCoordinator;
  private providerRetries=new Map<string,Record<string,unknown>>();
  private providerRecovery:ProviderRecovery;
  private captureLaunch=captureUserLaunch;
  private launchPreferenceKey?:string;
  private noticeStartupReservation?:boolean;
  private readonly observeStartupReservationNotice:()=>boolean;
  constructor(readonly store:Store,readonly config:BridgeConfig,readonly adapters:Adapters,readonly home:string,readonly origin?:ServiceOrigin,readonly runtime?:{entry:string;generation:string;buildId?:string;windowsIndependent?:boolean},readonly resources?:ResourceHealth,configurationReload=new ConfigurationReload(home),private readonly handoffInProgress=()=>false){
    this.providerPauses=new ProviderPauseRuntime(store,address=>adapters.codex.connect(address),()=>queueMicrotask(()=>void this.pump()));
    this.selectionResolver=new SelectionResolver(store,config,{actor:(...args)=>this.actor(...args),syncPendingWindows:(...args)=>this.syncPendingWindows(...args),probeRuntime:(...args)=>this.runtimeHealth.probeRuntime(...args),sendWithHealth:(...args)=>this.sendWithHealth(...args),applySelection:(...args)=>this.applySelection(...args),retireImplicitPartner:(...args)=>this.retireImplicitPartner(...args),
      reconcileCreation:(peer,authorize)=>this.memberLifecycle.reconcileUnregisteredCreation(peer,'continue',authorize),
      admitDraft:(peer,actor,selection)=>{if(!this.store.cooperationFor(peer.id))this.requireLegacyAdmission([peer],actor,selection);}});
    this.profileCoordination=new PartnerProfileCoordination({store,config,adapters,home},{
      nativeIdle:id=>this.roomServices?.agy.profileReady(id)??false,
      applied:peer=>{if(peer.host==='agy')this.roomServices?.agy.launchInputsChanged();},
      lifecycle:id=>({stopped:this.stopped,enabled:this.enabled(id),preparing:this.memberLifecycle.isPreparing(id),restarting:this.memberLifecycle.isRestarting(id),retiring:this.memberLifecycle.isRetiring(id),takingOver:!!this.takeovers.get(id)}),
      beginChange:id=>this.memberLifecycle.beginRestart(id),
      pump:()=>this.pump(),
    });
    this.profiles=this.profileCoordination.profiles;
    this.incidents=new RuntimeIncidents(store);
    this.codexForeground=new CodexForegroundWindows(store,window=>this.endCodexForeground(window));
    this.windowRecovery=new WindowRecovery(store,probeProcesses,async (peer,guard)=>{
      const endpoint=this.store.endpoint(peer.id);if(peer.host!=='codex'||!endpoint)return;
      await this.adapters.codex.release(peer,endpoint,guard);guard();this.store.deactivate(peer.id,endpoint.epoch);
    },peer=>this.memberLifecycle.nativeSessionState(peer),async input=>await managedCodexRegistration(store,this.home,input,(runtime,id)=>this.adapters.codex.inspectThread(runtime,id))??await managedRegistration(store,this.home,input,undefined,(proof,input)=>this.adapters.claude.corroborateRegistration(input,proof)));
    this.daemons=new CodexDaemons(store,config,home,input=>this.register(input,{daemonForkParent:input.endpoint.daemon?.forkedFromId}));
    this.wakeSignals=new EmbeddedWakeSignals(store);
    this.codexWake=new CodexWakeSignals(store);
    this.subagentCompletions=new SubagentCompletions(store);
    this.codexDirect=new CodexDirectDelivery(store,{
      injectionState:(peer,endpoint,options)=>this.codexDeliveryTransport(endpoint).injectionState(peer,endpoint,options),
      inject:(peer,endpoint,callId,output)=>this.codexDeliveryTransport(endpoint).inject(peer,endpoint,callId,output),
      continueInjected:async(peer,endpoint,cause)=>{
        const id=this.subagentCompletions.reserve(peer,'native_existing');
        if(!id)throw new DeliveryError('wake_coalesced','父会话已有待消费的唤醒。');
        try{const turn=await this.codexDeliveryTransport(endpoint).continueInjected(peer,endpoint,cause);this.subagentCompletions.outcome(peer,id,'submitted',turn);return turn;}

        catch(error){this.subagentCompletions.outcome(peer,id,'not_submitted');throw error;}
      }
    });
    this.foregroundHealth=new ForegroundHealth(store);
    this.questions=new Questions(store,config);
    this.recovery=new Recovery(store,roomId=>this.roomServices?.agy.status(roomId)?.status_text?.en,
      (roomId,host)=>this.roomCoordinator?.memberViews(roomId,host));
    this.managedRecovery=new ManagedRecovery(store);
    this.providerRecovery=new ProviderRecovery(store);
    this.takeovers=new Takeovers(store,probeProcesses,undefined,peer=>this.memberLifecycle.nativeSessionState(peer));
    this.deletedSessions=new DeletedSessions(store,config,{
      presence:peer=>sessionPresence(store,peer,probeProcesses,home),
      holder:async peer=>{const state=await this.memberLifecycle.nativeSessionState(peer);if(state!=='dead')return state;try{await this.memberLifecycle.assertNoLiveSessionHolder(peer);return'dead';}catch{return'unknown';}},
      busy:peer=>this.producersPaused||this.startupBlocked(peer.id)||this.memberLifecycle.isPreparing(peer.id)||this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isRetiring(peer.id)||!!this.takeovers.get(peer.id)||!!this.store.setting('managedSessionConflict:'+peer.id)||this.managedRecovery.get(peer.id)?.state==='recovering',
      change:(pair,work)=>this.changePair(work,pair.id,pairMemberIds(pair)),cancel:id=>this.questions.cancelPeer(id),
      prepare:async(peer,source,authorize,beforeCreate)=>{await this.memberLifecycle.prepare(peer,{provisional:{peerId:source.id,sessionId:source.sessionId!,authorize,beforeCreate}});},
      beforeCreate:()=>{if(this.stopped)throw new BridgeError('stopping','协调器正在关闭。');this.requireIndependentBackground();},
      retire:id=>{const ids=this.memberLifecycle.queueRetirements([id]);this.background('deleted_replacement_retirement:'+id,()=>this.memberLifecycle.releaseOwned(ids));},
      notifyFailure:(peer,loss)=>this.background('deleted_replacement_notice:'+loss.id,()=>this.runtimeHealth.notifyDeletedReplacementFailure(peer,loss)),
      admissionHeld:peer=>!!this.roomFormation?.formation.outsideHold(peer,[otherHost(peer.host)]),
    });
    this.transfers=new SessionTransfers(store,config,home,{hostingStatus:peer=>this.hostingStatus(peer),holder:peer=>this.memberLifecycle.nativeSessionState(peer),loaded:(peer,endpoint)=>adapters.codex.sessionState(peer,endpoint),daemon:async(peer,runtime)=>{
      const configHome=hostingRecord(store,peer)?.configHome;if(!configHome)return'unknown';
      try{const connection=await this.daemons.scan(configHome,runtime,true);return connection?connection.threads.some(thread=>thread.id===peer.sessionId)?'alive':'dead':'unknown';}catch{return'unknown';}
    },inspect:(runtime,id)=>adapters.codex.inspectThread(runtime,id),cleanup:async(peer,address,guard)=>{const note=await adapters.codex.releaseRuntime([],address,[{...peer,owner:'nxbridge'}],{guard});if(note)throw new BridgeError('holder_unknown',note);},prepare:async peer=>{const membership=store.cooperationFor(peer.id);await this.memberLifecycle.prepare(peer,{},membership?.kind==='room'?membership:undefined);},enabled:peer=>{this.requireEnabled(peer);this.memberLifecycle.codexRecycle.requireUnfenced(peer.id);},stop:async(peer,endpoint,guard)=>{
      const rpc=await adapters.codex.connect(endpoint.address),deadline=Date.now()+15000;
      while(true){const result=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});if(result.thread?.id!==peer.sessionId)throw new BridgeError('session_changed','原生线程已改变。');const status=result.thread.status;
        if(status?.activeFlags?.some((flag:string)=>/approval|input/i.test(flag)))throw new BridgeError('pending_approval','请先 nxbridge open codex 打开原会话并处理审批，再释放后台。');
        if(['idle','notLoaded'].includes(status?.type))break;if(Date.now()>=deadline)throw new BridgeError('native_work_pending','原生任务仍在运行，未停止后台；请等待完成后重试。');await delay(100);
      }
      await this.reconcile(peer.id);guard();
      await stopCodexRuntime({peer,endpoint,home,connect:address=>adapters.codex.connect(address),guard,onStopped:()=>this.retireCodexRuntime(endpoint)});
    }});
    store.applyRotation=rotation=>{this.questions.rotate(rotation,this.startupContinuingQuestions);this.recovery.rotated(rotation);};
    store.applyContextEnd=peerId=>this.questions.endContext(peerId);
    this.deliveryHealth=new DeliveryHealth(store,recipient=>this.nativeUserNoticeView(recipient));
    this.deliveryHealth.bindForegroundWindow(id=>{const peer=store.getPeer(id);return !peer||this.isForegroundOpen(peer);});
    this.takeoverPermissions=new TakeoverPermissions(store,this.deliveryHealth,{
      codex:{observe:(peer,original)=>adapters.codex.observeTakeoverPermission(peer,original),
        probe:(...args)=>adapters.codex.probeTakeoverPermission(...args),restore:(...args)=>adapters.codex.restoreTakeoverPermission(...args),
        probeGeneration:(peer,endpoint)=>adapters.codex.takeoverProbeGeneration(peer,endpoint),
        unavailable:takeoverRestoreUnavailable,references:peer=>adapters.codex.takeoverPermissionReferences(peer)},
    },{
      active:id=>!!this.takeovers.get(id),
      available:(peer,opening)=>{
        const endpoint=store.endpoint(peer.id);
        return peer.state==='ready'&&!this.producersPaused&&!this.startupBlocked(peer.id)&&this.enabled(peer.id)&&!hostingGate(store,peer)
          &&!this.memberLifecycle.isPreparing(peer.id)&&(opening||!this.memberLifecycle.isRestarting(peer.id))&&!this.memberLifecycle.isRetiring(peer.id)
          &&!!endpoint&&!matchingCodexForegroundWindows(store,endpoint.address,peer.sessionId??undefined).length;
      },
      authorized:(peer,endpoint,room,requester)=>{
        const ids=room.kind==='pair'?store.cooperationMembers(room.id):[peer.id,...(requester?[requester.id]:[])];
        return ids.every(id=>this.enabled(id)&&!store.bindings.current(id)?.transitioning&&!store.endpoint(id)?.pendingContext)
          &&!this.startupBlocked(peer.id)&&!this.memberLifecycle.isRetiring(peer.id)
          &&!matchingCodexForegroundWindows(store,endpoint.address,peer.sessionId??undefined).length;
      },
      roomScope:peer=>this.roomNoticeScope(peer),
      occupy:id=>this.memberLifecycle.beginRestart(id),stopped:()=>this.producersPaused,
    });
    this.takeovers.permissions=this.takeoverPermissions;
    adapters.codex.acceptedTakeoverPermission=id=>this.takeoverPermissions.accepted(id);
    this.codexTranscript=(peer,limitedDiscovery=false)=>{
      const endpoint=store.endpoint(peer.id),known=store.setting<{sessionId:string;file:string}>('codexTranscript:'+peer.id);
      const source=endpoint?.nativeSession?.transcriptPath??(known?.sessionId===peer.sessionId?known.file:undefined);
      if(source||!endpoint?.configHome||!peer.sessionId)return source;
      if(!limitedDiscovery)return sessionFile(endpoint.configHome,peer.sessionId);

      const scope=JSON.stringify([peer.sessionId,endpoint.epoch,endpoint.configHome]),now=Date.now(),previous=this.codexTranscriptDiscovery.get(peer.id);
      if(previous?.scope===scope&&now>=previous.at&&now-previous.at<CODEX_WAKE_RETRY_MS)return previous.file;
      this.codexTranscriptDiscovery.set(peer.id,{scope,at:now});
      let file:string|undefined;
      try{file=sessionFile(endpoint.configHome,peer.sessionId);}
      catch(error){
        if(error instanceof BridgeError&&['session_ambiguous','session_invalid'].includes(error.code))return;
        if(['ENOENT','ENOTDIR','EACCES','EPERM','EIO','ESTALE','EBUSY','EMFILE','ENFILE'].includes((error as NodeJS.ErrnoException).code??''))return;
        throw error;
      }
      this.codexTranscriptDiscovery.set(peer.id,{scope,at:now,file});
      return file;
    };
    this.turnEnds=new TurnEndCoordinator(store,this.deliveryHealth,{
      source:this.codexTranscript,
      owned:(peer,endpoint)=>{
        if(peer.owner!=='nxbridge')return false;
        if(peer.host==='codex'){
          const runtime=runtimeFor(home,{endpoint:endpoint.address})?.value;
          if(runtime?.kind!=='owned'||runtime.state!=='ready'||runtime.dedicated!==true||runtime.peerId!==peer.id)return false;
          const proof=store.setting<StoredLaunchProof>('managedLaunchProof:'+peer.id);
          const sessionMatches=runtime.sessionId===peer.sessionId||proof?.sessionId===peer.sessionId&&proof.runtimeId===runtime.id&&!!proof.configHome&&!!runtime.configHome&&sameDirectory(proof.configHome,runtime.configHome);
          return sessionMatches&&!!runtime.configHome&&!!endpoint.configHome&&sameDirectory(runtime.configHome,endpoint.configHome)&&runtime.pid===endpoint.pid&&runtime.procStart===endpoint.procStart
            &&(endpoint.address.startsWith('unix://')||runtime.authenticatedLoopback===true&&/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint.address));
        }
        const child=claudeChild(home,peer.id),native=nativeOwnership(home,peer.id);
        return child?.phase==='active'&&child.sessionId===peer.sessionId&&child.native?.pid===endpoint.pid&&child.native.startedAt===endpoint.procStart
          ||native?.phase==='bound'&&!native.releasedToUser&&native.sessionId===peer.sessionId&&native.native?.pid===endpoint.pid&&native.native.startedAt===endpoint.procStart;
      },
      stats:(peer,turnId,completed)=>{const endpoint=store.endpoint(peer.id);return endpoint?this.turnEndEvidence.get(peer,endpoint,turnId,completed):undefined;},
      gate:(background,foreground,boundary)=>this.completionGate(background,foreground,boundary),
    },()=>this.config.completionWakeLimit);
    const turnOrigin:NonNullable<CodexAdapter['turnOrigin']>=async(peer,cause)=>{
      const room=store.cooperationFor(peer.id),endpoint=store.endpoint(peer.id);if(!room||!endpoint)return;
      const context=this.subagentCompletions.context(peer);
      const mark=await this.turnEnds.origin(peer,cause);
      if(room.kind==='pair'?!this.codexWakeAllowed(peer,endpoint,room.id):
        !context||context!==this.subagentCompletions.context(peer)||!this.subagentContextAllowed(peer,true))
        throw new DeliveryError('wake_unavailable','原生轮次准备期间成员资格或运行状态已改变。');
      return mark;
    };
    adapters.codex.turnOrigin=turnOrigin;this.daemons.turnOrigin=turnOrigin;
    store.onDeliveryObserved=message=>{
      if(store.pairFor(message.to)?.id!==message.pairId||!this.enabled(message.to))return;
      store.faults.sync('functional_delivery:'+message.to,()=>this.runtimeHealth.deliverySucceeded(store.peer(message.to)));
    };
    this.claudeInbound=new ClaudeInbound(store,this.deliveryHealth);
    this.idleNotices=new IdleNotices(store,this.deliveryHealth);
    this.observeStartupReservationNotice=startupReservationNoticeObserver(home);
    this.pairAnomalies=new PairAnomalies(store,this.deliveryHealth,VERSION,resources,home,peer=>this.codexDelivery.hold(peer),peer=>hookPairIssues([
      ...this.codexHooks?.configNoticeIssues(peer.id)??[],...this.codexHooks?.runtimeIssues([peer.id])??[],
    ],()=>this.deferOutdatedServiceNotice()),this.providerPauses);
    this.hookTrust=new CodexHookTrust((configHome,cwd)=>readCodexHookTrust(this.config,this.home,configHome,cwd));
    this.references=new References(store);
    this.communicationTips=new CommunicationTips(store,{
      config:()=>this.config,blocked:peer=>hostingGate(store,peer)||providerBlocked(this.runtimeHealth.peerHealth(peer)),
      idle:peer=>{const pair=store.pairFor(peer.id);if(!pair)return;const other=store.peer(partnerOf(pair,peer.id)),episode=store.setting<{noticeId?:string}>('idleNotice:'+other.id);if(!episode?.noticeId)return;const notice=this.deliveryHealth.get(pair.id,peer.id,episode.noticeId);if(!notice||notice.admitted||notice.state!=='pending')return;return{id:notice.id,messageIds:notice.affectedMessageIds??store.seenSinceLastSendFacts(pair.id,other.id,store.bindings.current(other.id)?.activatedAt??pair.createdAt).map(m=>m.id)};},
      consumeIdle:(peer,id)=>{const pair=store.pairFor(peer.id);if(pair)this.deliveryHealth.outcome(pair.id,peer.id,id,'submitted');},
    });
    store.onCooperationChange=ids=>{for(const id of ids)store.faults.sync('cooperation_clock:'+id,()=>{
      if(!store.cooperationFor(id))this.providerPauses.ledger.setMember(id,undefined);
      this.communicationTips.cooperation.changed(store.peer(id));
    });};
    store.onPeerReady=peer=>{if(peer.host==='codex')this.recordCodexReady(peer);};
    this.configurationReload=configurationReload;this.configuration=new InHostConfiguration(home,Date.now,()=>this.configurationReload.apply(()=>this.applyConfiguration()),(name,data)=>this.store.event(name,data));
    const contextEnded=(peerId:string)=>{this.configuration.cancel(peerId);store.onCooperationChange?.([peerId]);};
    store.onRotation=rotation=>contextEnded(rotation.peerId);
    store.onContextEnd=contextEnded;
    this.runtimeHealth=new BrokerHealthCoordinator({store,config,adapters,home,resources},{incidents:this.incidents,deliveryHealth:this.deliveryHealth,communicationTips:this.communicationTips,pairAnomalies:this.pairAnomalies,idleNotices:this.idleNotices,profiles:this.profiles,foregroundHealth:this.foregroundHealth,managedRecovery:this.managedRecovery,health:this.health,codexDirect:this.codexDirect,daemons:this.daemons,questions:this.questions,turnEnds:this.turnEnds},{hostingStatus:peer=>this.hostingStatus(peer),stopped:()=>this.producersPaused,startupPending:id=>this.startupBlocked(id),actor:(...args)=>this.actor(...args),enabled:(...args)=>this.enabled(...args),requireEnabled:(...args)=>this.requireEnabled(...args),ownedClaudeLaunchReady:(...args)=>this.memberLifecycle.ownedClaudeLaunchReady(...args),ownedClaudeLaunchFailure:(...args)=>this.memberLifecycle.ownedClaudeLaunchFailure(...args),signalCodexWake:(...args)=>this.signalCodexWake(...args),signalEmbeddedWake:(...args)=>this.signalEmbeddedWake(...args),imageWakePaused:(peer,endpoint)=>this.roomServices?.imageWakePaused(peer,endpoint)??Promise.resolve(false),refreshHookTrust:(...args)=>this.refreshHookTrust(...args),runtimeProbeFailed:id=>this.wakeMemberRecovery(id),
      claudeDeliveryAllowed:(peer,endpoint)=>this.claudeDeliveryAllowed(peer,endpoint),
      publicRecoveryIncident:(peer,incident)=>this.memberLifecycle.publicRecoveryIncident(peer,incident),
      providerPauses:this.providerPauses,agyHealth:peer=>this.agyProviderHealth(peer),
      roomPickup:peer=>{
        if(peer.host!=='codex')return;
        const room=store.cooperationFor(peer.id),scope=this.subagentCompletions.context(peer);
        if(room?.kind==='room'&&scope)return this.codexWake.roomPickupExhausted(peer.id,scope,room.membershipId);
      },
      agyDeliveryTurn:(peer,endpoint)=>this.roomServices?.agy.deliveryTurn(peer,endpoint),pumpStage:(...args)=>this.pumpStage(...args)});
    this.memberLifecycle=new BrokerLifecycleCoordinator({store,config,adapters,home},{profileCoordination:this.profileCoordination,deletedSessions:this.deletedSessions,takeovers:this.takeovers,takeoverPermissions:this.takeoverPermissions,managedRecovery:this.managedRecovery,transfers:this.transfers,runtimeHealth:this.runtimeHealth,deliveryHealth:this.deliveryHealth,daemons:this.daemons},{
      stopped:()=>this.stopped,
      producersPaused:()=>this.producersPaused,
      startupBlocked:id=>this.startupBlocked(id),
      startupRecoveryBlocked:id=>this.startupRecoveryBlocked(id),
      codexHookHold:id=>this.codexHooks?.deliveryHold(id),
      migrateCodexIdentity:(...args)=>this.migrateCodexIdentity(...args),
      restartCodexTransport:(peer,endpoint,options)=>this.restartCodex({peer_id:peer.id},{endpoint,options}),
      roomNoticeScope:peer=>this.roomNoticeScope(peer),
      creationDeliveryHeld:delivery=>{
        const message=store.rooms.message(delivery.messageId),sender=message&&store.cooperationFor(message.senderId);

        if(!message||sender?.id!==delivery.roomId||sender.membershipId!==message.senderMembershipId||isPassiveRoomCopy({message,delivery}))return;
        this.enqueueRoomNotice(message.senderId,'creation-delivery:'+message.id+':'+delivery.membershipId+':'+delivery.attempts,
          deliveryHeldNotice({id:message.id,label:store.peer(delivery.peerId).name}),'delivery_terminal');
      },
      foldRecycleReceipt:(peer,receipt)=>this.observeCodexContext(peer,receipt,'回收前后的原生持久历史',{kind:'history'}),
      queuedDelivery:(id,accepted)=>this.queuedDelivery(id,accepted),
      wakeDelivery:id=>this.wakeScheduledDelivery(id,true),
      observeRuntimeDuplicates:snapshot=>this.scheduleDuplicateRetirement(snapshot),
      modReloadEvidence:peer=>this.pairAnomalies.modStale(peer)?.evidence,
    });
    this.codexDelivery=new CodexDeliveryGate(store,{
      paused:()=>this.producersPaused,enabled:id=>this.enabled(id),
      providerPaused:peer=>this.providerPauses.waiting(peer),
      activationHold:id=>this.memberLifecycle.deliveryActivationHold(id),
      subscribed:(peer,endpoint)=>adapters.codex.hasSubscription(peer,endpoint),
      profileHeld:peer=>this.profiles.blocks(peer),childRunning:peer=>this.subagentCompletions.running(peer),
      profilePending:peer=>this.profiles.intent(peer)?.status==='pending',takingOver:id=>!!this.takeovers.get(id),
      subscriptionHold:id=>this.memberLifecycle.codexSubscriptionHold(id),
    });
    this.codexHooks=new CodexHooks(store,config,home,this.hookTrust,{
      autoRefresh:()=>this.codexHookAutoRefresh(),
      servingBuildId:()=>this.runtime?.buildId,
      paused:()=>this.producersPaused||this.startupActive,enabled:id=>this.enabled(id),afterPump:()=>this.pumping,
      inFlight:requestId=>this.restartRequests.has(requestId),
      endpoint:peer=>this.runtimeEndpoint(peer.id),evidence:(peer,record)=>this.pairAnomalies.evidence(peer,record),
      rulesSessionStartNeeded:(peer,endpoint)=>this.roomServices?.instructions.codexNeedsSessionStart(peer,endpoint)===true,
      nativeActive:(peer,endpoint)=>{
        const health=peer.sessionId&&this.health.get(endpoint.address,peer.sessionId);
        return !!health&&!['ready','failed','needsHuman'].includes(health.state)&&health.progressEvidence!==false;
      },
      progress:(peer,endpoint)=>{
        const evidence=this.pairAnomalies.evidence(peer),health=this.runtimeHealth.peerHealth(peer);
        return[this.codexHookConditions(peer),adapters.codex.hookRestartProgress?.(peer,endpoint),
          evidence.lastHookAt,evidence.hookError,health?.turnId,health?.state,health?.lastProgressAt,
          store.peers().filter(child=>child.kind==='subagent'&&store.activeEndpoints(child.id).some(value=>codexRuntimeEndpoint(value,endpoint))).map(child=>[child.id,child.state,child.activityAt])];
      },
      workProgress:(peer,endpoint)=>[this.codexHookConditions(peer),store.peers().filter(member=>member.id===peer.id||member.kind==='subagent'&&store.activeEndpoints(member.id).some(value=>codexRuntimeEndpoint(value,endpoint)))
        .sort((left,right)=>left.id.localeCompare(right.id)).map(member=>{const health=this.runtimeHealth.peerHealth(member);return[member.id,member.state,member.model,member.effort,member.serviceTier,member.permission,health?.turnId,health?.state,health?.tools.length];})],
      readiness:(peer,endpoint)=>adapters.codex.hookRestartReadiness(peer,endpoint),
      restart:(peer,endpoint,onRequest,membership)=>restartCodexClient({peer_id:peer.id,session_id:peer.sessionId!,pair_id:membership.id,
        ...(membership.membershipId?{expected_membership_id:membership.membershipId}:{}),expected_runtime:codexRuntimeRoute(endpoint),preserve_pause:true,hooks_refresh:true},home,onRequest),
      changed:peer=>{this.refreshHookTrust(peer);const pair=store.pairFor(peer.id);if(pair)this.runtimeHealth.refreshNoticeConditions(pair,'codex_hooks_changed');},
      track:work=>this.background('codex_hooks_restart',()=>work),
    });
    store.selections.setHostingView(peer=>this.hostingStatus(peer));
    adapters.codex.bindOwnedRoutes?.(id=>this.memberLifecycle.ownedCodexRoute(id),id=>{
      const peer=this.stopped?undefined:this.store.getPeer(id);
      return peer?.host==='codex'&&peer.owner==='nxbridge'?peer.sessionId??undefined:undefined;
    },id=>{
      const peer=this.producersPaused?undefined:this.store.getPeer(id);
      return peer?.owner==='nxbridge'?this.store.cooperationFor(id):undefined;
    });
    this.modReads=new ModReadServer(home,(...args)=>this.track(()=>this.modRead(...args)),(...args)=>this.track(()=>this.modWrite(...args)),()=>this.producersPaused);
    const on=(adapter:CodexAdapter|ClaudeAdapter,event:string,listener:(...args:any[])=>unknown,synchronous=false)=>{
      const settleReceipt=event==='receipt'||event==='contextObserved';
      const receive=(...args:any[])=>{

        const handoffFailure=event==='handoffFailed'&&this.handoff==='acquiring'&&!this.stopped;
        if(this.producersPaused&&!(this.handoff==='draining'&&settleReceipt)&&!handoffFailure){
          if(adapter!==adapters.codex||event!=='native')return;
          const {address,message}=args[0],session=message.params?.threadId??message.params?.thread?.id;
          const peer=typeof session==='string'?this.runtimePeer(session,address):undefined;
          if(!peer||!this.promotedObservers?.has(peer.id)&&!this.startupRoutes.incomplete(peer.id))return;

          this.health.observe(address,message);return;
        }
        if(synchronous){listener(...args);return;}
        const first=args[0],id=typeof first==='string'?first:first?.sessionId??first?.message?.params?.threadId??first?.address??'';
        void this.runtimeHealth.trackHealth(this.pumpStage('event:'+event+':'+id,()=>listener(...args)));
      };
      adapter.on(event,receive);this.detachObservers.push(()=>adapter.off?.(event,receive));
    };
    on(adapters.codex,'historyCompatibility',({sessionId,address,status,reason})=>{const peer=this.runtimePeer(sessionId,address);if(peer&&this.enabled(peer.id)){const key='codexHistoryCompatibility:'+peer.id,value={status,...(reason?{reason}:{})};if(JSON.stringify(this.store.setting(key))!==JSON.stringify(value))this.store.setSetting(key,value);}});
    on(adapters.codex,'native',({address,message,runtime,subscription})=>{
      if(message.method==='account/rateLimits/updated'||message.method==='account/updated'){

        const endpoints=message.method==='account/updated'?this.store.endpoints():
          this.providerPauses.codexAccountPeers(address).flatMap(id=>this.store.endpoints(id));
        const peers=endpoints.flatMap(endpoint=>{
          if(!endpoint.active||endpoint.mode!=='app-server'||endpoint.address!==address||
            runtime&&!codexRuntimeEndpoint(endpoint,{address,...runtime})||!this.enabled(endpoint.peerId))return[];
          const peer=this.store.getPeer(endpoint.peerId);
          return peer?.host==='codex'&&this.store.cooperationFor(peer.id)?[{peer,endpoint}]:[];
        });
        this.providerPauses.observeCodexAccount(address,message,peers,runtime);return;
      }
      if(message.method==='thread/deleted'){
        const peer=this.runtimePeer(message.params?.threadId,address),endpoint=peer?this.runtimeEndpoint(peer.id):undefined;
        if(peer&&endpoint&&endpoint.address===address)this.deletedSessions.deleted(peer,endpoint);
      }

      const lifecycle=['turn/started','turn/completed','hook/completed','item/started','item/completed','thread/tokenUsage/updated','error'].includes(message.method);
      const owner=lifecycle?this.runtimePeer(message.params?.threadId??message.params?.thread?.id,address):undefined;if(owner&&!this.enabled(owner.id))return;
      const matchingEndpoints=owner?this.store.endpoints(owner.id).filter(endpoint=>endpoint.active&&endpoint.address===address&&(!runtime||codexRuntimeEndpoint(endpoint,{address,...runtime}))):[];
      const observedEndpoint=matchingEndpoints.length===1?matchingEndpoints[0]:undefined;
      this.health.observe(address,message,subscription);if(message.method==='error'||message.method==='turn/completed')this.runtimeHealth.resetTurnCheck();
      if(owner&&observedEndpoint){
        if(message.method==='turn/completed')this.providerPauses.observeCodex(owner,observedEndpoint,message.params?.turn);
        if(message.method==='turn/completed'&&message.params?.turn?.status==='completed'){
          const turnId=message.params.turn.id;
          if(typeof turnId==='string'&&subscription&&subscription===this.adapters.codex.deliveryTurnSubscription?.(owner,observedEndpoint)){
            this.store.faults.sync('wake_completion:'+owner.id,()=>{
              const scope=this.codexWakeObservationScope(owner,observedEndpoint);
              if(scope)this.completeCodexWake(owner,scope,turnId);
            });
          }
          const hosted=hostingRecord(this.store,owner);
          if(hosted?.verified&&!hosted.verifying&&hosted.historyRecovery)writeHosting(this.store,owner,{historyRecovery:undefined});
        }
        this.turnEndEvidence.observe(owner,observedEndpoint,message);
        if(message.method==='turn/started'&&typeof message.params?.turn?.id==='string'){
          this.turnEnds.begin(owner,message.params.turn.id);
          this.continuedCodexImages(owner,observedEndpoint,message.params.turn.id);
        }
        if(message.method==='turn/completed'&&message.params?.turn?.status!=='completed')this.turnEnds.native(owner,{turnId:message.params.turn.id,state:'failed'});
        if(message.method==='turn/completed'&&message.params?.turn?.status==='failed')
          this.observeCodexImageFailure(owner,observedEndpoint,message.params.turn.id);
        if(message.method==='turn/completed'&&message.params?.turn?.status==='completed'&&typeof message.params.turn.id==='string')
          this.memberLifecycle.codexRecycle.observeDeliveredTurn(owner,message.params.turn.id,'completed');
      }
      if(owner&&message.method==='thread/tokenUsage/updated'){
        const tokens=message.params?.tokenUsage?.last?.inputTokens;
        if(Number.isSafeInteger(tokens)&&tokens>=0)this.communicationTips.cooperation.usage(owner,{tokens,at:Date.now()});
      }
      if(owner&&message.method==='item/completed'&&message.params?.item?.type==='contextCompaction')this.communicationTips.cooperation.compacted(owner,String(message.params.item.id));
      if(owner&&this.store.pairFor(owner.id)){
        const endpoint=this.store.endpoint(owner.id),budget=this.providerRetries.get(address)??this.store.setting<Record<string,unknown>>('providerRetries:'+address),scope=endpoint?.configHome&&budget?JSON.stringify([endpoint.configHome,address,budget.provider,budget.scope]):undefined;
        if(scope){const notice=this.providerRecovery.observe(owner,scope,message),pair=this.store.pairFor(owner.id);if(notice&&pair){const recipient=this.store.peer(partnerOf(pair,owner.id));this.deliveryHealth.enqueue(pair.id,recipient.id,{...notice,scope:this.runtimeHealth.noticeScope(pair,recipient)});}}
      }
      if(owner?.state==='needsHuman'&&['item/completed','turn/completed'].includes(message.method)){
        const health=this.health.get(address,owner.sessionId!);
        if(health&&health.turnId===(message.params?.turnId??message.params?.turn?.id)&&health.state!=='needsHuman')this.store.updatePeer(owner.id,{state:['ready','failed'].includes(health.state)?'ready':'busy'});
      }
      if(message.method==='turn/completed'){
        const peer=owner;if(peer)queueMicrotask(()=>this.background('reconcile:'+peer.id,()=>this.reconcile(peer.id)));
        if(peer)this.roomServices?.runtime.reconcileCodexHooks(peer);
        if(peer&&observedEndpoint&&this.roomServices?.instructions.hasCodexPull(peer))
          this.background('codex_rule_pull:'+peer.id,()=>this.reconcileCodexRulePull(peer));
        if(peer&&message.params?.turn?.status==='completed'){
          const turnId=message.params.turn.id;

          this.store.faults.sync('turn_end_completion:'+peer.id,()=>this.turnEnds.complete(peer,
            {turnId,completedAt:Date.now(),stats:observedEndpoint?this.turnEndEvidence.get(peer,observedEndpoint,turnId):undefined}));
          this.roomServices?.replyDuties.ended(peer);
          this.background('subagent_settle:'+peer.id,()=>this.subagentCompletions.settle(peer,
            this.subagentCompletions.status(peer)?this.codexTranscript(peer,true):undefined,turnId));
        }
        if(peer)this.background('turn_end:'+peer.id,async()=>{await this.turnEnds.scan(this.store.peer(peer.id));const pair=this.store.pairFor(peer.id);if(pair)this.turnEnds.refresh(pair);});

        if(peer&&message.params?.turn?.status==='failed'&&typeof message.params.turn.id==='string')this.pairAnomalies.integration(peer,{turnFailed:true,turnId:message.params.turn.id});
      }
      const ordinaryInput=(message.method==='item/started'||message.method==='item/completed')&&message.params?.item?.type==='userMessage';
      const peer=(message.method==='turn/started'||message.method==='hook/completed'||ordinaryInput)?owner:undefined;

      if(peer&&ordinaryInput&&!message.params.item.content?.some((entry:any)=>isEmbeddedWake(entry.text)))this.store.updatePeer(peer.id,{activityAt:Date.now()});
      if(peer&&message.method==='turn/started')this.pairAnomalies.integration(peer,{turn:true,turnId:message.params?.turn?.id??message.params?.turnId});
      const run=message.params?.run;
      if(peer&&observedEndpoint&&message.method==='hook/completed'&&run?.source==='plugin'&&String(run.sourcePath??'').includes('nxbridge')){
        const hookRuntime=codexRuntimeRoute(observedEndpoint);
        const guarded=run.status==='completed'?hookGuardTimeout(run.entries):undefined;
        const nativeHook=typeof run.eventName==='string'&&run.eventName.length<=64&&typeof run.durationMs==='number'&&Number.isFinite(run.durationMs)&&run.durationMs>=0?{event:run.eventName,durationMs:run.durationMs}:undefined;
        if(run.status==='failed'||guarded){

          this.store.event('hook.native.failed',{peerId:peer.id,sessionId:peer.sessionId,turnId:message.params?.turnId,event:run.eventName,startedAt:run.startedAt,completedAt:run.completedAt,durationMs:run.durationMs});
          this.pairAnomalies.integration(peer,{nativeHook,hookRuntime,hookError:guarded||(run.entries??[]).filter((entry:any)=>entry.kind==='error').map((entry:any)=>entry.text).join('; ')||'no detail'});
          this.refreshHookTrust(peer);
        }
        else if(run.status==='completed'){
          const failure=this.store.setting<{error:string}>('hookCallFailure:'+peer.id);
          this.pairAnomalies.integration(peer,{nativeHook,hookRuntime,...(failure?{hookError:failure.error}:{hook:true as const}),turnId:message.params?.turnId});
          const pair=this.store.pairFor(peer.id);if(pair)this.runtimeHealth.refreshNoticeConditions(pair,'codex_hook_completed');
        }
      }
    });
    on(adapters.codex,'providerRetries',({address,budget})=>{this.providerRetries.set(address,budget);this.store.setSetting('providerRetries:'+address,budget);});
    on(adapters.codex,'register',async(r:RegisterInput,memberId?:string)=>{
      if(memberId&&!this.enabled(memberId)||this.disabledRegistration(r))return;
      if(memberId){const peer=this.store.peer(memberId);if(peer.host!=='codex'||peer.sessionId!==r.sessionId||this.store.bindings.current(peer.id))return;this.store.adopt(peer.id,r);const ep=this.runtimeEndpoint(peer.id);if(ep)this.deletedSessions.observe(this.store.peer(peer.id),ep);this.background('codex_observe:'+peer.id,()=>this.observeActiveCodex(this.store.peer(peer.id)));this.wakeScheduledDelivery(peer.id);return;}
      const runtime=runtimeFor(this.home,{endpoint:r.endpoint.address})?.value;
      if(runtime?.peerId){
        const peer=this.store.peer(runtime.peerId);if(!peer.sessionId)return;
        if(r.kind==='subagent'||managedDescendant(this.store,peer,r)){r.kind='subagent';this.store.register(r);clearManagedChildConflict(this.store,peer,runtime.id,r);return;}
        if(peer.sessionId===r.sessionId){if(!this.store.setting('managedSessionConflict:'+peer.id)){this.store.adopt(peer.id,r);const ep=this.runtimeEndpoint(peer.id);if(ep)this.deletedSessions.observe(this.store.peer(peer.id),ep);this.wakeScheduledDelivery(peer.id);}return;}
        addManagedConflict(this.store,peer.id,runtime.id,r.sessionId);return;
      }
      const matches=this.store.peers().filter(p=>p.host==='codex'&&p.sessionId===r.sessionId&&this.store.endpoints(p.id).some(e=>e.mode==='app-server'&&e.address===r.endpoint.address)&&!this.store.bindings.current(p.id));
      if(matches.length>1)return;
      const peer=await this.windowRecovery.register(r),ep=this.runtimeEndpoint(peer.id);if(ep)this.deletedSessions.observe(peer,ep);this.background('codex_observe:'+peer.id,()=>this.observeActiveCodex(peer));this.wakeScheduledDelivery(peer.id);
    });

    on(adapters.codex,'sessionPolicy',event=>{
      const context=this.codexVerificationTarget(event);
      if(!context||!this.codexVerificationGeneration(event,context.hosting)){
        if(event.membership)throw new RuntimeRecoveryHold('session_changed','权限核验回执已超出本次成员或运行时代次，保留原核验记录。');
        return;
      }
      writeHosting(this.store,context.peer,{policy:event.policy,verifying:false,verified:true,verificationError:undefined,
        ...(event.recoveredHistory?{historyRecovery:event.recoveredHistory}:{})});
    },true);
    on(adapters.codex,'sessionVerifying',event=>{
      const context=this.codexVerificationTarget(event);
      if(context)writeHosting(this.store,context.peer,{verifying:true,verified:false,verificationRuntimeId:event.runtimeId,
        verificationEndpoint:event.endpoint,verificationTakeoverId:undefined,verificationError:undefined});
    },true);
    on(adapters.codex,'sessionVerified',(event:CodexVerificationSubject)=>{
      this.store.faults.sync('codex_hooks_verified:'+event.memberId,()=>{
        const context=this.codexVerificationTarget(event),endpoint=context&&this.store.endpoint(context.peer.id);
        if(!context||!endpoint||endpoint.runtimeId!==event.runtimeId||event.endpoint&&endpoint.address!==event.endpoint
          ||!this.codexVerificationGeneration(event,context.hosting)||!adapters.codex.hasSubscription(context.peer,endpoint))return;
        const {peer}=context;
        this.store.transaction(()=>{
          writeHosting(this.store,peer,{verified:true,verifying:false,verificationError:undefined});
          if(peer.state==='paused'&&peer.pauseReason==='restart_incomplete')this.store.updatePeer(peer.id,{state:'ready',pauseReason:undefined});
          this.codexHooks.verified(this.store.peer(peer.id),event.runtimeId!);
        });

        const runtime=runtimeFor(this.home,{id:event.runtimeId,peerId:peer.id,endpoint:endpoint.address})?.value;
        if(runtime&&runtime.sessionVerification?.sessionId===event.sessionId){completeRestartProfile(this.home,runtime);delete runtime.sessionVerification;saveManagedRuntime(this.home,runtime);}
      });
    },true);
    on(adapters.codex,'sessionVerificationFailed',event=>{
      const context=this.codexVerificationTarget(event);
      if(!context)return;
      const {peer,hosting}=context,lease=event.takeover?this.takeovers.get(peer.id):undefined,error=event.error;
      if(!event.takeover&&(!hosting||!this.codexVerificationGeneration(event,hosting)))return;
      const step=event.takeover?TAKEOVER_VERIFY_STEPS[error.code as keyof typeof TAKEOVER_VERIFY_STEPS]:undefined;
      writeHosting(this.store,peer,{verifying:true,verified:false,
        ...(event.takeover?{verificationRuntimeId:event.runtimeId,verificationEndpoint:event.endpoint}:{}),
        verificationTakeoverId:lease?.id,verificationError:{...error,message:step?[error.message,step].join(' '):error.message}});
    });
    on(adapters.codex,'state',(id:string,state:PeerState,address?:string)=>{
      if(state==='offline'&&address){const runtime=runtimeFor(this.home,{endpoint:address})?.value;if(runtime?.peerId)clearManagedConflict(this.store,runtime.peerId,runtime.id,id);}
      const p=this.runtimePeer(id,address),newActivity=p&&!['busy','needsHuman'].includes(p.state);
      if(p&&this.enabled(p.id)&&(p.state!=='paused'||p.kind==='subagent')){
        if(state==='ready'&&address!==undefined&&!this.store.endpoints(p.id).some(endpoint=>endpoint.active&&endpoint.address===address))return;
        const current=this.store.updatePeer(p.id,{state});
        if(state==='ready'&&p.state==='ready')this.recordCodexReady(current,address);
      }
      if(p?.kind==='subagent'&&state==='offline')for(const endpoint of this.store.endpoints(p.id))if(endpoint.mode==='app-server'&&endpoint.address===address)this.store.deactivate(p.id,endpoint.epoch);
      if(p&&['busy','needsHuman'].includes(state))return this.observeActiveCodex(this.store.peer(p.id),newActivity);
    });
    on(adapters.codex,'permission',(id:string,permission:Peer['permission'],address?:string)=>{const p=this.runtimePeer(id,address);if(p&&this.enabled(p.id))this.store.updatePeer(p.id,{permission});});
    on(adapters.codex,'profile',(id:string,input:RegisterInput,address?:string)=>{
      const p=this.runtimePeer(id,address);if(!p||!this.enabled(p.id))return;
      const endpoint=this.store.endpoint(p.id);
      if(!endpoint||address&&endpoint.address!==address)return;
      const profile=runtimeProfile(p,input);
      this.profiles.observed(this.store.updatePeer(p.id,{model:profile.model,effort:profile.effort,serviceTier:profile.serviceTier}),input);
      this.store.observeRuntimeModel(p,input.model);
    });
    on(adapters.codex,'interrupted',(id:string,address?:string,turnId?:string)=>{const p=this.runtimePeer(id,address);if(p&&this.enabled(p.id)&&!this.recoveredCodexInterrupt(p,turnId,address)){this.questions.cancelPeer(p.id);this.store.updatePeer(p.id,{state:'paused',pauseReason:'interrupted'});}});
    on(adapters.codex,'turnStarted',(id:string,address?:string)=>{const p=this.runtimePeer(id,address);if(p&&this.enabled(p.id)&&(p.state!=='paused'||p.kind==='subagent'))this.store.updatePeer(p.id,{state:'busy'});});
    on(adapters.codex,'runtimeStopped',(runtime:Endpoint)=>this.retireCodexRuntime(runtime));
    on(adapters.codex,'threadUnconfirmed',(id:string,address:string)=>{
      const peer=this.runtimePeer(id,address),endpoint=peer?this.store.endpoint(peer.id):undefined;
      if(peer&&endpoint?.address===address)this.runtimeHealth.recordRuntimeProbeFailure(peer,endpoint);
    });
    on(adapters.codex,'disconnected',(address:string)=>{this.health.forget(address);this.turnEndEvidence.disconnected(address,this.store.peers(),peer=>this.store.endpoint(peer.id));this.disconnected(address);});
    on(adapters.codex,'turnOriginObserved',(peerId:string,turnId:string,cause:string)=>{
      const peer=this.store.getPeer(peerId),endpoint=peer?this.store.endpoint(peer.id):undefined;
      if(peer&&endpoint&&cause==='partner')this.turnEndEvidence.partner(peer,endpoint,turnId);
    });
    on(adapters.codex,'diagnostic',(message:string)=>this.store.event('diagnostic',{message}));
    on(adapters.codex,'managedLaunchReady',({peerId,sessionId,runtimeId}:{peerId:string;sessionId:string;runtimeId:string})=>{
      const peer=store.getPeer(peerId);
      if(peer?.sessionId!==sessionId||peer.owner!=='nxbridge'||!this.enabled(peer.id))return;
      store.faults.sync('codex_launch_proof:'+peer.id,()=>{
        const runtime=runtimeFor(this.home,{peerId})?.value;
        if(runtime?.kind==='owned'&&runtime.id===runtimeId)commitCodexLaunchProof(store,peer,runtime);
      });
    },true);
    on(adapters.codex,'handoffFailed',({memberId,stage,code}:CodexHandoffFailure)=>{
      this.store.faults.failed('handoff_'+stage+':'+memberId,new BridgeError(code,'原生订阅交接未完成，原任务已保留（'+code+'）。'));
    },true);
    on(adapters.codex,'contextObserved',(receipt:CodexContextReceipt&{sessionId:string;address:string;runtime?:Pick<Endpoint,'runtimeId'|'pid'|'procStart'>})=>{
      if(this.stopped)return;
      const peer=this.runtimePeer(receipt.sessionId,receipt.address);
      const endpoint=peer&&currentMemberEndpoint(this.store,peer);
      if(peer&&endpoint&&codexRuntimeEndpoint(endpoint,{address:receipt.address,pid:null,procStart:null,...receipt.runtime}))
        this.observeCodexContext(peer,receipt,'item/completed',{kind:'native',endpoint});
    });
    on(adapters.claude,'receipt',(receipt:any)=>{
      try{const m=this.store.message(receipt.orig_msg_id);const target=this.store.peer(m.to);const ep=this.store.endpoint(target.id);
        if(!this.enabled(target.id)||target.host!=='claude'||!ep||receipt.from!==peerAddress(ep.address))return;
        if(['held','refused','expired'].includes(receipt.status))this.store.transition(m.id,receipt.status,receipt.reason??'Claude peer 回执');
        else if(receipt.status==='delivered')this.store.transition(m.id,'runtimeQueued','Claude peer 回执：已释放入队');
        if(receipt.status==='delivered')this.claudeInbound.resolved(m);
        if(receipt.status==='refused'||receipt.status==='expired')this.claudeInbound.rejected(m,receipt.status,receipt.reason);
        this.store.faults.recovered('claude_receipt');
      }catch(error){if(!(error instanceof BridgeError&&error.code==='message_missing'))this.store.faults.failed('claude_receipt',error);}
    });
  }
  private retireCodexRuntime(runtime:Pick<Endpoint,'address'|'pid'|'procStart'|'runtimeId'>):void{
    for(const endpoint of this.store.endpoints())if(codexRuntimeEndpoint(endpoint,runtime)){
      this.store.deactivate(endpoint.peerId,endpoint.epoch);
      const peer=this.store.peer(endpoint.peerId);if(peer.kind==='subagent'&&!this.store.endpoint(peer.id))this.store.updatePeer(peer.id,{state:'offline'});
    }
  }
  private runtimePeer(sessionId:string,address?:string):Peer|undefined{
    const matches=this.store.peers().filter(p=>p.host==='codex'&&p.sessionId===sessionId&&!this.store.bindings.current(p.id)&&(!address||this.store.endpoints(p.id).some(e=>e.address===address)));
    return matches.length===1?matches[0]:undefined;
  }
  private observeActiveCodex(peer:Peer,refresh=false):Promise<void>{
    const endpoint=this.store.endpoint(peer.id);
    if(this.stopped||!codexUserWindow(peer)||!this.enabled(peer.id)||hostingGate(this.store,peer)||!['busy','needsHuman'].includes(peer.state)||!peer.sessionId||endpoint?.mode!=='app-server'||endpoint.daemon)return Promise.resolve();
    const key=endpoint.address+'|'+peer.sessionId,pending=this.codexObservationChecks.get(key);
    if(pending){if(refresh)this.codexObservationRefresh.add(key);return pending;}
    const current=()=>!this.stopped&&this.enabled(peer.id)&&codexUserWindow(this.store.peer(peer.id))&&this.store.peer(peer.id).sessionId===peer.sessionId&&this.store.endpoint(peer.id)?.epoch===endpoint.epoch;
    let observed=peer;
    const work=(async()=>{

      do{
        this.codexObservationRefresh.delete(key);

        await this.adapters.codex.observeActive(observed,endpoint);if(!current())return;
        const revision=this.health.revision(endpoint.address,peer.sessionId!),snapshot=await this.adapters.codex.injectionState(peer,endpoint);if(!current())return;
        this.health.read(endpoint.address,snapshot.thread,revision);
        const turn=snapshot.thread.turns?.at(-1);
        if(turn?.id){
          this.continuedCodexImages(peer,endpoint,turn.id);
          if(turn.status==='failed')this.observeCodexImageFailure(peer,endpoint,turn.id);
        }
        const receipts=[...snapshot.history.receipts,...(snapshot.thread.turns??[]).flatMap(turn=>(turn.items??[]).flatMap((item:any)=>codexContextReceipts(item,turn.id)))];
        for(const receipt of receipts)this.observeCodexContext(peer,receipt,'恢复运行中观察',{kind:'history'});
        observed=this.store.peer(peer.id);
      }while(this.codexObservationRefresh.has(key)&&['busy','needsHuman','ready'].includes(observed.state)&&!hostingGate(this.store,observed));
    })().finally(()=>{if(this.codexObservationChecks.get(key)===work){this.codexObservationChecks.delete(key);this.codexObservationRefresh.delete(key);}});
    this.codexObservationChecks.set(key,work);return work;
  }
  private async releaseIdleCodexSubscriptions(address?:string,legacySessionId?:string,wait=true):Promise<void>{
    const adapter=this.adapters.codex;
    const pending:Promise<unknown>[]=[];

    const targets=new Map<string,{peer:Peer;endpoint:Endpoint}>();
    for(const peer of this.store.peers())if(codexUserWindow(peer)&&peer.sessionId)for(const endpoint of this.store.endpoints(peer.id))if(endpoint.active||adapter.hasSubscription(peer,endpoint))targets.set(endpoint.address+'|'+peer.sessionId,{peer,endpoint});
    for(const target of adapter.userSubscriptions())targets.set(target.endpoint.address+'|'+target.peer.sessionId,target);
    for(const {peer,endpoint} of targets.values()){
      if(!codexUserWindow(peer)||!codexUserWindow(this.store.peer(peer.id))||endpoint.mode!=='app-server'||endpoint.daemon||address&&endpoint.address!==address)continue;
      const key=endpoint.address+'|'+peer.sessionId,fenceKey=codexForegroundEndKey(endpoint.address,peer.sessionId!),runtime=address?runtimeFor(this.home,{endpoint:endpoint.address})?.value:undefined;

      if(address&&(!legacySessionId||legacySessionId===peer.sessionId)&&(legacySessionId||adapter.hasSubscription(peer,endpoint)||this.store.pendingCount(peer.id))&&(legacySessionId||runtime?.threadUnloadDelaySecs===0))this.store.setSetting(fenceKey,{runtimeId:runtime?.id,pid:runtime?.pid,procStart:runtime?.procStart,epoch:endpoint.epoch,exact:!!legacySessionId} satisfies CodexForegroundEnd);
      const checking=this.codexSubscriptionChecks.get(key);
      if(checking){pending.push(checking);continue;}
      const observedSession=this.store.peer(peer.id).sessionId;
      const canRelease=()=>{
        const current=this.store.peer(peer.id),pair=this.store.pairFor(peer.id);
        if(this.stopped||!codexUserWindow(current)||current.sessionId!==observedSession||this.takeovers.get(peer.id)||this.memberLifecycle.isPreparing(peer.id)||this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isRetiring(peer.id))return false;
        if(current.sessionId!==peer.sessionId)return true;
        if(codexForegroundEnd(this.store,peer,endpoint))return true;
        if(current.state==='needsHuman'||this.codexDirect.pending(peer.id))return false;
        if(pair){const counts=this.store.deliveryCounts(pair.id,partnerOf(pair,peer.id));if(counts.accepted+counts.sending+counts.runtimeQueued||this.store.questions(true).some(q=>q.pairId===pair.id)||this.deliveryHealth.peek(pair.id,peer.id).some(n=>n.wake))return false;}
        return true;
      };
      if(!canRelease())continue;
      const work=this.store.faults.run('codex_subscription:'+key,async()=>{
        const result=await adapter.releaseIdle(peer,endpoint,canRelease,!!codexForegroundEnd(this.store,peer,endpoint));

        const ended=codexForegroundEnd(this.store,peer,endpoint),currentRuntime=ended?runtimeFor(this.home,{endpoint:endpoint.address})?.value:undefined;

        const sameRuntime=currentRuntime?.id===ended?.runtimeId&&currentRuntime?.pid===ended?.pid&&currentRuntime?.procStart===ended?.procStart;
        const legacyClosed=sameRuntime&&currentRuntime?.kind==='owned'&&currentRuntime.threadUnloadDelaySecs!==0&&ended?.exact&&(result==='released'||result==='idle');
        if((result==='unloaded'||legacyClosed)&&canRelease()&&this.store.peer(peer.id).sessionId===peer.sessionId&&this.store.endpoint(peer.id)?.epoch===endpoint.epoch){closeHostedWindow(this.store,this.store.peer(peer.id),endpoint.epoch);if(ended)this.store.setSetting(fenceKey,null);}
        else if(ended&&canRelease()){
          if(currentRuntime&&!sameRuntime){this.store.setSetting(fenceKey,null);return;}

          if(sameRuntime&&currentRuntime?.threadUnloadDelaySecs===0&&ended.released&&result==='idle')this.store.setSetting(fenceKey,null);
          else if(result==='released'||result==='idle')this.store.setSetting(fenceKey,{...ended,released:true});
        }
      }).finally(()=>{if(this.codexSubscriptionChecks.get(key)===work)this.codexSubscriptionChecks.delete(key);});
      this.codexSubscriptionChecks.set(key,work);pending.push(work);
    }
    if(wait)await Promise.all(pending);
  }
  private async endCodexForeground(window:CodexForegroundWindow):Promise<void>{
    await this.releaseIdleCodexSubscriptions(window.endpoint,window.sessionId,false);
    for(const peer of this.store.peers())if(codexUserWindow(peer)&&(!window.sessionId||peer.sessionId===window.sessionId))for(const endpoint of this.store.endpoints(peer.id))if(endpoint.active&&endpoint.address===window.endpoint){const native=endpoint.native??endpoint;if(native.pid&&native.procStart&&(await probeProcesses([{pid:native.pid,procStart:native.procStart}]))[0]==='dead')closeHostedWindow(this.store,this.store.peer(peer.id),endpoint.epoch);}
  }
  private refreshHookTrust(peer:Peer):void{
    if(this.producersPaused||this.hookChecks.has(peer.id))return;
    const evidence=this.pairAnomalies.evidence(peer),endpoint=evidence.hookRuntime?this.store.endpoints(peer.id).find(endpoint=>endpoint.active&&codexRuntimeEndpoint(endpoint,evidence.hookRuntime!,'route')):undefined,configHome=endpoint?.configHome??this.config.codexHome;
    if(!endpoint&&evidence.hookTrustIssue)this.pairAnomalies.integration(peer,{hookTrustIssue:null});
    if(!evidence.hookError||!hookApprovalRequired(evidence.hookError)||!configHome||!endpoint)return;
    const identity=codexRuntimeRoute(endpoint);
    const work=(async()=>{
      const trust=await this.hookTrust.check(configHome,peer.cwd);
      if(this.stopped)return;
      const current=this.store.peer(peer.id),fresh=this.pairAnomalies.evidence(current),active=this.store.endpoints(peer.id).find(endpoint=>endpoint.active&&codexRuntimeEndpoint(endpoint,identity,'route'));
      if(!active||fresh.scope!==evidence.scope||fresh.hookError!==evidence.hookError||fresh.lastHookAt!==evidence.lastHookAt
        ||!fresh.hookRuntime||!codexRuntimeEndpoint(active,fresh.hookRuntime,'route')||(active.configHome??this.config.codexHome)!==configHome)return;
      const issue=trust==='required'?'hooks_trust_required':trust==='trusted'?'hooks_restart_required':undefined;
      if(fresh.hookTrustIssue===issue)return;
      this.pairAnomalies.integration(current,{hookTrustIssue:issue??null});
      this.codexHooks.schedule();
      const pair=this.store.pairFor(peer.id);if(pair)this.runtimeHealth.refreshNoticeConditions(pair,'hook_trust_refreshed');
    })();
    this.hookChecks.set(peer.id,work);
    this.background('hook_trust:'+peer.id,()=>work.finally(()=>{if(this.hookChecks.get(peer.id)===work)this.hookChecks.delete(peer.id);}));
  }
  private syncLaunchPreferences():void{
    const preferred:Partial<Record<Host,string>>={},pairs=this.store.pairs();

    if(pairs.length===1)for(const host of ['codex','claude'] as const){const peer=this.store.getPeer(pairs[0]![host]);if(peer?.owner==='user'&&peer.sessionId)preferred[host]=peer.sessionId;}
    const key=JSON.stringify(preferred);if(key===this.launchPreferenceKey)return;
    setPreferredProfiles(this.home,preferred);
    this.launchPreferenceKey=key;
  }
  async start(custody?:CustodyAcquisition,trace?:import('./startup-diagnostics.js').BrokerStartupDiagnostics,onServing?:()=>void):Promise<void>{
    this.startupActive=true;
    if(custody)this.handoff='acquiring';

    trace?.mark('reconcile','begin');
    this.communicationTips.cooperation.restarted();
    await this.pumpStage('startup_legacy',()=>{captureLegacyTakeovers(this.store,this.home);});
    await this.pumpStage('startup_controls',()=>{writeMemberControls(this.home,this.store);});
    await this.pumpStage('startup_managed_runtimes',()=>reconcileManagedRuntimeConflicts(this.home));
    await this.memberLifecycle.reconcileMembersAtStartup(id=>this.runtimeEndpoint(id));
    await this.pumpStage('startup_receipts',()=>this.store.recoverEmbeddedReceipts());
    await this.pumpStage('startup_questions',()=>this.questions.sweep());
    await this.pairAnomalies.reconcileAtStartup();
    await this.pumpStage('startup_migration',async()=>{for(const note of await migrateLegacyOwnership(this.home,this.store))this.store.event('process.migration.failed',{message:note});});
    const continuedQuestions=new Set<string>();
    this.startupContinuingQuestions=continuedQuestions;
    try{await this.windowRecovery.reconcileBindingsAtStartup();}
    finally{this.startupContinuingQuestions=undefined;}
    await this.memberLifecycle.reconcileRetirementsAtStartup();
    const interrupted=this.store.interruptedDeliverySnapshot();
    this.store.recover();
    this.questions.recoverAfterStart(continuedQuestions);
    await this.deliveryHealth.reconcileAtStartup(this.store,interrupted);
    trace?.mark('reconcile','end');

    this.turnEnds.recoverAtStartup(()=>!this.producersPaused);
    this.startupServing=true;onServing?.();trace?.mark('serving','end',undefined,this.runtime?.generation);
    const acquire=()=>this.adapters.codex.acquireHandoff(custody!,trace?.measure);
    const acquisition=custody?await(trace?trace.measure('acquire_routes',acquire):acquire()):undefined;
    if(acquisition)custody?.complete?.(acquisition);
    const promoted=new Set(acquisition?.promoted);
    this.startupRoutes.begin(promoted);
    if(promoted.size)this.promotedObservers=promoted;
    this.handoff=undefined;
    if(process.platform==='win32'){
      this.hookIdentity??=new WindowsIdentitySession(this.home);
      this.background('hook_identity_prepare',()=>this.hookIdentity!.prepare());
    }
    this.background('startup_routes',()=>this.restoreOwnedCodexRoutes());
    this.maintain();
    const catchUp=()=>this.catchUpOwnedRoutes(promoted,trace?.measure);
    const catchingUp=trace?trace.measure('catch_up_routes',catchUp):catchUp();
    this.scheduling=true;this.armSchedulers(promoted);
    await waitForStartupCatchup(catchingUp);
    this.promotedObservers=undefined;

    const endpoints=[...new Set(this.store.endpoints().filter(e=>e.mode==='app-server'&&this.enabled(e.peerId)&&!this.memberLifecycle.ownedCodexRoute(e.peerId)).map(e=>e.address))];
    trace?.mark('connect_other_endpoints','begin');
    await Promise.allSettled(endpoints.map(e=>this.adapters.codex.connect(e).catch(error=>{
      if(isCodexIdentityError(error)){for(const endpoint of this.store.endpoints().filter(value=>value.address===e))this.store.setSetting('codexIdentity:'+endpoint.peerId,redactDiagnosticView({code:error.code,message:'投递已暂停：'+error.message,endpoint:e}));}
      else this.disconnected(e);throw error;
    })));
    trace?.mark('connect_other_endpoints','end');
    this.background('startup_children',()=>this.refreshCodexSubagents());
    if(promoted.size)this.lastReconcile=Date.now();
    this.startupActive=false;
  }
  private armSchedulers(caughtUp?:ReadonlySet<string>):void{
    let patrolAt=0;
    const tick=()=>{
      if(this.producersPaused)return;
      let accepted:string[]=[];
      this.store.faults.sync('timer_pending',()=>{accepted=this.store.pendingRecipients();});
      const targets=this.deliveryCandidates(accepted);
      let deliverable=false;
      for(const id of targets)if(this.deliveryMayAdvance(id))deliverable=true;
      const now=performance.now();
      if(now>=patrolAt||deliverable){
        patrolAt=now+5000;
        this.background('member_recovery_tick',()=>Promise.all(this.schedulePairedRecoveries(targets).values()));
        this.background('managed_exits',()=>this.memberLifecycle.observeManagedExits());
        this.background('timer_pump',()=>this.pump());
      }else{

        for(const id of targets)this.wakeQueuedRecovery(id);
      }
      observeBrokerReachable(this.home);
      if(!this.producersPaused)this.timer=setTimeout(tick,Math.min(targets.size?1000:5000,Math.max(1,Math.ceil(patrolAt-performance.now()))));
    };
    tick();
    this.background('reconcile',()=>this.reconcile(undefined,caughtUp));
  }
  private queuedDelivery(id:string,accepted?:boolean):boolean{
    const target=this.store.getPeer(id);
    if(accepted===true)return !target||!this.providerPauses.waiting(target);
    let queued=false;
    this.store.faults.sync('delivery_queued:'+id,()=>{
      const pending=accepted===undefined&&this.store.pendingCount(id)>0||
        target?.host==='codex'&&!!target.sessionId&&(this.codexDirect.pending(id)||this.subagentCompletions.pending(target))&&this.store.pairFor(id)?.paused===false;
      queued=pending&&(!target||!this.providerPauses.waiting(target));
    });
    return queued;
  }
  private deliveryCandidates(accepted:Iterable<string>):Set<string>{
    const targets=new Set(accepted);
    this.store.faults.sync('delivery_candidates',()=>{
      for(const pair of this.store.pairs())if(!pair.paused&&!targets.has(pair.codex)&&this.queuedDelivery(pair.codex,false))targets.add(pair.codex);
    });
    return targets;
  }
  private wakeScope(peer:Peer,endpoint:Endpoint,pair:Pair):string{
    return codexWakeScope(peer,endpoint,pair);
  }
  private subagentWakeAnchor(peer:Peer,endpoint:Endpoint,pair:Pair):string|undefined{
    return this.codexDirect.continuationUncertain(peer,endpoint,pair.id)?undefined:this.subagentCompletions.batch(peer);
  }

  private claudeDeliveryAllowed(peer:Peer,endpoint:Endpoint):boolean{
    const current=this.store.getPeer(peer.id),active=current&&this.store.endpoint(peer.id);
    return !!current&&!this.producersPaused&&this.enabled(current.id)&&!this.providerPauses.waiting(current)&&current.owner===peer.owner&&current.sessionId===peer.sessionId
      &&!this.profiles.blocks(current)&&this.memberLifecycle.ownedClaudeLaunchReady(current)&&!this.memberLifecycle.blocksDeliveryActivation(current.id)&&!this.store.bindings.current(current.id)?.transitioning
      &&!!active&&active.epoch===endpoint.epoch&&active.address===endpoint.address&&active.mode===endpoint.mode
      &&active.pid===endpoint.pid&&active.procStart===endpoint.procStart&&active.bindingEpoch===endpoint.bindingEpoch;
  }
  private deliveryTarget(id:string,queuedAnchor?:string|null):{peer:Peer;endpoint:Endpoint}|undefined{
    const peer=this.store.getPeer(id);
    if(!peer?.sessionId||this.memberLifecycle.retryPending(id)||this.providerPauses.waiting(peer))return;
    const pair=this.store.pairFor(id);
    if(!pair||pair.paused)return;
    const endpoint=this.store.endpoint(id);
    if(!endpoint?.active||!this.incidents.canAttempt(peer,endpoint))return;
    if(peer.host==='codex'){
      if(!this.codexWakeAllowed(peer,endpoint,pair.id)||this.codexWakeWork.has(id)||this.subagentCompletions.blocked(peer))return;
      const scope=this.wakeScope(peer,endpoint,pair),anchor=queuedAnchor===undefined?this.store.firstPendingId(id):queuedAnchor;
      if(endpoint.mode==='embedded'&&!endpoint.daemon){
        if(this.config.compatibilityWake!=='notify'||!(endpoint.configHome??this.config.codexHome)||!this.wakeSignals.ready(id,scope))return;
        if(!anchor&&!this.subagentCompletions.pending(peer))return;
      }else{
        if(endpoint.daemon&&!this.daemons.wakeMayAdvance(peer,endpoint))return;
        const batch=this.subagentWakeAnchor(peer,endpoint,pair);
        if(batch){if(!this.codexWake.ready(id,scope,batch))return;}
        else if(localCodexEndpoint(this.home,endpoint.address)){
          if(!this.codexDirect.ready(peer,endpoint,pair.id,!!anchor))return;
        }else if(!anchor||!this.codexWake.ready(id,scope,anchor))return;
      }
    }else{
      if(this.producersPaused||!this.enabled(pair.claude)||!this.enabled(pair.codex)||['offline','paused','needsHuman'].includes(peer.state)
        ||this.memberLifecycle.blocksDeliveryActivation(id)
        ||endpoint.pendingContext||this.store.bindings.current(id)?.transitioning||claudeAutoHolds(this.store,peer)||this.profiles.blocks(peer))return;
      const child=process.platform==='linux'&&peer.owner==='nxbridge'?claudeChild(this.home,id):undefined;
      if(child&&['handoff','user'].includes(child.phase))return;
    }
    return{peer,endpoint};
  }
  private deliveryMayAdvance(id:string):boolean{
    if(!this.store.faults.ready('delivery:'+id)||!this.store.faults.ready('member_recovery:'+id))return false;
    let ready=false;
    this.store.faults.sync('delivery_ready:'+id,()=>{ready=!!this.deliveryTarget(id);});
    return ready;
  }
  private recordCodexReady(peer:Peer,address?:string):void{
    if(this.producersPaused)return;
    this.store.faults.sync('delivery_native_ready:'+peer.id,()=>{
      const pair=this.store.pairFor(peer.id),endpoint=pair?this.store.endpoint(peer.id):undefined;
      if(!pair||!endpoint||address!==undefined&&endpoint.address!==address)return;
      this.codexDirect.nativeReady(peer,endpoint,pair.id);
      if(endpoint.daemon)this.daemons.nativeReady(peer,endpoint);
      this.wakeScheduledDelivery(peer.id);
    });
  }
  private wakeScheduledDelivery(id:string,explicit=false):void{
    if((!this.scheduling&&!explicit)||this.producersPaused)return;
    const waking=this.deliveryWakes.size>0;
    this.deliveryWakes.add(id);
    if(waking)return;
    void this.runtimeHealth.trackHealth((async()=>{

      await this.pumping;
      const ids=[...this.deliveryWakes];this.deliveryWakes.clear();
      if(this.producersPaused)return;
      let ready=false;
      for(const id of ids)if(this.queuedDelivery(id)&&this.deliveryMayAdvance(id))ready=true;
      if(ready)await this.pump();
    })());
  }
  private wakeQueuedRecovery(id:string):void{
    this.background('queued_member_recovery:'+id,async()=>{
      if(this.memberLifecycle.queuedRecoveryDue(id)&&await this.memberLifecycle.schedulePairedRecovery(id,true))this.wakeScheduledDelivery(id);
    });
  }
  private wakeMemberRecovery(id:string):void{
    if(!this.scheduling||this.producersPaused)return;
    this.background('member_recovery_signal:'+id,async()=>{

      await this.memberLifecycle.recoveryWork(id);
      if(this.producersPaused)return;
      if(await this.memberLifecycle.schedulePairedRecovery(id,this.queuedDelivery(id)))this.wakeScheduledDelivery(id);
    });
  }
  private disconnected(address:string):void{
    for(const ep of this.store.endpoints())if(ep.active&&ep.mode==='app-server'&&ep.address===address){
      if(!this.enabled(ep.peerId))continue;
      this.store.saveEndpoint({...ep,active:false});const peer=this.store.peer(ep.peerId);

      if(peer.state!=='offline'&&!(peer.state==='paused'&&this.memberLifecycle.isRestarting(peer.id)))this.store.updatePeer(peer.id,{state:'offline'});
      if(peer.owner==='nxbridge')this.wakeMemberRecovery(peer.id);
    }
  }
  private maintain():void{
    this.lastMaintenance=Date.now();
    this.store.faults.sync('codex_rule_files',()=>this.roomServices?.instructions.pruneCodexPullFiles(
      this.lastMaintenance-(this.config.retention?.referenceMaxAgeMs??DEFAULT_RETENTION.referenceMaxAgeMs)));
    this.store.faults.sync('retention',()=>{
      this.store.maintain(this.config.retention);
      for(const peer of this.store.peers()){
        const intent=implicitPartner(this.store,peer.id);
        if(!intent||this.memberLifecycle.isPreparing(intent.peerId)||this.deletedSessions.ownsReservation(peer.id,intent.peerId)||intent.sessionId&&peer.sessionId===intent.sessionId&&peer.state!=='offline'&&this.store.selections.pending(peer.id,intent.sessionId))continue;
        this.retireImplicitPartner({...peer,sessionId:intent.sessionId},intent.peerId);
      }
      const retirements=this.memberLifecycle.retirements();
      const detached=this.store.peers().filter(peer=>peer.host!=='agy'&&!retirements[peer.id]&&detachedFormationLaunch(this.store,peer.id));
      if(detached.length)this.memberLifecycle.queueRetirements(detached.map(peer=>peer.id));
      const sessions=new Map(this.store.peers().map(peer=>[peer.id,peer.sessionId]));
      for(const id of this.codexTranscriptDiscovery.keys())if(!sessions.has(id))this.codexTranscriptDiscovery.delete(id);
      this.profileCoordination.prune(sessions);this.managedRecovery.prune(sessions);
      this.runtimeHealth.prune(sessions);this.turnEndEvidence.prune(sessions);this.subagentCompletions.prune(sessions);
      const endpoints=this.store.endpoints();
      this.health.prune(new Set(endpoints.flatMap(endpoint=>sessions.get(endpoint.peerId)?[this.health.key(endpoint.address,sessions.get(endpoint.peerId)!)]:[])),Date.now()-({...DEFAULT_RETENTION,...this.config.retention}).maintenanceIntervalMs);
      this.adapters.codex.prune?.(sessions,endpoints);
    });
    if(!this.recordMaintenance){
      const referencedPeers=new Set<string>(Object.keys(this.memberLifecycle.retirements()));
      for(const peer of this.store.peers()){
        const recovery=this.managedRecovery.get(peer.id),intent=implicitPartner(this.store,peer.id);
        if(this.store.cooperationFor(peer.id)||recovery&&recovery.state!=='closed'||detachedFormationLaunch(this.store,peer.id))referencedPeers.add(peer.id);
        if(intent&&implicitPartnerMayHaveStarted(intent))referencedPeers.add(intent.peerId);
      }
      this.recordMaintenance=pruneDeadProcessRecords(this.home,{retention:this.config.retention,referencedPeers}).then(result=>{
        if(result.owned||result.runtime||result.artifacts||result.notes.length)this.store.event('process.records.maintained',result);
        this.store.checkpoint();
      }).catch(error=>this.pumpFailed('process_maintenance',error)).finally(()=>{this.recordMaintenance=undefined;});
    }
  }
  private get producersPaused():boolean{return this.stopped||this.handoff!==undefined&&this.handoff!=='room_draining'||this.startupActive&&!this.startupServing;}
  private startupBlocked(id:string):boolean{
    const pair=this.store.pairFor(id);
    return this.startupRoutes.blocked(id)||!!pair&&this.startupRoutes.blocked(pair.codex);
  }
  private startupRecoveryBlocked(id:string):boolean{
    const target=this.store.pairFor(id)?.codex??id;
    if(!this.startupRoutes.blocked(target))return false;
    const route=this.memberLifecycle.ownedCodexRoute(target);

    return !!route&&this.adapters.codex.hasSubscription(route.peer,route.endpoint);
  }
  private async track<T>(work:()=>Promise<T>,questionWait=false):Promise<T>{
    this.admitted++;
    if(questionWait)this.questionWaits++;
    try{return await work();}finally{this.admitted--;if(questionWait)this.questionWaits--;}
  }
  private get workPending():boolean{
    return !!(this.admitted||this.pumping||this.lifecycle.size||this.memberLifecycle.pending||this.reconciling.size||
      this.runtimeHealth.pending||this.providerPauses.pending||this.recordMaintenance||this.codexWakeWork.size||this.codexSubscriptionChecks.size||
      this.codexObservationChecks.size||this.hookChecks.size||this.codexHooks.pending||this.startupCatchups.size||this.turnEnds.pending||this.engineAdmission?.pending||this.formationHosts?.pending||this.roomFormation?.pending);
  }
  enableRooms(options:Pick<RoomCoordinatorPorts,'imageAttachments'|'snapshot'|'readBody'> & {
    admitRoster?:(change:RoomRosterChange,operation:RelationshipOperation)=>void;
    rosterChanged?:RoomCoordinatorPorts['rosterChanged'];
    pump?:()=>Promise<void>;
    stop?:(releaseOwned:boolean)=>Promise<void>|void;
  }={}):RoomCoordinator{
    if(this.roomCoordinator)return this.roomCoordinator;
    const topicRelease=new TopicRelease(this.store,()=>queueMicrotask(()=>void this.pump()));
    this.topicRelease=topicRelease;
    this.roomRuntime=options;
    return this.roomCoordinator=new RoomCoordinator(this.store,{
      formation:!!this.roomFormation,
      hostEnabled:host=>hostEnabled(this.config,host),
      imageAttachments:options.imageAttachments,topics:topicRelease,
      memberFacts:peer=>this.roomMemberFacts(peer),
      memberHealth:peer=>{
        const health=this.agyProviderHealth(peer)??this.runtimeHealth.peerHealth(peer);
        if(health)return{state:health.state,completion:health.completion,modelRequest:health.modelRequest};
      },
      providerFacts:peer=>this.providerFacts(peer),
      unavailableRecommendations:peer=>this.profiles.view(peer).unavailable_recommendations,
      memberFactsChanged:(room,change)=>this.roomMemberFactsChanged(room,change),
      readBody:options.readBody??(message=>this.references.roomMessage(message)),
      snapshot:options.snapshot??((context,saved)=>this.references.snapshot(saved.message,this.references.expand(context.peer,saved.message.body))),
      authorizeRoster:async(_change,actor,raw)=>{
        const proof=z.object({terminal_origin:terminalOriginSchema.optional(),composer_credential:z.unknown().optional()}).parse(raw??{});
        if(actor){
          if(actor.host!=='claude'||actor.via)throw new BridgeError('pairing_human_origin_required','房间成员调整需要当前 Claude 原生输入框确认。');
          this.requireComposer(actor,proof.composer_credential);
        }else{
          if(!proof.terminal_origin)throw new BridgeError('user_terminal_required',HOSTING_TERMINAL_MESSAGE);
          await requireExternalTerminal(proof.terminal_origin);
        }
      },
      changeRoster:(change,members,work,actor)=>this.changePair(async()=>{
        const operation=await this.rosterAttachment(change,actor);
        options.admitRoster?.(change,operation);
        if(change.action!=='resume')return work();
        return this.store.transaction(()=>{
          const room=work();
          const retried=members.filter(id=>recheckFormationCreation(this.store,id));
          if(retried.length)this.store.afterCommit('room_activation_retry',()=>queueMicrotask(()=>void this.pump()));
          return room;
        });
      },change.action==='create'?'room-admin':change.roomId,members),
      rosterChanged:(room,ids)=>{
        this.questions.sweep();
        this.memberLifecycle.cancelRetirements(ids.filter(id=>!!this.store.cooperationFor(id)));
        const detached=ids.filter(id=>this.store.peer(id).host!=='agy'&&detachedFormationLaunch(this.store,id));
        const release=detached.length?this.memberLifecycle.queueRetirements(detached):[];
        options.rosterChanged?.(room,ids);
        this.store.afterCommit('room_roster',()=>{
          if(release.length)this.background('formation-retirement:'+room.id,()=>this.memberLifecycle.releaseOwned(release));
          queueMicrotask(()=>void this.pump());
        });
      },
    });
  }
  installRoomSupport(rules?:MemberRulesComposer):void{
    if(this.roomServices)return;
    const services:RoomServices=this.roomServices=new RoomServices(this.store,this.config,this.adapters,this.home,{
      exposeImages:(peer,endpoint,turnId,scopes)=>{if(scopes.length)this.observeCodexImageFailure(peer,endpoint,turnId);},
      allowed:(peer,endpoint,pickup)=>!this.producersPaused&&this.enabled(peer.id)&&!this.startupBlocked(peer.id)
        &&!['paused','needsHuman','offline'].includes(peer.state)&&!this.profiles.blocks(peer)&&!hostingGate(this.store,peer)
        &&!this.memberLifecycle.isPreparing(peer.id)&&!this.memberLifecycle.blocksDeliveryActivation(peer.id)
        &&(!this.takeovers.get(peer.id)||pickup===true&&peer.host==='codex'&&observedCodexTakeoverWindow(this.store,peer,endpoint))
        &&this.store.endpoint(peer.id)?.epoch===endpoint.epoch,
      recover:peer=>this.memberLifecycle.prepareRoomMember(peer),body:message=>this.references.roomMessage(message),
      contextObserved:(peer,turnId,originalIds)=>{
        const health=this.runtimeHealth.peerHealth(peer);
        const endpoint=peer.host==='codex'&&currentMemberEndpoint(this.store,peer);
        if(endpoint&&turnId)for(const id of originalIds??[])this.turnEndEvidence.observedMessage(peer,endpoint,turnId,id);
        if(turnId&&health?.turnId===turnId&&health.state==='ready'&&health.completion==='completed')this.roomServices?.replyDuties.ended(peer);
      },
      codexDirectCapable:address=>localCodexEndpoint(this.home,address),
      codexTranscript:this.codexTranscript,
      codexTransport:endpoint=>{
        const transport=this.codexDeliveryTransport(endpoint);
        return{
          injectionState:transport.injectionState.bind(transport),inject:transport.inject.bind(transport),reconcile:transport.reconcile.bind(transport),
          continueInjected:(peer,endpoint,cause,authorize)=>this.continueRoomCodex(peer,endpoint,cause,authorize),
        };
      },
      syntheticWakeAllowed:(peer,endpoint)=>{
        const room=this.store.cooperationFor(peer.id);
        return !endpoint.daemon||!!room&&daemonWakeAuthorized(this.store,room,peer)&&!daemonContextChanged(this.store,peer,endpoint);
      },
      wakeCodex:(peer,endpoint,guard,anchors)=>this.signalRoomCodexWake(peer,endpoint,guard,anchors),
      ownChildrenPending:peer=>this.subagentCompletions.pending(peer)&&!this.subagentCompletions.blocked(peer),
      wakeOwnChildren:(peer,endpoint,guard)=>this.signalRoomSubagentWake(peer,endpoint,guard),
      codexWakeBlocked:peer=>this.subagentCompletions.blocked(peer),
      providerPaused:peer=>this.providerPauses.waiting(peer),
      passiveWakePolicy:()=>this.config,
      wakeWork:work=>this.producersPaused?[]:roomWakeWork(this.store,work,this.config),
      prepareProfile:async peer=>{await this.syncPartnerProfile(peer.id);return !this.profiles.blocks(this.store.peer(peer.id));},
      profileHeld:peer=>this.profiles.blocks(peer),
      authorizeOrigin:(message,actor)=>{
        const original=message.inReplyTo?this.store.setting<UserWindowOrigin>('agyOrigin:'+message.inReplyTo):undefined;

        if(original)return{...original,membershipId:original.membershipId??''};
        const peer=this.store.resolve(actor),endpoint=peer&&this.store.endpoint(peer.id);
        if(peer?.owner==='user'&&peer.sessionId===actor.sessionId&&!actor.via&&endpoint)
          return{peerId:peer.id,sessionId:actor.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:this.store.bindings.current(peer.id)?.epoch};
        return undefined;
      },
      userRequest:(origin,id)=>{
        const request=this.roomServices?.nativeUser.status(origin.peerId).find(value=>value.request_id===id);
        if(!request)return;

        if(request.tool_only)return;
        this.enqueueRoomNotice(origin.peerId,id,nativeRequestNotice({id,kind:request.kind,label:request.label}),'native_user',true);
      },
      userRequestEnded:(origin,id,roomId)=>this.deliveryHealth.cancel(roomId,origin.peerId,id),
      deliveryHeld:(message,delivery,code,recoveryPossible,failure)=>{

        if(isPassiveRoomCopy({message,delivery}))return;
        this.enqueueRoomNotice(message.senderId,'agy:'+message.id+':'+delivery.membershipId+':'+delivery.attempts,
          deliveryHeldNotice({id:message.id,code,label:this.store.peer(delivery.peerId).name,
            outcome:delivery.state==='contextObserved'?'contextObserved':delivery.state==='refused'?'refused':'unknown',recoveryPossible,failure}),'delivery_terminal');
      },
      agyDeliveryObserved:(roomId,message,delivery)=>{
        this.deliveryHealth.cancel(roomId,message.senderId,'agy:'+message.id+':'+delivery.membershipId+':'+delivery.attempts);
      },
      recoveryBlocked:(senderId,route,code)=>this.enqueueRoomNotice(senderId,'agy-recovery:'+route.generation+':'+code,agyRecoveryBlockedNotice(code),'delivery_terminal'),
      recoveryFacts:route=>this.recovery.facts({host:'agy',memberId:route.memberId,sessionId:route.sessionId,callId:randomUUID()})?.text,
      notices:(peer,_endpoint,draining)=>this.roomNotices(peer,draining),prepareNotice:(peer,id,ready,visible)=>this.prepareRoomNotice(peer,id,ready,visible),
      pendingNoticeReceipts:(roomId,peerId)=>this.deliveryHealth.pendingNoticeReceipts(roomId,peerId),
      prepareWorkNotice:(peer,maxBytes)=>this.prepareRoomWorkNotice(peer,maxBytes),
      wakeNotice:(peer,maxBytes,admit)=>this.prepareRoomWakeNotice(peer,maxBytes,admit),
      pauses:this.providerPauses.ledger,pauseChanged:()=>this.providerPauses.changed(),
      profileSource:peer=>this.profiles.effectiveModelSource(peer),
      modelObserved:(peer,model)=>this.profiles.modelObserved(peer,model),
      modelSelectionProtected:peer=>this.profiles.modelSelectionProtected(peer),
      profilePending:peer=>{const intent=this.profiles.intent(peer);return intent?.status==='pending'&&hasProfile(intent.requested);},
      memberViews:roomId=>this.roomCoordinator?.memberViews(roomId,'agy')??[],
      replyOwed:(memberId,id,message)=>{
        if(!this.providerPauses.waiting(this.store.peer(memberId)))this.enqueueRoomNotice(memberId,id,message,'reply_owed',true,{retainUntilReconciled:true});
      },
      noticeOutcome:(peer,id,state,error)=>{const room=this.store.cooperationFor(peer.id);if(room)this.deliveryHealth.outcome(room.id,peer.id,id,state,error);},
      noticeCanContinue:(peer,id)=>{const view=this.roomNoticeView(peer);return !!view&&this.deliveryHealth.recordedCanWake(view.room.id,peer.id,id,view.visible);},
      wake:()=>queueMicrotask(()=>void this.pump()),
    },rules);
    this.questions.configureUserRouting({
      capture:(peer,id)=>this.questionUserOrigin(peer,id),
      resolve:q=>{
        const saved=q.userRouting?.origin??q.userOrigin;
        if(q.userAudience==='forward'||q.userRouting?.origin||q.userRouting?.reason==='native_form_unavailable'||
          q.userRouting?.reason==='window_form_unavailable'||q.taskUser&&q.taskUser.kind!=='none')
          return saved&&currentUserMembership(this.store,saved,q.pairId)?saved:undefined;
        return nativeRequestOrigin(this.store,q.pairId,peer=>this.questionFormAvailable(peer,q),q.userOrigin);
      },
      current:(q,origin)=>!!currentUserMembership(this.store,origin,q.pairId),
      presentation:(q,origin,localTool)=>{
        const peer=this.store.peer(origin.peerId);

        return q.userOnly&&!q.userAudience?{surface:peer.host==='claude'?'claude':'mcp',
          issue:supportsQuestionForm(q.items,peer.host==='claude'?'claude':'mcp')?undefined:'form_shape_unsupported'}:
          this.questionPresentation(peer,q,localTool);
      },
      present:(input,settle)=>services.nativeUser.present(input,settle),
      notify:(q,result,recipient=q.from)=>this.enqueueRoomNotice(recipient,
        (q.userRouting?.plainTextRelay&&q.status==='pending'?'question-relay:':'question-result:')+q.id,
        JSON.stringify({type:'nxbridge.question_result',...result,expires_at:displayTimestamp(q.expiresAt),
          ...(recipient===q.to&&q.source?.kind==='user_via_native'?{model_text:"The user answered in your window. Relay their decision via op."}:{})}),
        q.userRouting?.plainTextRelay&&q.status==='pending'?'question_relay':'question_result',this.store.peer(recipient).owner!=='user'),
    });
    const admission=this.engineAdmission=new RoomEngineAdmission(this.store,services.instructions,peer=>
      peer.state!=='needsHuman'&&!this.runtimeHealth.peerHealth(peer)?.humanRequests?.length
      &&!this.changingMembers.has(peer.id)&&!this.memberLifecycle.isPreparing(peer.id)&&!this.memberLifecycle.isRestarting(peer.id)
      &&!this.memberLifecycle.isRetiring(peer.id)&&!this.codexDirect.pending(peer.id)&&!this.codexWakeWork.has(peer.id)
      &&!this.reconciling.has(peer.id)&&!this.codexSubscriptionChecks.has(peer.id)&&!this.codexObservationChecks.has(peer.id)
      &&!this.hookChecks.has(peer.id)&&!this.takeovers.get(peer.id)&&!this.takeoverPermissions.holdsDelivery(peer.id));
    const hosts=this.formationHosts=new RoomFormationHosts({store:this.store,config:this.config,home:this.home,profiles:this.profiles,
      agy:this.adapters.agy,prepareMember:peer=>this.memberLifecycle.prepareRoomMember(peer),
      activateAgy:()=>services.agy.poll(),wake:()=>queueMicrotask(()=>void this.pump())});
    this.roomFormation=new RoomFormationService(this.store,{
      hosts,rulesAdopted:peer=>hostEnabled(this.config,peer.host)&&(!rules||services.instructions.adopted(peer)),
      rulesHold:(peer,queued,readOnly)=>{
        const endpoint=currentMemberEndpoint(this.store,peer),rulesGap=endpoint?.neutralRulesGap;
        if(rulesGap?.code==='unsupported_engine')return{code:'rules_carrier_unsupported',rulesGap};
        if(rulesGap?.code==='delivery_unverified')return{code:'rules_delivery_unverified',rulesGap};
        if(services.instructions.ruleReceiptPending(peer))return{code:'waiting_rules',automatic:true};
        const sessionStartHold=services.instructions.codexSessionStartHold(peer,endpoint);
        if(sessionStartHold)return sessionStartHold;
        const carrier=services.instructions.naturalRuleCarrier(peer);
        if(peer.host==='codex')return this.codexHooks.formationRuleHold(peer,queued,carrier,readOnly);
        if(carrier&&(peer.host==='claude'||services.agyRuleCarrier(peer,carrier)))return{code:'waiting_rules',automatic:true};
        return{code:'rules_session_unverified'};
      },
      sourcePermission:peer=>sourcePermission(this.store,peer),
      supportsRoom:peer=>this.enabled(peer.id)&&currentMemberEndpoint(this.store,peer)?.roomCapability===1
        &&!this.codexDirect.pending(peer.id),
      authorizeNative:async(actor,raw)=>{
        const proof=z.object({source:z.enum(['mod','mcp','terminal']),credential:z.unknown().optional(),terminal_origin:terminalOriginSchema.optional()}).parse(raw);
        if(proof.source==='terminal'){await requireExternalTerminal(proof.terminal_origin);return;}
        if(proof.source==='mod'&&actor.host==='claude'){
          if(this.composerVerified(actor,proof.credential))return;
          throw new BridgeError('composer_unverified','当前原生表单凭据已失效，请重新确认本窗口。');
        }

        if(proof.source==='mcp'&&actor.host==='codex'&&!actor.via)return;
        throw new BridgeError('formation_human_required','需要由当前窗口的用户在原生表单中确认组队。');
      },
      withRosterChange:(ids,work)=>this.changePair(async()=>work(),'room-formation',ids),
      admissionHold:(peer,hosts)=>hosts.includes(otherHost(peer.host))&&this.implicitLaunchHeld(peer,true)?'formation_launch_pending':undefined,
      inventoryHold:(peer,host,room)=>formationLaunchPending(this.store,peer.id,host,room?.id)?'formation_launch_pending':undefined,
      assertRelationship:(peer,operation)=>this.windowRecovery.assertRelationship(peer,operation),
      blocksAutomaticRelationship:peer=>this.windowRecovery.blocksAutomaticRelationship(peer),
      attachment:(sources,targets)=>this.windowRecovery.attachment(sources,targets),
      recoveryChoice:peer=>this.windowRecovery.recoveryChoice(peer),
      confirmRecoveryChoice:(peer,stamp,targets)=>this.windowRecovery.confirmRecoveryChoice(peer,stamp,targets),
      syncInventory:async peer=>{await this.syncPendingWindows();await this.refreshDeletedHistory(peer);refreshRestoreObservations(this.store,true);},
      validateDraft:(input,sender,groups)=>this.requireRooms().validateFormationDraft(input,sender,groups),
      acceptDraft:input=>({message_id:this.requireRooms().send(input,this.actor(input.actor)).message.id}),
      rosterChanged:(ids,activations)=>{
        this.questions.sweep();this.memberLifecycle.cancelRetirements(ids);
        const elected=new Set(activations.map(activation=>activation.peer.id));
        for(const activation of activations)for(const id of ids)if(!elected.has(id))
          this.enqueueRoomNotice(id,'member-joined:'+activation.member.id,memberJoinedText(roomMemberName(activation.peer)).en,'member_joined',false);
      },
    });
    this.enableRooms({
      imageAttachments:(peer,actor,refs,prepared)=>services.images.attachments(services.context(peer),actor,refs,prepared),
      snapshot:(context,accepted,actor)=>{this.references.snapshot(accepted.message,this.references.expand(context.peer,accepted.message.body));services.remember(accepted.message,actor);},
      pump:async()=>{
        if(this.producersPaused)return;

        if(this.admitted===this.questionWaits&&!this.hookReceipts.size&&!this.pairChanges)admission.poll();
        if(!this.startupActive)this.roomFormation!.poll(()=>!this.producersPaused);
        hosts.poll();services.poll();
      },stop:async releaseOwned=>{await this.roomFormation!.drain();await hosts.drain();await services.stop(releaseOwned);},
      admitRoster:(change,operation)=>{
        const ids=change.action==='create'?change.peerIds:change.action==='join'?[...this.store.rooms.members(change.roomId).map(member=>member.peerId),change.peerId]:[];
        const peers=ids.map(id=>this.store.peer(id));
        for(const peer of peers)this.windowRecovery.assertRelationship(peer,operation);
        if(peers.filter(peer=>peer.host==='agy').length>1)throw new BridgeError('agy_room_duplicate','每个房间只保留一个托管 Gemini。');
        for(const peer of peers){requireHostEnabled(this.config,peer.host);requireMemberEnabled(this.store,peer);}
        const joining=change.action==='join'?this.store.peer(change.peerId):undefined;
        for(const peer of peers){
          const hosts=joining&&joining.id!==peer.id?[joining.host]:peers.filter(member=>member.id!==peer.id).map(member=>member.host);
          const held=this.roomFormation!.formation.outsideHold(peer,hosts,true);
          if(held)throw held;
        }
      },
    });
  }
  private roomNoticeScope(peer:Peer):string{
    const cooperation=this.store.cooperationFor(peer.id);
    return roomNoticeScope(cooperation?.id,cooperation?.membershipId,peer,this.store.endpoint(peer.id)?.epoch,this.store.bindings.current(peer.id)?.epoch);
  }
  private nativeFormInMod(peer:Peer):boolean{
    const endpoint=this.store.endpoint(peer.id);
    return peer.host==='claude'&&endpoint?.nativeSession?.interactive===true&&this.modReads.composer(peer.id,endpoint.epoch);
  }
  private questionFormAvailable(peer:Peer,question:PartnerQuestion,localTool=false):boolean{
    return this.questionPresentation(peer,question,localTool).issue===undefined;
  }
  private questionPresentation(peer:Peer,question:PartnerQuestion,localTool=false):QuestionPresentation{
    const surface=questionPresentationSurface(this.store,peer,localTool||!!question.userAudience);
    const toolOnly=surface==='claude'&&(!plainClaudeQuestion(question.items)||questionPresentationSurface(this.store,peer)==='mcp');
    if(!supportsQuestionForm(question.items,surface))return{surface,issue:'form_shape_unsupported',toolOnly};

    const endpoint=currentMemberEndpoint(this.store,peer);
    const available=surface==='claude'?(localTool||endpoint?.modRevision===MOD_REVISION&&
      (this.nativeFormInMod(peer)||endpoint.questionSupport===true&&this.modReads.composer(peer.id,endpoint.epoch))):peer.host!=='claude'&&
      currentMemberEndpoint(this.store,peer)?.mcpForm===true;
    const mod=surface==='claude'?(!endpoint?.modRevision&&endpoint?.questionSupport!==true?'missing':endpoint?.modRevision!==MOD_REVISION?'stale':'loaded'):undefined;
    return{surface,toolOnly,...(available?{}:{issue:'window_form_unavailable',mod})};
  }
  private enqueueRoomNotice(peerId:string,id:string,message:string,kind:string,wake=true,fields:Pick<RuntimeNotice,'retainUntilReconciled'|'scope'>={}):void{
    const peer=this.store.peer(peerId),room=this.store.cooperationFor(peerId);if(!room)return;
    const pair=room.kind==='pair'?this.store.pairFor(peerId):undefined;
    this.deliveryHealth.enqueue(room.id,peerId,{id,message,kind:'room:'+kind,state:'pending',tier:wake?4:3,wake,
      scope:pair?this.runtimeHealth.noticeScope(pair,peer):this.roomNoticeScope(peer),factKey:id,consumesNoticeCredit:false,...fields});
    this.store.afterCommit('room_notice',()=>queueMicrotask(()=>void this.pump()));
  }
  private nativeUserNoticeView(peerId:string,requests?:ReadonlyMap<string,ReturnType<NativeRoomUser['snapshot']>[number]>) {
    const peer=this.store.getPeer(peerId);
    if(!peer||!this.store.cooperationFor(peerId))return{visible:()=>false};
    const pending=requests??new Map((this.roomServices?.nativeUser.snapshot(peerId)??[]).map(request=>[request.request_id,request]));
    const pair=this.store.pairFor(peer.id),scope=pair?this.runtimeHealth.noticeScope(pair,peer):this.roomNoticeScope(peer),inMod=this.nativeFormInMod(peer);
    let relays:Map<string,PartnerQuestion>|undefined;
    return{scope,visible:(notice:RuntimeNotice)=>{
      if(notice.kind==='room:question_relay'){
        const q=(relays??=new Map(this.store.userQuestions().map(q=>['question-relay:'+q.id,q]))).get(notice.id);
        return !!q&&q.status==='pending'&&!!q.userRouting?.plainTextRelay&&q.to===peerId&&q.expiresAt>Date.now()&&
          !!q.userOrigin&&!!currentUserMembership(this.store,q.userOrigin,q.pairId)&&this.store.questionMemberships(q.id)?.current!==false;
      }
      const request=pending.get(notice.id);
      return !!request&&!request.tool_only&&(!inMod||request.native_form_required===true);
    }};
  }
  private roomNoticeView(peer:Peer,reconcile=true){
    const room=this.store.cooperationFor(peer.id);if(!room)return;

    const nativeUser=this.roomServices?.nativeUser;
    const requests=new Map(((reconcile?nativeUser?.status(peer.id):nativeUser?.snapshot(peer.id))??[]).map(request=>[request.request_id,request]));
    const scope=this.roomNoticeScope(peer),native=this.nativeUserNoticeView(peer.id,requests);
    let members:Set<string>|undefined;
    let replyNotices:Set<string>|undefined;
    const resolvedReply=(notice:RuntimeNotice)=>notice.kind==='room:reply_owed'&&
      !(replyNotices??=this.roomServices?.replyDuties.currentNoticeIds(peer.id)??new Set<string>()).has(notice.id);
    const left=(notice:RuntimeNotice)=>notice.kind==='room:member_facts'&&
      !(members??=new Set(this.store.rooms.members(room.id).map(member=>member.id))).has(notice.id.split(':')[1]!);
    const obsoleteRelay=(notice:RuntimeNotice)=>notice.kind==='room:question_relay'&&!native.visible(notice);

    if(reconcile){
      this.deliveryHealth.resolveRetainedWhere(room.id,peer.id,resolvedReply);
      this.deliveryHealth.cancelWhere(room.id,peer.id,notice=>isRoomHealthNotice(notice)&&
        (notice.scope!==scope||notice.kind==='room:native_user'&&!requests.has(notice.id)||left(notice)||obsoleteRelay(notice)));
    }
    return{room,scope,visible:(notice:RuntimeNotice)=>{
      if(!isRoomHealthNotice(notice)||notice.scope!==scope||left(notice)||resolvedReply(notice)||obsoleteRelay(notice))return false;
      if(notice.kind==='room:reply_owed'&&this.providerPauses.waiting(peer))return false;
      if(notice.kind!=='room:native_user')return true;
      return native.visible(notice);
    }};
  }
  private roomNotices(peer:Peer,draining?:true):RuntimeNotice[]{
    const view=this.roomNoticeView(peer);
    return view?this.deliveryHealth.peek(view.room.id,peer.id,false,
      notice=>view.visible(notice)&&(!draining||notice.kind==='room:native_user')):[];
  }
  private prepareRoomNotice(peer:Peer,id:string,readyBoundary=false,visible?:(notice:RuntimeNotice)=>boolean):RuntimeNotice|undefined{
    this.runtimeHealth.reconcileStaleDelivery(peer);
    const view=this.roomNoticeView(peer);
    if(!view||view.room.paused||this.groupNoticesHeld(peer))return;
    return this.deliveryHealth.prepare(view.room.id,peer.id,id,view.scope,false,false,readyBoundary,
      notice=>view.visible(notice)&&(!visible||visible(notice)));
  }
  private passiveRoomNotices(peer:Peer,admit=false,id?:string,readyBoundary=false):RuntimeNotice[]{
    if(admit)this.runtimeHealth.reconcileStaleDelivery(peer);
    const view=this.roomNoticeView(peer);if(!view||view.room.paused||this.groupNoticesHeld(peer))return[];
    const visible=(notice:RuntimeNotice)=>view.visible(notice)&&!this.deliveryHealth.canWake(peer.id,notice);
    const eligible=this.deliveryHealth.peek(view.room.id,peer.id,false,visible);
    const selected=id?eligible.filter(notice=>notice.componentIds?.includes(id)):eligible;
    if(!admit)return selected;
    return selected.flatMap(notice=>{
      const admitted=this.deliveryHealth.prepare(view.room.id,peer.id,id??notice.id,view.scope,false,false,readyBoundary,visible);
      return admitted?[admitted]:[];
    });
  }
  private prepareRoomWorkNotice(peer:Peer,maxBytes:number):RuntimeNotice|undefined{
    this.runtimeHealth.reconcileStaleDelivery(peer);
    const view=this.roomNoticeView(peer);
    if(!view||view.room.paused||this.groupNoticesHeld(peer))return;

    const offered=this.deliveryHealth.peek(view.room.id,peer.id,false,view.visible);
    for(const batch of offered)for(const id of batch.componentIds??[batch.id]){
      const admitted=this.deliveryHealth.prepare(view.room.id,peer.id,id,view.scope,false,false,true,view.visible,maxBytes);
      if(admitted)return admitted;
    }
  }
  private prepareRoomWakeNotice(peer:Peer,maxBytes:number,admit:boolean):RuntimeNotice|undefined{
    if(peer.owner!=='nxbridge'||this.providerPauses.waiting(peer))return;
    const view=this.roomNoticeView(peer);
    if(!view||view.room.paused||this.groupNoticesHeld(peer))return;
    const visible=(notice:RuntimeNotice)=>isGroupHealthWake(notice.kind)&&view.visible(notice)&&this.deliveryHealth.canWake(peer.id,notice);
    const offered=this.deliveryHealth.peek(view.room.id,peer.id,false,visible)[0];
    if(!offered||Buffer.byteLength(runtimeNoticeText(offered))>maxBytes)return;
    return admit?this.deliveryHealth.prepare(view.room.id,peer.id,offered.id,view.scope,false,true,true,visible,maxBytes):offered;
  }
  private staleDeliveryPending(peer:Peer):boolean{
    const member=this.store.cooperationFor(peer.id);
    if(!member||member.paused)return false;
    const pair=member.kind==='pair'?this.store.pairFor(peer.id):undefined;
    const scope=pair?this.runtimeHealth.noticeScope(pair,peer):this.roomNoticeScope(peer);
    const [pending]=this.deliveryHealth.peek(member.id,peer.id,false,notice=>isStaleDeliveryNotice(notice)&&notice.scope===scope);
    return !!pending&&pending.factKey===this.runtimeHealth.staleDeliveryFact(peer)?.id;
  }
  private requireRooms():RoomCoordinator{
    if(!this.roomCoordinator)throw new BridgeError('room_unavailable','当前协调器未启用多人房间。');
    return this.roomCoordinator;
  }
  private pendingRoomProjection(peer:Peer):PendingInboxProjection|undefined{
    if(!['root','fork'].includes(peer.kind)||!this.enabled(peer.id)||hostingGate(this.store,peer)||this.takeoverPermissions.holdsDelivery(peer.id)||['paused','needsHuman'].includes(peer.state))return;
    return roomPendingProjection(this.store,peer);
  }
  private async sendRoom(input:RoomSendRequest,sender=this.partnerActor(input.actor)){
    const coordinator=this.requireRooms();
    if(input.resolves&&!input.message.trim())return coordinator.resolveOnly(input);
    const context=coordinator.context(input.actor,sender,true);
    const pair=context.room.kind==='pair'?this.pairedSender(input.actor,true).pair:undefined;
    const selection=roomImageSelection(input.message,input.image_refs);
    if(selection.refs.length&&Buffer.byteLength(input.message)>IMAGE_LIMITS.textBytes)
      throw new BridgeError('image_text_limit','带图片的信件正文超过当前原生渲染上限。');
    const transcript=this.codexTranscript(sender);
    const prepared=this.roomServices&&selection.refs.length?await this.roomServices.images.prepareSend(context,input.actor,selection.refs,
      sender.host==='codex'&&transcript&&input.actor.turnId?{transcriptPath:transcript,sessionId:input.actor.sessionId,turnId:input.actor.turnId}:undefined):undefined;
    if(this.roomServices&&selection.refs.length){
      if(pair){
        const current=this.pairedSender(input.actor,true);
        if(current.pair.id!==pair.id)throw new BridgeError('room_membership_changed','准备消息期间配对已改变，请查看当前状态。');
        sender=current.sender;
      }else sender=this.partnerActor(input.actor);
    }
    const {message,deliveries,reused,resolutions}=pair?this.store.transaction(()=>{
      const saved=coordinator.send(input,sender,prepared);
      if(!saved.reused)this.recordPairSend(sender);
      return saved;
    }):coordinator.send(input,sender,prepared);
    if(sender.host==='agy'&&!reused)this.roomServices?.agy.noteRoomActivity(sender.id);
    if(pair){
      const saved={message_id:message.id};
      const control={room_id:message.roomId,topic_id:message.topicId,in_reply_to:message.inReplyTo,intent:message.intent,reused};
      return {...await this.pairSendResult(saved,input,{control:true}),...control,...(resolutions?{resolutions}:{})};
    }
    const receipt={message_id:message.id,room_id:message.roomId,topic_id:message.topicId,in_reply_to:message.inReplyTo,
      reply_source:message.replySource,new_topic:!message.inReplyTo,intent:message.intent,deliveries,reused,persisted:true,
      ...(resolutions?{resolutions}:{})};
    try{
      const resolved_addressees=deliveries.filter(delivery=>delivery.addressed).map(delivery=>roomAlias(this.store,message.roomId,delivery.peerId));
      const agy=this.roomServices?.agy.status(message.roomId);
      const unavailable=agy?.status_text&&agy.state!=='busy'&&deliveries.some(delivery=>(delivery.addressed||message.broadcast)&&delivery.peerId===agy.memberId)?[agy.status_text.en]:[];
      const model_text=roomSendResult({messageId:shortRoomMessageId(this.store,message.roomId,message.id),topicId:message.topicId,
        inReplyTo:message.inReplyTo,replySource:message.replySource,addressees:resolved_addressees,intent:message.intent,broadcast:message.broadcast,unavailable});
      let unread_pending:PendingInboxProjection|undefined;
      let tip:string|undefined;
      try{
        unread_pending=this.pendingRoomProjection(sender);
        tip=this.communicationTips.recordRoom({peer:sender,message,deliveries,callId:input.actor.callId,turnId:input.actor.turnId,unreadPending:unread_pending,includeUnreadTip:sender.host==='claude'});
        this.store.faults.recovered('room_send_feedback:'+sender.id);
      }catch(error){
        this.store.faults.failed('room_send_feedback:'+sender.id,error);
        this.store.event('communication.tip.failed',{peerId:sender.id,error:describeError(error)});
      }
      this.store.faults.recovered('send_result:room');
      return{...receipt,resolved_addressees,status:'sent',model_text,
        ...(tip?{tip}:{}),
        ...(unread_pending?{unread_pending}:{})};
    }catch(error){return{...receipt,...this.committedSendFallback(message.id,'room',error)};}
  }
  private async prepareOwnImages(input:SendIntent,sender:Peer):Promise<SendIntent>{
    const selection=roomImageSelection(input.message,input.image_refs);
    if(!selection.refs.length||!this.roomServices)return input;
    if(Buffer.byteLength(input.message)>IMAGE_LIMITS.textBytes)throw new BridgeError('image_text_limit','带图片的信件正文超过当前原生渲染上限。');
    const transcript=this.codexTranscript(sender);
    const prepared=await this.roomServices.images.prepareOwn(sender,input.actor,selection.refs,
      sender.host==='codex'&&transcript&&input.actor.turnId?{transcriptPath:transcript,sessionId:input.actor.sessionId,turnId:input.actor.turnId}:undefined);
    const content=roomImageSelection(input.message,input.image_refs,prepared?.sourceRefs);
    return{...input,message:content.body,image_refs:content.refs.map(ref=>prepared?.sourceRefs.get(ref)??ref)};
  }
  private pairAttachments(input:SendIntent,sender:Peer):readonly RoomAttachment[]{
    const selection=roomImageSelection(input.message,input.image_refs);
    if(!selection.refs.length)return[];
    if(!this.roomServices)throw new BridgeError('image_capture_unavailable','当前入口不支持图片转发。');
    return this.roomServices.images.attachments(this.roomServices.context(sender),input.actor,selection.refs);
  }
  roomMemberFacts(peer:Peer){
    return observedMemberFacts(this.store,peer,(member,endpoint)=>this.roomServices?.agyProfile(member,endpoint));
  }
  private agyProviderHealth(peer:Peer):TurnHealth|undefined{
    const member=peer.host==='agy'&&this.store.cooperationFor(peer.id);
    const failure=member&&this.roomServices?.agy.status(member.id)?.turnFailure;
    if(failure)return{state:'failed',completion:'failed',turnId:failure.turnId??String(failure.at),
      lastEventAt:failure.at,lastProgressAt:failure.at,tools:[],error:failure.code};
  }
  private providerFacts(peer:Peer){
    const pause=this.providerPauses.project(peer),health=this.agyProviderHealth(peer)??this.runtimeHealth.peerHealth(peer);
    return{...(pause?{provider_pause:pause}:{}),...(health?.state==='failed'?
      {turn_failure:{turnId:health.turnId,at:health.lastEventAt,error:health.error&&redactDiagnosticText(health.error).slice(0,1200)}}:{}),
      ...(this.store.cooperationFor(peer.id)?.kind==='room'?{health_issues:this.runtimeHealth.groupIssues(peer)}:{})};
  }
  private roomMemberFactsChanged(room:Room,change:RoomMemberFactChange):void{
    const prefix='member-facts:'+change.membershipId+':',id=prefix+randomUUID();
    const {model,model_family,user_window}=change.after;
    const message='nxbridge room member facts changed '+JSON.stringify({member_id:change.memberId,model,model_family,user_window});
    for(const recipient of this.store.rooms.members(room.id)){
      const peer=this.store.peer(recipient.peerId);
      if(peer.host==='agy'||!this.enabled(peer.id)||!currentMemberEndpoint(this.store,peer))continue;
      this.deliveryHealth.cancelWhere(room.id,peer.id,notice=>notice.id.startsWith(prefix));
      this.enqueueRoomNotice(peer.id,id,message,'member_facts',false);
    }
  }
  private roomStatus(actor:Actor,diagnostics?:Pick<Parameters<typeof projectStatus>[0],'incidents'|'integrationIssues'>,compact=false,formationView?:ReturnType<Broker['formationStatus']>){
    const status=this.requireRooms().status(actor,false),peer=this.actor(actor);
    const members=status.members?.map(({health:_oldHealth,...member})=>{
      const current=this.store.peer(member.member_id),facts=this.memberFacts(current);
      const child=current.host==='claude'?claudeChild(this.home,current.id):undefined;
      const inForeground=Boolean(this.takeovers.get(current.id)||child?.phase==='user'||child?.phase==='handoff');
      const hold=current.host==='codex'?this.pairAnomalies.evidence(current).subagentHold:undefined;
      return{...member,label:member.name,owner:current.owner,effort:current.effort,
        ...(current.host==='agy'?{model_source:this.profiles.effectiveModelSource(current)}:{}),
        ...(inForeground?{in_foreground:true}:{}),...(child?{takeoverCommand:`nxbridge open claude --member ${current.id}`+(current.state==='busy'?' --interrupt':'')}:{}),
        ...facts,...(hold?{childCompletions:{hold}}:{})};
    });
    const peers=members?.map(member=>this.store.peer(member.member_id))??[];
    const permission_edges=peers.flatMap(receiver=>{
      if(receiver.host!=='claude')return[];
      const endpoint=currentMemberEndpoint(this.store,receiver);
      return peers.flatMap(sender=>{
        const guidance=sender.id!==receiver.id?permissionGuidance(sender,receiver,endpoint):undefined;
        return guidance?[guidance]:[];
      });
    });
    const services=this.roomServices?.status(peer);
    const passiveNotice=this.roomServices?.runtime.passiveClaudeNoticeWaiting(peer);
    const promotionHold=status.room?.kind==='pair'?this.store.rooms.promotionHold(status.room.id):undefined;
    const formation=formationView??this.formationStatus(peer),ids=members?.filter(member=>member.enabled).map(member=>member.member_id)??[];
    const group=status.room,windowRecovery=!group?this.windowRecovery.status(peer.id):undefined;
    const continuation=this.continuationStatus(peer,windowRecovery);
    const projection=group?.kind==='room'&&members?projectStatus({quietClock:this.statusQuietClock,room:group,selfId:peer.id,members,
      ...(diagnostics??{incidents:this.runtimeHealth.incidentViews(ids),integrationIssues:this.integrationIssues(ids,false,false,true)}),
      ...(formation.agy_enrollment?{agy_enrollments:[formation.agy_enrollment]}:{formation:formation.formation_plan}),...services,continuation}):undefined;
    const problems=projection?.problems??(continuation?[continuation]:undefined);
    const visible=compact?members?.map(({health,native_issue:_native,hosting:_hosting,recovery:_recovery,partner_profile:_profile,
      permission_change:_permission,completion_guard:_completion,claude_auto_mode:_auto,launch_precondition:_precondition,childCompletions:_children,...member})=>
      ({...member,...(health?{health:{state:health.state,completion:health.completion,modelRequest:health.modelRequest}}:{})})):members;
    return{...status,room_id:group?.id??null,roster_revision:group?.revision??0,members:visible,permission_edges,
      ...(projection&&group&&members?{...projection,lines:roomStatusLines(group,peer.id,members,problems!)}:{
        lines:members?.filter(member=>member.member_id!==peer.id).map(member=>`nxbridge:${member.address} (${member.host}, ${member.state}${member.enabled?'':', disabled'}; model=${member.model??'unknown'}${member.effort===undefined?'':'; effort='+member.effort})`+
          (member.health?.state==='failed'?'; turn_health=failed':'')+
          (member.member_id===services?.agy?.memberId&&services.agy.status_text?'; '+services.agy.status_text.en:'')+
          (member.claude_context_hold?'; '+member.claude_context_hold.en:'')+
          (member.mod_reload_restart?.status_text?'; '+member.mod_reload_restart.status_text.en:
            member.launch_failure?'; '+launchFailureText(member.launch_failure.code)!.en:''))??[],
      }), ...(problems?.length?{problems}:{}),
      ...(!projection&&continuation?{status_bar:{user:continuation.zh}}:{}),
      ...(windowRecovery?{window_recovery:windowRecovery}:{}),
      questions:status.room?this.store.pendingQuestionsInRoom(status.room.id).filter(q=>q.from===peer.id||q.to===peer.id).map(q=>this.questions.view(peer,q.id)):[],
      ...(passiveNotice?{room_notice_pending:true}:{}),
      ...(promotionHold?{promotion_hold:promotionHold}:{}),...formation,...services};
  }
  private roomOutboundReason(room:Room,peer:Peer,now:number):RoomOutboundReason|undefined{
    if(room.paused)return 'room_paused';
    if(!this.enabled(peer.id))return 'disabled';
    if(peer.state==='paused')return 'member_paused';
    if(peer.state==='needsHuman')return 'awaiting_human';
    if(this.store.bindings.current(peer.id)?.transitioning)return 'context_changing';
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(!endpoint)return 'route_unverified';
    if(this.producersPaused||this.startupBlocked(peer.id)||this.profiles.blocks(peer)||hostingGate(this.store,peer)||
      this.memberLifecycle.isPreparing(peer.id)||this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isRetiring(peer.id)||
      this.takeoverPermissions.holdsDelivery(peer.id))return 'delivery_held';
    if(peer.host==='codex'){
      if(endpoint.daemon){
        if(daemonContextChanged(this.store,peer,endpoint))return 'context_changing';
        if(!daemonWakeAuthorized(this.store,room,peer))return 'next_pull';
      }else if(endpoint.mode==='embedded'&&this.config.compatibilityWake!=='notify')return 'next_pull';
    }
    const activity=this.runtimeHealth.recentRecipientDeliveryTurn(peer,endpoint,now);
    if(activity&&activity.kind!=='completed')return 'recipient_active';
  }
  private formationStatus(peer:Peer){
    const plan=this.roomFormation?.formation.status(peer);
    if(!plan)return{formation_plan:undefined,agy_enrollment:undefined};
    const {agy_enrollment,...formation_plan}=plan;
    return{formation_plan,agy_enrollment};
  }
  private handoffRoutes(){
    return this.codexCooperationMembers().flatMap(id=>{
      if(this.takeovers.get(id)||this.takeoverPermissions.holdsDelivery(id))return[];
      const route=this.memberLifecycle.ownedCodexRoute(id);
      return route&&this.enabled(id)?[route]:[];
    });
  }
  private async catchUpOwnedRoutes(ids:Iterable<string>,measure?:import('./startup-diagnostics.js').BrokerStartupDiagnostics['measure']):Promise<void>{
    const catchUp=(id:string):Promise<void>=>{
      const pending=this.startupCatchups.get(id);if(pending)return pending;
      if(!this.startupRoutes.claimCheck(id))return Promise.resolve();
      const work=(async()=>{
      await yieldToIo();if(this.producersPaused)return;
      const stage='handoff_catchup:'+id;
      try{
      const route=this.memberLifecycle.ownedCodexRoute(id);if(!route)return;
      const {peer,endpoint}=route;
      if(!this.adapters.codex.hasSubscription(peer,endpoint)){
        this.runtimeHealth.recordRuntimeProbeFailure(peer,endpoint);return;
      }
      let probed=false;
      await this.pumpStage('handoff_native_health:'+id,async()=>{
        try{await this.runtimeHealth.probeTurnHealth(peer,endpoint);probed=true;}
        catch(error){this.runtimeHealth.recordRuntimeProbeFailure(peer,endpoint);throw error;}
      });
      if(this.producersPaused)return;
      const reconciled=await this.reconcile(id);if(this.producersPaused||!probed||!reconciled)return;
      const current=this.memberLifecycle.ownedCodexRoute(id),health=peer.sessionId?this.health.get(endpoint.address,peer.sessionId):undefined;
      if(current?.peer.sessionId!==peer.sessionId||current.endpoint.epoch!==endpoint.epoch)return;
      this.turnEnds.native(peer,health);
      this.observeCodexImageFailure(peer,endpoint,health?.turnId);
      if(current?.peer.sessionId===peer.sessionId&&current?.endpoint.epoch===endpoint.epoch&&current.peer.state!=='paused'&&health){
        const state=health.state==='ready'?'ready':health.state==='needsHuman'?'needsHuman':health.state==='failed'?current.peer.state:'busy';
        if(current.peer.state!==state)this.store.updatePeer(id,{state});
        else if(health.state==='ready')this.recordCodexReady(current.peer,endpoint.address);
      }
      this.startupRoutes.finish(id);this.store.faults.recovered(stage);
      const pair=this.store.pairFor(id);if(pair)this.turnEnds.refresh(pair);
      }catch(error){if(!this.producersPaused)this.pumpFailed(stage,error);}
      finally{if(!this.producersPaused&&!this.memberLifecycle.ownedCodexRoute(id))this.startupRoutes.finish(id);}
      })().finally(()=>{if(this.startupCatchups.get(id)===work)this.startupCatchups.delete(id);});
      this.startupCatchups.set(id,work);return work;
    };
    await Promise.all([...ids].map(id=>measure?measure('route_catch_up',()=>catchUp(id),id):catchUp(id)));
  }
  async sealForHandoff({updateId,signal,commit}:CustodySeal):Promise<ParkedCustody>{
    if(this.producersPaused||this.handoff!==undefined)throw new BridgeError('handoff_busy','协调器当前不能开始交接。');

    this.handoff='room_draining';this.roomServices?.drain(true);
    let paused:ReturnType<CodexAdapter['pauseHandoff']>|undefined;
    const overflow=new AbortController();
    let rolledBack=false;
    const rollback=()=>{
      if(rolledBack||this.handoff!=='draining'&&this.handoff!=='room_draining')return;
      rolledBack=true;
      const schedulersPaused=this.handoff==='draining';
      this.handoff=undefined;if(!this.stopped)this.questions.resumeWaiters();
      this.roomServices?.drain(false);
      try{paused?.resume();}finally{
        if(schedulersPaused&&!this.stopped&&this.scheduling){
          const ids=new Set(this.handoffRoutes().map(route=>route.peer.id));
          this.background('handoff_rollback_catchup',()=>this.catchUpOwnedRoutes(ids));
          if(ids.size)this.lastReconcile=Date.now();
          this.armSchedulers(ids);
        }
      }
    };
    try{
      const verify=()=>{
        if(overflow.signal.aborted)throw new BridgeError('handoff_observations_busy','原生观察量超过暂存预算，已恢复旧协调器，待空闲后再试。');
        if(signal.aborted||this.stopped)throw new BridgeError('handoff_drain_interrupted','协调器已撤销排空。');
      };
      while(this.roomServices&&!this.roomServices.handoffReady()){verify();await delay(20);}
      verify();
      this.questions.pauseWaiters();
      this.handoff='draining';clearTimeout(this.timer);
      paused=this.adapters.codex.pauseHandoff(()=>{overflow.abort();rollback();});
      const waitSettled=async()=>{
        while(this.workPending||this.hookReceipts.size||paused!.pending()){verify();await delay(20);}
        verify();
      };
      await waitSettled();
      const routes=this.handoffRoutes();
      await this.adapters.codex.prepareHandoff(routes,AbortSignal.any([signal,overflow.signal]));
      await waitSettled();
      verify();commit();
      this.handoff='sealed';
      this.providerPauses.stop();
      let parked:ParkedCustody|undefined;
      try{
        for(const detach of this.detachObservers.splice(0))detach();
        this.store.applyRotation=this.store.applyContextEnd=this.store.onRotation=this.store.onContextEnd=this.store.onDeliveryObserved=this.store.onCooperationChange=this.store.onPeerReady=undefined;
        this.questions.markHandoff(this.runtime?.generation??String(process.pid),updateId);
        parked=this.adapters.codex.parkHandoff(routes);
        await this.modReads.close();
        await this.roomRuntime?.stop?.(false);
        return parked;
      }catch(error){parked?.close();throw error;}
      finally{
        this.stopped=true;
        try{this.store.seal();}
        finally{
          this.resources?.stop();this.runtimeHealth.abortNotices();this.hookIdentity?.close();
          this.daemons.close();this.adapters.claude.close();this.adapters.agy?.close();if(!parked)this.adapters.codex.close();
        }
      }
    }finally{rollback();}
  }
  async stop(releaseOwned=false,cause:PairLossCause|null={reason:'broker_shutdown'},nativeRetirementNotes?:import('../storage/process-retirements.js').NativeRetirementNote[]):Promise<string[]>{
    if(this.handoff==='sealed')return [];

    const retirementDeadline=nativeRetirementNotes===undefined?undefined:performance.now()+45000;
    this.hookIdentity?.close();for(const receipt of this.hookReceipts.values())clearTimeout(receipt.timer);this.hookReceipts.clear();
    this.resources?.stop();
    const notes:string[]=[];
    this.stopped=true;this.providerPauses.stop();this.startupRoutes.close();this.questions.stopWaiters();this.runtimeHealth.abortNotices();clearTimeout(this.timer);await this.modReads.close();
    try{await this.roomRuntime?.stop?.(releaseOwned);}catch(error){notes.push('房间宿主收尾未完成：'+describeError(error));}
    while(this.workPending)await delay(20);
    this.questions.recover();
    if(releaseOwned){
      for(const pair of this.store.pairs())this.store.unpair(pair.id,cause??undefined);
      const released=await this.memberLifecycle.releaseOwnedByMember(this.store.peers().filter(p=>p.owner==='nxbridge').map(p=>p.id),retirementDeadline);
      for(const {notes:memberNotes,nativeRetirement} of released){
        if(nativeRetirement&&memberNotes.length===1)nativeRetirementNotes?.push({...nativeRetirement,index:notes.length});
        notes.push(...memberNotes);
      }
      try{const note=await this.adapters.codex.releaseRuntime(this.store.peers().filter(peer=>(peer.owner==='user'||!!this.store.cooperationFor(peer.id))&&!(peer.host==='codex'&&peer.kind==='subagent')).flatMap(peer=>this.store.endpoints(peer.id)),undefined,[],{unassignedOnly:true});if(note)notes.push(note);}catch(error){notes.push('托管 App Server 回收未完成：'+describeError(error));}
    }
    this.daemons.close();this.adapters.codex.close();this.adapters.claude.close();this.adapters.agy?.close();return notes;
  }
  private actor(input:Actor):Peer {
    let peer=this.store.resolve(input);
    if(!peer)throw new BridgeError('unregistered','当前会话尚未登记。');
    if(peer.kind==='unknown')throw new BridgeError('unverified_identity','无法核验该线程是根会话、fork 还是子代理，请从原生 App Server 挂接或通过可信 hooks 登记。');
    const seen=new Set<string>();
    while(peer.kind==='subagent'){
      if(this.config.subagentSend==='deny')throw new BridgeError('subagent_denied','当前配置要求由主会话对外发信。');
      if(!peer.parentId||seen.has(peer.id))throw new BridgeError('unverified_parent','缺少可核验的子代理父链。');
      seen.add(peer.id);const parent:Peer|undefined=peer.rootPeerId?this.store.peer(peer.rootPeerId):this.store.find(peer.host,peer.parentId);if(!parent)throw new BridgeError('unverified_parent','父会话尚未通过宿主登记。');peer=parent;
    }
    if(!['root','fork'].includes(peer.kind))throw new BridgeError('unverified_parent','父链没有到达可核验的独立主会话。');
    return peer;
  }

  private partnerActor(input:Actor):Peer {
    if(input.host!=='codex')return this.actor(input);
    const peer=this.store.resolve(input);
    if(!peer)throw new BridgeError('unregistered','当前会话尚未登记。');
    if(peer.kind==='subagent')throw new BridgeError('subagent_denied','Codex 子代理只能向父代理汇报，由独立主会话与 Claude 搭档通信。');
    if(!['root','fork'].includes(peer.kind))throw new BridgeError('unverified_identity','尚未核验独立 Codex 主会话身份，不能调用搭档工具。');
    return peer;
  }
  private enabled(id:string):boolean{const peer=this.store.getPeer(id);return !!peer&&hostEnabled(this.config,peer.host)&&memberEnabled(this.store,peer);}
  private isForegroundOpen(peer:Peer):boolean{
    return Boolean(this.takeovers.get(peer.id)
      ||peer.host==='claude'&&claudeChild(this.home,peer.id)?.phase==='user'
      ||observedMemberFacts(this.store,peer).user_window==='here');
  }
  private isOperableBackgroundOpen(peer:Peer):boolean{
    if(peer.kind==='subagent'||peer.owner!=='nxbridge'||peer.host==='agy')return false;
    if(!this.enabled(peer.id)||this.isForegroundOpen(peer))return false;
    if(peer.host==='codex'&&this.store.endpoint(peer.id)?.daemon)return false;
    return true;
  }
  private offResult(peer:Peer){return !hostEnabled(this.config,peer.host)?hostOffResult(peer.host):memberOffResultFor(peer.enabled!==false&&peer.rootPeerId?this.store.getPeer(peer.rootPeerId)??peer:peer);}
  private requireEnabled(peer:Peer):void{requireHostEnabled(this.config,peer.host);requireMemberEnabled(this.store,peer);}
  private async restoreOwnedCodexIngress(input:RegisterInput,peers:Peer[]):Promise<void>{
    const source=input.endpoint;
    if(input.host!=='codex'||source.mode!=='embedded'||source.daemon||source.processKind==='foreground'||!source.pid||!source.procStart)return;
    const routes=peers.filter(peer=>peer.owner==='nxbridge'&&!this.store.bindings.current(peer.id)).flatMap(peer=>this.store.endpoints(peer.id).filter(endpoint=>{
      const native=endpoint.native??endpoint;
      if(endpoint.mode!=='app-server'||endpoint.daemon||!localCodexEndpoint(this.home,endpoint.address)||native.pid!==source.pid||native.procStart!==source.procStart)return false;
      const runtime=runtimeFor(this.home,{peerId:peer.id,endpoint:endpoint.address})?.value;
      return runtime?.kind==='owned'&&runtime.state==='ready'&&runtime.pid===source.pid&&runtime.procStart===source.procStart;
    }).map(endpoint=>({peer,endpoint})));
    if(!routes.length)return;
    if(routes.length!==1)throw new BridgeError('ambiguous_context','原生进程对应多个托管路由，未恢复观察端点。');
    const {peer,endpoint}=routes[0]!,membership=this.store.cooperationFor(peer.id);input.endpoint.processKind='app-server';
    if(endpoint.active&&!this.store.endpoints(peer.id).some(value=>value.active&&value.mode==='embedded'))return;
    if((await probeProcesses([{pid:source.pid,procStart:source.procStart}]))[0]!=='alive')throw new BridgeError('process_identity_unknown','托管进程代次未核验，未恢复观察端点。');
    this.requireEnabled(peer);
    const current=this.store.peer(peer.id),endpoints=this.store.endpoints(peer.id);
    const ownIngress=(value:Endpoint)=>value.mode==='embedded'&&value.processKind==='app-server'&&!value.daemon&&value.pid===source.pid&&value.procStart===source.procStart;
    if(this.stopped||current.owner!=='nxbridge'||current.sessionId!==input.sessionId||!this.store.membershipMatches(peer.id,membership)||this.store.bindings.current(peer.id)||endpoints.some(value=>value.active&&value.epoch!==endpoint.epoch&&!ownIngress(value)))throw new BridgeError('session_changed','托管路由或窗口已变化，未恢复观察端点。');
    this.store.transaction(()=>{

      for(const value of endpoints)if(value.active&&ownIngress(value))this.store.deactivate(peer.id,value.epoch);
      this.store.saveEndpoint({...endpoint,active:true,seenAt:Date.now()});
      this.store.updatePeer(peer.id,{...(current.state==='offline'?{state:'unknown' as const}:{}),launchFailure:undefined});
    });
  }
  private codexCooperationMembers():string[]{
    const groups=this.store.activeGroupMembers().filter(id=>this.store.getPeer(id)?.host==='codex');
    return [...this.store.pairs().filter(pair=>!pair.paused).map(pair=>pair.codex),...groups.filter(id=>!this.store.cooperationFor(id)?.paused)];
  }
  private scheduleDuplicateRetirement({records,states}:Awaited<ReturnType<typeof reconcileManagedRuntimeConflicts>>):void{
    if(this.producersPaused||this.handoff||this.duplicateRetirement||!states.size||!this.adapters.codex.retireIdleDuplicate)return;
    try{assertBrokerOwner(this.home);}catch{return;}
    const endpoints=this.store.endpoints();
    for(const id of new Set(records.flatMap(({value})=>value.peerId&&states.get(value.id)==='alive'?[value.peerId]:[]))){
      const peer=this.store.getPeer(id),membership=this.store.cooperationFor(id);
      if(!peer||!membership||membership.paused||!this.enabled(id))continue;
      const planned=planDuplicateCodexRetirement(peer,endpoints,records,states);
      const duplicate=planned?.duplicates.find(runtime=>this.store.faults.ready('duplicate_codex_runtime:'+runtime.id));
      if(!planned||!duplicate)continue;
      const {endpoint,keeper}=planned;
      const guard=()=>{
        assertBrokerOwner(this.home);
        const current=this.store.peer(id),all=this.store.endpoints(),bound=boundCodexRuntime(current,all,managedRuntimes(this.home));
        if(this.producersPaused||this.handoff||!this.enabled(id)||this.startupBlocked(id)||!this.store.membershipMatches(id,membership)||this.store.cooperationFor(id)?.paused
          ||current.sessionId!==peer.sessionId||current.owner!==peer.owner||bound?.keeper.id!==keeper.id||bound.endpoint.bindingEpoch!==endpoint.bindingEpoch||!codexRuntimeEndpoint(bound.endpoint,endpoint,'route')
          ||all.some(value=>referencesCodexDuplicate(value,duplicate))||this.store.bindings.current(id)?.transitioning||this.takeovers.get(id)
          ||hostingGate(this.store,current)||this.takeoverPermissions.blocksControl(id)||this.profiles.blocks(current)||this.store.setting('managedSessionConflict:'+id)
          ||this.memberLifecycle.isPreparing(id)||this.memberLifecycle.isRestarting(id)||this.memberLifecycle.isRetiring(id)||this.memberLifecycle.codexRecycle.fenced(id)
          ||this.codexDirect.pending(id)||this.codexDirect.status(id)?.attempts.length||this.codexDirect.status(id)?.continuation?.uncertain
          ||this.codexWakeWork.has(id)||this.codexWake.inFlight(id)||this.codexWake.pending(id)?.attempts||this.store.partnerRestartUnsettled(membership.id,id)
          ||this.store.questions(true).some(question=>question.from===id||question.to===id))
          throw new RuntimeRecoveryHold('runtime_duplicate_in_use','成员的原端点、归属或未结算工作仍需核验，已保留重复后台。');
      };
      const work=this.pumpStage('duplicate_codex_runtime:'+duplicate.id,async()=>{
        guard();
        await this.adapters.codex.retireIdleDuplicate(peer.cwd,keeper,duplicate,guard);
        await reconcileManagedRuntimeConflicts(this.home,{id:duplicate.id},{probeAll:true,validate:()=>assertBrokerOwner(this.home)});
      }).finally(()=>{if(this.duplicateRetirement===work)this.duplicateRetirement=undefined;});
      this.duplicateRetirement=work;
      void this.runtimeHealth.trackHealth(work);
      return;
    }
  }
  private async restoreOwnedCodexRoutes():Promise<void>{
    if(this.producersPaused)return;
    await Promise.allSettled(this.codexCooperationMembers().map(id=>this.pumpStage('restore_route:'+id,async()=>{
      const peer=this.store.peer(id);
      if(this.startupBlocked(peer.id))return;
      if(hostingGate(this.store,peer))return;
      if(!this.enabled(peer.id)||peer.owner!=='nxbridge'||!peer.sessionId||this.store.bindings.current(peer.id)||['paused','needsHuman'].includes(peer.state)||this.memberLifecycle.isRetiring(peer.id)||this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isPreparing(peer.id)||this.store.setting('managedSessionConflict:'+peer.id)||this.memberLifecycle.retryPending(peer.id))return;
      const endpoints=this.store.endpoints(peer.id);
      if(endpoints.some(value=>value.active&&value.mode==='app-server'&&this.adapters.codex.hasSubscription(peer,value))&&!endpoints.some(value=>value.active&&value.mode==='embedded'))return;

      const membership=this.store.cooperationFor(peer.id);
      if(!(membership?.kind==='room'?roomWakeWork(this.store,this.store.rooms.pendingGroupActivity(peer.id),this.config).length:this.store.pendingCount(peer.id)))return;
      try{
        const runtime=runtimeFor(this.home,{peerId:peer.id})?.value;
        if(runtime?.kind!=='owned'||runtime.state!=='ready'||!runtime.pid||!runtime.procStart||!endpoints.some(value=>value.mode==='app-server'&&!value.daemon&&value.address===runtime.endpoint))return;

        await this.restoreOwnedCodexIngress({host:'codex',sessionId:peer.sessionId,cwd:peer.cwd,endpoint:{mode:'embedded',address:'',epoch:'owned-observer',pid:runtime.pid,procStart:runtime.procStart,processKind:'app-server'}},[peer]);
        const restored=this.store.endpoint(peer.id);
        if(restored?.mode==='app-server'&&restored.address===runtime.endpoint)await this.adapters.codex.attach(this.store.peer(peer.id),restored);
      }catch(error){if(isCodexIdentityError(error))return;this.memberLifecycle.delayRetry(peer.id,30000);this.store.event('codex.route.restore.failed',{peerId:peer.id,error:describeError(error)});}
    })));
  }
  private disabledRegistration(input:RegisterInput):Peer|undefined{
    const native=input.endpoint.native??input.endpoint;
    const exact=this.store.peers().filter(peer=>peer.host===input.host&&this.store.endpoints(peer.id).some(endpoint=>{const saved=endpoint.native??endpoint;return saved.pid===native.pid&&saved.procStart===native.procStart&&(!(endpoint.daemon||endpoint.processKind==='app-server'||endpoint.mode==='app-server')||peer.sessionId===input.sessionId||peer.sessionId===input.parentId);}));
    if(exact.some(peer=>this.enabled(peer.id)))return;
    const peer=this.store.peers().find(peer=>peer.host===input.host&&!this.enabled(peer.id)&&(peer.sessionId===input.sessionId||peer.sessionId===input.parentId||this.store.endpoints(peer.id).some(endpoint=>{
      const native=endpoint.native??endpoint;return !endpoint.daemon&&endpoint.mode!=='app-server'&&endpoint.processKind!=='app-server'&&native.pid===input.endpoint.pid&&native.procStart===input.endpoint.procStart;
    })));
    if(!peer)return;const binding=this.store.bindings.current(peer.id);return{...peer,enabled:false,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  }
  private switchMember(peer:Peer,enabled:boolean,isSelf=false){
    if(enabled)requireHostEnabled(this.config,peer.host);
    if(this.memberLifecycle.isRetiring(peer.id))throw new BridgeError('peer_releasing','成员正在释放，无法切换，请等待释放完成。');
    if(peer.enabled!==enabled)this.store.updatePeer(peer.id,{enabled});
    writeMemberControls(this.home,this.store);
    const endpoint=this.runtimeEndpoint(peer.id),pair=this.store.pairFor(peer.id),membership=this.store.cooperationFor(peer.id);
    this.adapters[peer.host].setEnabled?.(peer,endpoint,enabled,!enabled&&!this.store.endpoints().some(value=>value.peerId!==peer.id&&value.active&&value.address===endpoint?.address));
    if(!enabled){
      this.wakeSignals.consumed(peer.id);this.codexWake.clear(peer.id);this.subagentCompletions.started(peer,true);this.identityConflicts.delete(peer.id);
      if(pair)for(const id of pairMemberIds(pair))for(const notice of this.deliveryHealth.peek(pair.id,id))this.deliveryHealth.cancel(pair.id,id,notice.id);
    }else{
      if(peer.host==='agy')this.roomServices?.agy.resumeDelivery(peer.id);
      else this.providerPauses.rearm(peer);
      this.memberLifecycle.clearRetryDelay(peer.id);queueMicrotask(()=>void this.pump());
    }
    this.store.event('member.switch',{peerId:peer.id,enabled});
    const who=`${hostLabel(peer.host)}「${peer.name}」`;
    const message=isSelf
      ?(enabled?'此窗口的 nxbridge 已开启；后续安全投递会继续。':'此窗口的 nxbridge 已关闭；窗口和协作关系保留，已有消息保持原状，不会启动替代窗口。')
      :(enabled?`${who}的 nxbridge 已开启，会继续给它投递消息。`:`${who}的 nxbridge 已关闭；窗口和协作关系保留，已有消息保持原状，不会启动替代窗口。`);
    return{member_id:peer.id,host:peer.host,enabled,paired:!!membership,message};
  }
  private pairedSender(actor:Actor,existingOnly=false){
    if(this.stopped)throw new BridgeError('pair_changing','协调器正在关闭，请稍后重试。');
    const sender=this.partnerActor(actor);
    this.requireEnabled(sender);
    if(this.changingMembers.has(sender.id))throw new BridgeError('pair_changing','本窗口的配对正在切换，请等待释放完成后重试。');
    if(this.memberLifecycle.isRetiring(sender.id))throw new BridgeError('peer_releasing','当前会话正在解除配对并释放后台进程，请等待操作结束。');
    let pair=this.store.pairFor(sender.id);
    if(!pair){
      if(this.store.cooperationFor(sender.id)?.kind==='room')throw new BridgeError('room_client_required','当前成员已在多人房间中，请使用支持房间路由的入口。');
      if(existingOnly)throw new BridgeError('starting','协调器正在恢复，请稍后再选择或创建搭档。');
      this.requireLegacyAdmission([sender]);
      if(pairLoss(this.store,sender))throw new BridgeError('pair_lost','原配对已解除；请恢复原搭档或明确选择新搭档，未自动创建。');
      this.selectionResolver.assertCandidateInventory(sender);
      const candidates=this.selectionResolver.pairingCandidates(sender);
      if(candidates.length)throw new BridgeError('selection_required','同项目存在已打开的未配对窗口，需要用户明确选择。');
      if(candidates.length===0&&this.config.implicit==='never')throw new BridgeError('partner_missing','没有对方会话，且隐式创建已关闭。');
      if(candidates.length===0){this.requireIndependentBackground();assertLaunchPreconditions(selectHostLaunch(otherHost(sender.host),this.config,{home:this.home,cwd:sender.cwd}));}
      const target=candidates[0]??this.store.placeholder(otherHost(sender.host),sender.cwd);
      if(this.memberLifecycle.isRetiring(target.id))throw new BridgeError('peer_releasing','候选搭档正在释放，未重新绑定。请等待操作结束。');
      pair=this.store.pair(sender.host==='claude'?sender.id:target.id,sender.host==='codex'?sender.id:target.id);
    }
    this.requireEnabled(this.store.peer(partnerOf(pair,sender.id)));return{sender,pair};
  }
  private requireLegacyAdmission(peers:readonly Peer[],actor?:Actor,selection?:string,operation:RelationshipOperation={kind:'establish'}):void{
    for(const peer of peers)this.windowRecovery.assertRelationship(peer,operation);
    if(!this.roomFormation)return;
    const resumed=actor&&selection?this.store.selections.submittedPartner(actor,selection,this.config):undefined;
    for(const peer of peers){
      const hosts=peers.length===1?[otherHost(peer.host)]:peers.filter(member=>member.id!==peer.id).map(member=>member.host);
      const hold=this.roomFormation.formation.outsideHold(peer,hosts,false,resumed&&{host:resumed.target.host,draftCreatedAt:resumed.draftCreatedAt},
        operation.kind==='repair'&&peer.id===operation.repair.current_member);
      if(hold)throw hold;
    }
  }
  private async rosterAttachment(change:RoomRosterChange,actor?:Actor):Promise<RelationshipOperation>{
    if(change.action!=='create')return{kind:'restore'};
    const peers=change.peerIds.map(id=>this.store.peer(id));
    if(peers.some(peer=>this.store.cooperationFor(peer.id)))return{kind:'restore'};
    const sources=actor?peers.filter(peer=>peer.id===this.actor(actor).id):peers.filter(peer=>this.windowRecovery.blocksAutomaticRelationship(peer));
    if(sources.length!==1)return{kind:'restore'};
    const operation=await this.windowRecovery.attachment(sources,peers.filter(peer=>peer.id!==sources[0]!.id));
    return operation.kind==='attach'?operation:{kind:'restore'};
  }
  private continuationStatus(peer:Peer,windowRecovery?:ReturnType<WindowRecovery['status']>){
    const repair=this.windowRecovery.continuationRepair(peer.id);
    if(repair){
      const {repair_command,previous_member,current_member,original_partner}=repair;
      return{member_id:current_member,owner:'user' as const,code:'continuation_pair_conflict',repair_command,previous_member,current_member,original_partner,...continuationRepairText(repair)};
    }
    if(windowRecovery?.state==='needs_choice')return{member_id:peer.id,owner:'user' as const,code:'lineage_choice',
      zh:formationHoldText('lineage_choice','zh')+'。',en:formationHoldText('lineage_choice','en')};
  }
  private requireIndependentBackground():void{
    if(process.platform==='win32'&&this.runtime&&!this.runtime.windowsIndependent)throw new BridgeError('bootstrap_required','要启动独立后台搭档，请在普通 PowerShell 窗口运行一次 nxbridge bootstrap，完成后重新发送消息。');
  }
  private async pairCode(actor:Actor,code:string):Promise<unknown>{
    const target=this.actor(actor),binding=this.store.bindings.validate(actor),requester=this.store.selections.codeRequester(code);this.requireEnabled(target);this.requireEnabled(requester.peer);
    if(this.memberLifecycle.isRetiring(target.id)||this.memberLifecycle.isRetiring(requester.peer.id))throw new BridgeError('peer_releasing','所选成员仍在回收，配对没有改变。');
    if(!binding||target.kind==='subagent'||actor.via)throw new BridgeError('unverified_identity','配对码只接受已核验的原生主窗口输入。');
    if(this.store.cooperationFor(target.id))throw new BridgeError('target_paired','这个窗口已有搭档，配对没有改变。');
    const operation=requester.manual?await this.windowRecovery.attachment([requester.peer],[target]):{kind:'establish' as const};
    const [sourceState,targetState]=await probeProcesses([requester.binding,binding],10000);
    if(sourceState!=='alive')throw new BridgeError('requester_changed','发起配对的窗口已关闭或无法核验，配对没有改变。');
    if(targetState!=='alive')throw new BridgeError('unverified_identity','当前原生窗口身份无法核验，配对没有改变。');
    const peers=[this.actor(actor),this.store.peer(requester.peer.id)];
    this.requireLegacyAdmission(peers,undefined,undefined,operation);
    const previous=this.store.pairFor(requester.peer.id),result=this.store.selections.commitCode(actor,code,intent=>this.selectionSend(intent),requester.selectionId);
    await this.finalizeSelection(requester.peer,previous);
    const pair=this.store.pairFor(target.id),permission=pair?permissionGuidance(this.store.peer(pair.codex),this.store.peer(pair.claude),this.store.endpoint(pair.claude)):undefined;
    return{...(await this.selectionDelivery(result,target) as object),requester_name:requester.peer.name,requester_host:requester.peer.host,...(permission?{permission_guidance:permission}:{})};
  }
  private async finalizeSelection(sender:Peer,previous:Pair|undefined):Promise<void>{
    this.deletedSessions.bootstrapSelected(sender);
    this.retireImplicitPartner(sender);
    const pair=this.store.pairFor(sender.id);
    if(previous&&previous.id!==pair?.id){
      for(const id of pairMemberIds(previous))this.questions.cancelPeer(id);
      const current=pair?pairMemberIds(pair):[];
      const release=this.memberLifecycle.queueRetirements(pairMemberIds(previous).filter(id=>!current.includes(id)));this.background('retirements',()=>this.memberLifecycle.releaseOwned(release));
    }
    if(pair)for(const id of pairMemberIds(pair)){const target=this.store.peer(id);if(target.owner==='nxbridge'&&(!target.sessionId||!this.memberLifecycle.ownedClaudeLaunchReady(target)))try{await this.memberLifecycle.prepare(target);}catch(error){this.store.event('pair.partner.start.failed',{peerId:id,error:describeError(error)});}}
    queueMicrotask(()=>void this.pump());
  }
  private selectionSend(intent:SendIntent,wake=true,selectedPair?:Pair):unknown{
    this.deletedSessions.bootstrapSelected(this.actor(intent.actor));

    return selectedPair?this.acceptMessage(this.partnerActor(intent.actor),selectedPair,intent,wake):this.send(intent,wake);
  }
  private async selectionDelivery(result:unknown,target:Peer):Promise<unknown>{
    if(this.deletedSessions.pendingCreation(target.id)){

      const message='partner selected but its session start is unconfirmed: launch sent, identity not verified yet; pairing kept, no second create. wait for it to register (nxbridge status); if it never does, tell user (they may unpair or choose another).';
      return{...result as object,status:'launch_precondition',launch_precondition:{code:'session_unverified',message,member_id:target.id},message};
    }
    const failure=this.store.peer(target.id).launchFailure;
    if(failure)return{...result as object,status:'launch_precondition',launch_precondition:{code:failure.code??'launch_pending',message:failure.message},message:failure.message+((result as {message_id?:string}).message_id?' 原消息已保存；完成前置条件后重试同一配对选择即可，不要重发任务。':' 配对已保留；完成前置条件后可继续使用原会话。')};
    const endpoint=this.store.endpoint(target.id);if(!endpoint?.daemon)return result;
    await this.daemons.wakeReady(target,endpoint);
    const guidance=this.runtimeHealth.deliveryGuidance(this.store.peer(target.id)),updated={...(result as Record<string,unknown>),...guidance,message:'paired w/ '+target.name+(guidance.delivery_wait?'; '+guidance.delivery_wait.message:'; queued for bounded daemon delivery; receipt still required')};
    if(!guidance.delivery_wait)delete updated.delivery_wait;return updated;
  }
  private implicitLaunchHeld(sender:Peer,forming=false):boolean{
    if(!forming&&formationLaunchPending(this.store,sender.id,otherHost(sender.host)))return true;
    const existing=implicitPartnerWork(this.store,sender.id);
    if(!existing)return false;
    const {reservation,target,retiring,awaitingIdentity}=existing;
    if(target?.sessionId&&this.store.cooperationFor(target.id))return false;
    return retiring||awaitingIdentity||this.memberLifecycle.isPreparing(reservation.peerId)||
      !!target?.sessionId&&(forming||reservation.sessionId!==sender.sessionId);
  }
  private retireImplicitPartner(sender:Peer,expected?:string):void{
    const intent=implicitPartner(this.store,sender.id);
    if(!intent||intent.sessionId!==sender.sessionId||expected&&intent.peerId!==expected)return;
    const target=this.store.getPeer(intent.peerId);
    if(!target){
      if(!implicitPartnerMayHaveStarted(intent))clearImplicitPartner(this.store,sender.id,intent);
      return;
    }
    if(target.owner!=='nxbridge'||this.store.cooperationFor(target.id)){
      if(target.sessionId)clearImplicitPartner(this.store,sender.id,intent);
      return;
    }

    if((this.memberLifecycle.retirements()[target.id]?.nextAt??0)>Date.now())return;
    const release=this.memberLifecycle.queueRetirements([target.id]);
    this.background('implicit-retirement:'+target.id,()=>this.memberLifecycle.releaseOwned(release));
  }
  private async afterSelectionCommit(receipt:unknown,work:()=>Promise<unknown>):Promise<unknown>{
    try{return await work();}
    catch(error){
      const messageId=selectionMessageId(receipt);
      if(!messageId)throw error;
      const fallback=this.committedSendFallback(messageId,'pair',error),saved=receipt as {status?:string};
      return{...saved,...fallback,status:saved.status??fallback.status};
    }
  }
  private async applySelection(raw:unknown):Promise<unknown>{
    const p=z.object({actor:actorSchema,selection_id:text,key:text.optional(),action:z.enum(['choose','create','cancel','unpair','adopt','wait']).optional(),...codexProfileSchema.shape}).parse(raw);
    if(hasProfile(p)&&p.action!=='create')throw new BridgeError('invalid_arguments','模型、推理强度和服务档位只能在新建后台搭档（action=create）时指定；要改当前的后台搭档，用 partner_profile。');
    const root=this.actor(p.actor);if(!['root','fork'].includes(root.kind)||p.actor.via)throw new BridgeError('subagent_denied','搭档选择只能由当前原生主窗口提交。');
    const cooperation=this.store.cooperationFor(root.id);
    const lineageControl=this.store.selections.lineageControl(p.actor,p.selection_id,p.action);
    if(cooperation?.kind==='room'&&!lineageControl)throw pairOnlyRoomError(cooperation.id,root.id,true);
    if(p.serviceTier!==undefined&&root.host!=='claude')throw new BridgeError('invalid_arguments','service_tier 只能用于新建 Codex 后台搭档。');
    const view=this.store.selections.view(p.actor,p.selection_id,this.config) as {status:string;reason?:string;hosting_action?:string;candidates?:{key:string;member_id:string;former_partner?:true;continuation_of?:string}[]};
    if(lineageControl)return this.store.selections.commit(p.actor,p,this.config,intent=>this.selectionSend(intent,false));
    if(view.candidates?.some(candidate=>candidate.key===p.key&&candidate.former_partner))await this.refreshDeletedHistory(root);
    if(view.reason==='pair_lost'&&['cancel','wait','unpair'].includes(p.action??'')){
      const loss=pairLoss(this.store,root);if(loss?.reason==='session_deleted')this.store.setSetting(pairLossKey(root.id),{...loss,replacement_suppressed:true});
    }
    if(view.reason==='hosting'&&['adopt','wait'].includes(p.action??'')||view.hosting_action){
      if(view.hosting_action&&this.store.selections.hostingApplied(p.selection_id))return view;
      const result=this.store.selections.commit(p.actor,p,this.config,intent=>this.selectionSend(intent,false)) as {hosting_action:string},pair=this.store.pairFor(root.id);if(!pair)throw new BridgeError('selection_expired','原配对已经改变。');
      const target=this.store.peer(pair.codex);
      try{const applied=result.hosting_action==='adopt'?await this.transfers.adopt(target):target.owner==='nxbridge'?await this.transfers.release(target):await this.transfers.wait(target);const {error:_error,...choice}=result as typeof result&{error?:unknown};queueMicrotask(()=>void this.pump());return this.store.selections.hostingResult(p.actor,p.selection_id,{...choice,...applied as object},true);}
      catch(error){return this.store.selections.hostingResult(p.actor,p.selection_id,{...result,hosting:this.hostingStatus(this.store.peer(target.id)),error:{code:(error as BridgeError).code,message:describeError(error)}});}
    }
    if(this.store.selections.committed(p.actor,p.selection_id))return this.afterSelectionCommit(view,async()=>{
      const sender=this.actor(p.actor),pair=this.store.pairFor(sender.id);
      if(pair)await this.finalizeSelection(sender,pair);
      return pair?{...await this.selectionDelivery(view,this.store.peer(partnerOf(pair,sender.id))) as object,selection_id:p.selection_id}:view;
    });
    if(view.status==='selection_declined'||view.status==='unpaired')return view;
    if(view.status==='lineage_held'&&p.action!=='cancel')throw new BridgeError('lineage_unverified',LINEAGE_DRAFT_HELD);
    if(view.reason==='lineage_unverified'||view.reason==='lineage_choice')
      throw new BridgeError('lineage_choice','这个窗口之前的搭档状态无法确认，请用 nxbridge pair 选择要配对的窗口。');
    const admit=(operation:RelationshipOperation,target?:Peer)=>this.requireLegacyAdmission([this.actor(p.actor),...(target?[this.store.peer(target.id)]:[])],undefined,undefined,operation);
    const recoveryChoice=this.store.selections.recoveryChoice(p.actor,p.selection_id);
    if(p.action==='create'){
      this.requireIndependentBackground();
      const host=otherHost(root.host);
      requireHostEnabled(this.config,host);
      profileDefaults(this.home,this.config,host,codexProfileSchema.parse(p));
    }
    let target:Peer|undefined,continuation=false;
    if(!p.action||p.action==='choose'){
      const candidate=view.candidates?.find(c=>c.key===p.key);
      if(!candidate)throw new BridgeError('selection_expired','候选标识无效，请重新选择。');
      continuation=!!candidate.continuation_of;
      const peer=this.store.getPeer(candidate.member_id);if(!peer)throw new BridgeError('selection_expired','候选窗口已消失，请刷新候选。');this.requireEnabled(peer);
      target=peer;
      if(this.memberLifecycle.isRetiring(peer.id))throw new BridgeError('peer_releasing','所选成员仍在回收，配对没有改变。');
      if(candidate.former_partner){
        return this.changePair(async()=>{
          if(peer.owner==='nxbridge')await this.memberLifecycle.assertNoLiveSessionHolder(peer);
          const loss=pairLoss(this.store,root),home=partnerConfigHome(this.store,peer,loss?.partner_id===peer.id?loss.partner_config_home:undefined);
          await verifyOwnedPartnerHistories(this.store,[peer],home?new Map([[peer.id,home]]):undefined);
          admit({kind:'restore'},peer);
          const sender=this.actor(p.actor),previous=this.store.pairFor(sender.id),result=this.store.selections.commit(p.actor,p,this.config,intent=>this.selectionSend(intent,false,this.store.pairFor(sender.id)!));
          return this.afterSelectionCommit(result,async()=>{
            await this.resumeRestoredPair(this.store.pairFor(peer.id)!,home?new Map([[peer.id,home]]):undefined);
            await this.finalizeSelection(sender,previous);
            return this.selectionDelivery(result,peer);
          });
        },this.store.pairFor(root.id)?.id,[root.id,peer.id]);
      }
      if(!recoveryChoice&&!await this.selectionResolver.probeCandidate(peer)){
        throw new BridgeError('selection_expired','候选窗口已关闭或当前无法核验，请刷新候选。');
      }
    }
    let recoveryOperation:RelationshipOperation|undefined;
    if(recoveryChoice&&(p.action==='create'||target)){
      recoveryOperation=await this.windowRecovery.confirmRecoveryChoice(this.actor(p.actor),recoveryChoice,target?[target]:[]);
    }else if(!continuation&&(p.action==='create'||p.action==='choose'||!p.action)){
      const manual=target&&this.store.selections.manualAttachment(p.actor,p.selection_id);
      const operation=manual?await this.windowRecovery.attachment([this.actor(p.actor)],[target!]):{kind:'establish' as const};
      admit(operation,target);
    }
    const sender=this.actor(p.actor),previous=this.store.pairFor(sender.id),result=this.store.selections.commit(p.actor,p,this.config,
      intent=>recoveryOperation?this.acceptRecoveredDraft(intent):this.selectionSend(intent,false),
      members=>this.requireLegacyAdmission(members,undefined,undefined,{kind:'inspect'}),
      recoveryOperation&&(members=>{
        for(const member of members)this.requireEnabled(member);
        if(p.action==='create')requireHostEnabled(this.config,otherHost(sender.host));
        this.requireLegacyAdmission(members,undefined,undefined,recoveryOperation);
      }));
    return this.afterSelectionCommit(result,async()=>{
      const selectedPair=this.store.pairFor(sender.id);
      if(p.action==='create'&&hasProfile(p)&&selectedPair)this.profiles.set(this.store.peer(partnerOf(selectedPair,sender.id)),codexProfileSchema.parse(p));
      const adopted=view.candidates?.find(candidate=>candidate.key===p.key)?.continuation_of,lease=adopted?this.takeovers.get(adopted):undefined;
      if(adopted&&lease?.adopted)await this.memberLifecycle.returnTakeover(adopted,lease.id);
      await this.finalizeSelection(sender,previous);
      const pair=this.store.pairFor(sender.id);
      return pair?{...await this.selectionDelivery(result,this.store.peer(partnerOf(pair,sender.id))) as object,selection_id:p.selection_id}:result;
    });
  }
  private async resumeRestoredPair(pair:Pair,homes?:ReadonlyMap<string,string>):Promise<void>{

    this.memberLifecycle.cancelRetirements(pairMemberIds(pair));
    for(const id of pairMemberIds(pair)){
      const peer=this.store.peer(id);if(peer.owner!=='nxbridge')continue;
      const saved=this.store.setting<StoredLaunchProof>('managedLaunchProof:'+id);
      const home=partnerConfigHome(this.store,peer,homes?.get(id));
      if(home)this.store.setSetting('managedLaunchProof:'+id,{...(saved?.sessionId===peer.sessionId?saved:{}),sessionId:peer.sessionId!,configHome:home,...(saved?.nativeLaunchId&&saved.sessionId===peer.sessionId?{restorePairId:pair.id}:{})});
      try{await this.memberLifecycle.prepare(peer);}
      catch(error){
        if(error instanceof RuntimeRecoveryHold)continue;

        if(!this.store.peer(id).launchFailure)this.store.updatePeer(id,{launchFailure:{at:Date.now(),...(error instanceof BridgeError?{code:error.code}:{}),message:describeError(error).slice(0,1200)}});
        this.store.event('pair.partner.start.failed',{peerId:id,error:describeError(error)});
      }
    }
    queueMicrotask(()=>void this.pump());
  }
  private async refreshDeletedHistory(peer:Peer):Promise<void>{
    const loss=pairLoss(this.store,peer);if(loss?.reason!=='session_deleted')return;
    const partner=this.store.getPeer(loss.partner_id);if(!partner||partner.sessionId!==loss.partner_session_id)return;
    const endpoint=this.runtimeEndpoint(partner.id);
    if(endpoint)await verifySessionHistory(this.store,partner,endpoint,{fresh:true});
  }
  private async restoreLostPair(id:string):Promise<unknown>{
    const pair=this.store.pairById(id);if(!pair)throw new BridgeError('pair_restore_unavailable','原配对不存在。');
    for(const member of pairMemberIds(pair))this.windowRecovery.assertCurrentRelationship(this.store.peer(member));
    if(!pair.archived){
      let result:unknown={restored:true,pair_id:id};
      for(const member of pairMemberIds(pair)){const peer=this.store.peer(member);if(peer.owner==='nxbridge')result=await this.selectionDelivery(result,peer);}return result;
    }
    const members=pairMemberIds(pair).map(id=>this.store.peer(id));
    const homes=new Map(members.flatMap(member=>{const loss=pairLoss(this.store,member);return loss?.partner_config_home?[[loss.partner_id,loss.partner_config_home] as const]:[];}));
    for(const member of members)this.requireEnabled(member);
    for(const member of members)await this.refreshDeletedHistory(member);
    await verifyOwnedPartnerHistories(this.store,members,homes);
    if(members.some(peer=>this.store.cooperationFor(peer.id)))throw new BridgeError('pair_exists','原成员已有其他搭档，不能恢复旧配对。');
    for(const peer of members){
      if(this.memberLifecycle.isRetiring(peer.id))throw new BridgeError('peer_releasing','原成员仍在回收，请稍后恢复。');
      const loss=pairLossView(this.store,peer,this.config,true);
      if(!loss&&members.some(member=>{const recovered=pairLossView(this.store,member,this.config,true);return recovered?.pair_id===id&&recovered.reason==='session_deleted'&&recovered.deleted_member_id===peer.id&&recovered.restore_state==='resumable';}))continue;
      if(!loss){
        if(members.some(member=>member.owner==='nxbridge')&&(peer.owner==='user'||restorableOwnedPartner(this.store,peer,partnerConfigHome(this.store,peer,homes.get(peer.id)),true)))continue;
      }else if(loss.pair_id===id&&loss.restore_state!=='gone'&&(this.store.peer(loss.partner_id).owner==='user'||restorableOwnedPartner(this.store,this.store.peer(loss.partner_id),partnerConfigHome(this.store,this.store.peer(loss.partner_id),homes.get(loss.partner_id)),true)))continue;
      throw new BridgeError('pair_restore_unavailable','原会话历史缺失或已切换，未恢复，也未创建新搭档。');
    }
    return this.changePair(async()=>{
      for(const peer of members)if(peer.owner==='nxbridge')await this.memberLifecycle.assertNoLiveSessionHolder(peer);
      for(const peer of members)if(peer.owner==='nxbridge'&&!restorableOwnedPartner(this.store,this.store.peer(peer.id),partnerConfigHome(this.store,this.store.peer(peer.id),homes.get(peer.id)),true))throw new BridgeError('pair_restore_unavailable','原会话历史或配对状态已改变，未恢复配对。');
      const current=members.map(member=>this.store.peer(member.id));
      for(const peer of current)this.windowRecovery.assertCurrentRelationship(peer);
      this.requireLegacyAdmission(current,undefined,undefined,{kind:'restore'});
      const restored=this.store.restorePair(id);authorizeDaemonWake(this.store,restored,'terminal');await this.resumeRestoredPair(restored,homes);
      let result:unknown={restored:true,pair_id:id,claude:pair.claude,codex:pair.codex,sessions:members.map(peer=>({member_id:peer.id,session_id:peer.sessionId}))};
      for(const peer of members)if(peer.owner==='nxbridge')result=await this.selectionDelivery(result,peer);return result;
    },id,pairMemberIds(pair));
  }
  private async restoreHostingPair(pair:Pair):Promise<void>{
    const ids=pairMemberIds(pair);
    await this.changePair(async()=>{
      const members=ids.map(id=>this.store.peer(id));
      for(const peer of members)this.windowRecovery.assertCurrentRelationship(peer);
      for(const peer of members){
        await this.refreshDeletedHistory(peer);
        const loss=pairLossView(this.store,peer,this.config,true);
        if(loss?.reason==='session_deleted'&&loss.restore_state!=='resumable')
          throw new BridgeError('pair_restore_unavailable','原会话历史仍然缺失，未恢复托管配对。');
        if(peer.owner==='nxbridge')await this.memberLifecycle.assertNoLiveSessionHolder(peer);
      }
      const current=ids.map(id=>this.store.peer(id));
      for(const peer of current){
        this.requireEnabled(peer);
        if(this.memberLifecycle.isRetiring(peer.id))throw new BridgeError('peer_releasing','原成员仍在回收，请稍后恢复。');
      }
      if(current.some((peer,index)=>peer.sessionId!==members[index]?.sessionId||peer.owner!==members[index]?.owner))
        throw new BridgeError('pair_restore_unavailable','原会话历史或配对状态已改变，未恢复配对。');
      for(const peer of current)this.windowRecovery.assertCurrentRelationship(peer);
      this.requireLegacyAdmission(current,undefined,undefined,{kind:'restore'});
      this.store.restorePair(pair.id);
    },pair.id,ids);
  }
  private configurationSession(actor:Actor):ConfigurationSession{
    const peer=this.actor(actor);
    if(peer.sessionId!==actor.sessionId||actor.via)throw new BridgeError('subagent_denied','配置入口只接受当前独立根会话。');
    const endpoint=this.store.endpoint(peer.id);
    const native=this.configurationWindows.get(peer.id),runtime=endpoint?.pid&&endpoint.procStart?endpoint:native?.epoch===endpoint?.epoch?native:undefined;
    if(!endpoint?.active||!runtime?.pid||!runtime.procStart)throw new BridgeError('config_context_unverified','尚未核验当前宿主进程，请重新加载插件后再试。');
    return{host:actor.host,sessionId:actor.sessionId,memberId:peer.id,window:`${runtime.pid}:${runtime.procStart}`,name:peer.name,cwd:peer.cwd};
  }
  private applyConfiguration(force=true):boolean{
    const latest=loadBridgeConfig(this.home);

    if(!force&&isDeepStrictEqual(latest,this.config))return false;
    syncFrozenProfiles(this.home,latest);
    for(const key of Object.keys(this.config))delete(this.config as unknown as Record<string,unknown>)[key];
    Object.assign(this.config,latest);this.memberLifecycle.launchInputsChanged();
    this.profiles.syncConfiguration();
    this.roomServices?.agy.launchInputsChanged();
    queueMicrotask(()=>{if(!this.stopped)void this.pump();});
    return true;
  }
  private syncPartnerProfile(id:string):Promise<void>{return this.profileCoordination.synchronize(id);}
  private async partnerProfile(raw:unknown):Promise<unknown>{
    const p=memberControlTargetSchema.extend({host:host.optional(),action:partnerProfileAction,change_id:z.string().uuid().optional(),...codexProfileSchema.shape}).parse(raw);
    const caller=p.actor?this.partnerActor(p.actor):undefined;
    if(p.actor?.via)throw new BridgeError('subagent_denied','只有主会话能修改搭档的模型和推理强度。');
    const membership=caller&&this.store.cooperationFor(caller.id);
    if(caller&&(p.pair_id&&p.pair_id!==membership?.id||p.session_id&&p.session_id!==caller.sessionId||
      p.native||p.target_member_id&&p.peer_id&&p.target_member_id!==p.peer_id))
      throw new BridgeError('invalid_target','目标与当前房间或成员选择不一致。');
    if(!caller&&!p.host&&!p.target_member_id&&!p.peer_id&&!p.session_id)throw new BridgeError('invalid_arguments','在终端里需要指定宿主或目标成员。');
    const peer=caller?roomControlMember(this.store,caller,{...p,target_member_id:p.target_member_id??p.peer_id},{host:p.host,otherOnly:true}):
      terminalControlMember(this.store,p,p.host,undefined,member=>`nxbridge partner-profile ${member.host} --member ${member.id}`);
    if(!this.store.cooperationFor(peer.id))throw new BridgeError('unpaired','所选成员没有活动房间。');
    this.requireEnabled(peer);
    if(p.action==='keep'||p.action==='restore'){
      if(!caller||!p.change_id||hasProfile(p)||membership?.paused)throw new BridgeError('invalid_arguments','权限选择需要当前搭档、change_id 和有效配对。');
      this.requireEnabled(caller);
      const permission_change=this.takeoverPermissions.decide(peer,p.change_id,p.action,caller);
      if(p.action==='restore')queueMicrotask(()=>void this.pump());
      return{member_id:peer.id,host:peer.host,session_id:peer.sessionId,permission_change};
    }
    if(p.change_id)throw new BridgeError('invalid_arguments','change_id 只用于权限选择。');
    const view=await this.profileCoordination.command(peer,p.action,p) as Record<string,unknown>;
    if(peer.host==='agy'&&p.action!=='get')this.roomServices?.agy.launchInputsChanged();
    const permission_change=this.takeoverPermissions.view(this.store.peer(peer.id));
    return{...view,...(permission_change?{permission_change}:{})};
  }
  private async hostingTarget(p:TargetSelector&{target_member_id?:string;target?:'self'|'partner';home?:string;cwd?:string},create=false):Promise<Peer>{
    if(p.target_member_id){
      const target=p.actor?roomControlMember(this.store,this.partnerActor(p.actor),p):this.store.peer(p.target_member_id);
      if(target.host!=='codex')throw new BridgeError('hosting_unsupported','该宿主没有 Codex 的原会话托管切换功能。');
    }
    const active=(peer:Peer)=>!!this.store.cooperationFor(peer.id)&&(!p.session_id||!p.home||
      this.store.endpoints(peer.id).some(endpoint=>endpoint.configHome&&sameDirectory(endpoint.configHome,p.home!))||
      sameDirectory(hostingRecord(this.store,peer)?.configHome??'',p.home!));
    const legacySource=p.peer_id?this.store.peer(p.peer_id):undefined;
    if(p.actor||p.target_member_id||legacySource?.host!=='claude'){
      try{
        const peer=p.actor?roomControlMember(this.store,this.partnerActor(p.actor),p,{host:'codex'}):
          terminalControlMember(this.store,p,'codex',active);
        if(!active(peer)||!peer.sessionId)throw new BridgeError('session_missing','需要房间中已有持久 ID 的 Codex 会话。');
        return peer;
      }catch(error){
        if(p.actor||p.target_member_id||!create||!['unpaired','target_mismatch'].includes((error as BridgeError).code))throw error;
      }
    }else if(this.store.cooperationFor(legacySource.id)?.kind==='room'){
      const peer=roomControlMember(this.store,legacySource,p,{host:'codex'});
      if(!active(peer)||!peer.sessionId||p.pair_id&&this.store.cooperationFor(peer.id)?.id!==p.pair_id)
        throw new BridgeError('session_missing','需要所选房间中已有持久 ID 的 Codex 会话。');
      return peer;
    }
    let member=p.peer_id?this.store.peer(p.peer_id):undefined;
    if(p.pair_id){
      const pair=this.store.pairById(p.pair_id);if(!pair)throw new BridgeError('unpaired','所选配对不存在。');
      if(member&&!pairMemberIds(pair).includes(member.id))throw new BridgeError('pair_selector_mismatch','成员与配对不一致。');
      if(pair.archived){
        if(!create)throw new BridgeError('unpaired','所选配对已归档；只有 adopt 可以明确恢复历史配对。');
        await this.restoreHostingPair(pair);
      }
      member=this.store.peer(pair.codex);
    }
    if(p.session_id){
      let matches=this.store.peers().filter(peer=>peer.host==='codex'&&peer.sessionId===p.session_id&&peer.kind!=='subagent'&&(!p.home||this.store.endpoints(peer.id).some(ep=>ep.configHome&&sameDirectory(ep.configHome,p.home!))||sameDirectory(hostingRecord(this.store,peer)?.configHome??'',p.home!)));
      const paired=matches.filter(peer=>this.store.pairFor(peer.id));if(paired.length)matches=paired;
      if(member?.host==='codex'){if(member.sessionId!==p.session_id)throw new BridgeError('pair_selector_mismatch','成员与原会话 ID 不一致。');matches=[member];}
      if(matches.length>1)throw new BridgeError('ambiguous_context','同一会话对应多名成员或多个配置目录，请用 --member 或 --home 指定。');
      let target=matches[0];
      if(!target&&create){
        if(!member||member.host!=='claude')throw new BridgeError('partner_required','这个会话还没有配对记录；请同时用 --member 指定要配对的 Claude 成员。');
        if(this.store.cooperationFor(member.id))throw new BridgeError('target_paired','该 Claude 已有房间，请先通过搭档选择明确更换。');
        const launch=selectHostLaunch('codex',this.config,{home:this.home,cwd:p.cwd??member.cwd,configHome:p.home}),file=sessionFile(p.home??launch.configHome,p.session_id),profile=await readSessionProfile(file,p.session_id);
        if(!profile.verified)throw new BridgeError('session_not_found','所选配置目录中没有原会话持久历史，未创建新会话。');
        const source=this.store.peer(member.id),sessionId=p.session_id;
        this.requireEnabled(source);
        if(source.sessionId!==member.sessionId||this.store.cooperationFor(source.id))
          throw new BridgeError('pair_exists','原成员已有其他搭档，不能恢复旧配对。');
        if(this.memberLifecycle.isRetiring(source.id))throw new BridgeError('peer_releasing','原成员仍在回收，请稍后恢复。');
        this.requireLegacyAdmission([source],undefined,undefined,{kind:'restore'});
        target=this.store.transaction(()=>{
          const adopted=this.store.register({host:'codex',sessionId,cwd:profile.settings.cwd??profile.meta.cwd??p.cwd??source.cwd,name:'Codex',kind:'root',state:'offline',endpoint:{mode:'app-server',epoch:'adopt:'+randomUUID(),address:'',pid:null,procStart:null,configHome:p.home??launch.configHome}});
          this.store.deactivate(adopted.id);this.store.pair(source.id,adopted.id);return adopted;
        });
      }
      if(!target)throw new BridgeError('session_not_found','找不到原会话成员；可用 --home 指定配置目录，并用 --member 指定 Claude 搭档。');
      if(member?.host==='claude'&&this.store.pairFor(target.id)?.claude!==member.id)throw new BridgeError('pair_selector_mismatch','所选 Claude 不是原会话的搭档，未更换配对。');member=target;
    }
    if(member?.host==='claude'){const pair=this.store.pairFor(member.id);if(!pair)throw new BridgeError('unpaired','所选 Claude 没有 Codex 搭档。');member=this.store.peer(pair.codex);}
    if(!member)member=this.store.peer(this.targetPair(p).codex);
    if(member.host!=='codex'||!member.sessionId)throw new BridgeError('session_missing','目标不是已有持久 ID 的 Codex 主会话。');
    if(!this.store.pairFor(member.id)){
      if(!create)throw new BridgeError('unpaired','原配对已结束。要接回，在搭档选择里选“之前的后台搭档”，或运行 nxbridge pair --restore <原配对ID>。');
      const history=[...new Map(this.store.pairHistory(member.id).filter(pair=>pair.archived&&!pairMemberIds(pair).some(id=>this.store.cooperationFor(id))).reverse().map(pair=>[pair.claude,pair] as const)).values()];
      if(history.length!==1)throw new BridgeError('pair_selector_required','这个会话配过不止一个搭档，或原搭档已配给别的窗口。用 --pair <原配对ID> 指定要接回哪一组。');
      await this.restoreHostingPair(history[0]!);
    }
    return member;
  }
  private targetPair(raw:unknown):Pair{
    const p=targetSchema.parse(raw??{});
    let member=p.actor?this.actor(p.actor):p.peer_id?this.store.peer(p.peer_id):undefined;
    if(p.native){const matches=this.store.bindings.all().filter(b=>b.active&&b.host===p.native!.host&&b.pid===p.native!.pid&&b.procStart===p.native!.procStart);if(matches.length!==1)throw new BridgeError('ambiguous_context','当前原生进程没有唯一窗口绑定，请通过 --pair、--member 或 --session 明确选择。');const current=this.store.peer(matches[0]!.peerId);if(member&&current.id!==member.id)throw new BridgeError('pair_selector_mismatch','指定成员与当前窗口不一致。');member=current;}
    if(p.session_id){if(member){if(member.sessionId!==p.session_id)throw new BridgeError('pair_selector_mismatch','指定会话与成员不一致。');}
      else{const matches=this.store.peers().filter(peer=>peer.sessionId===p.session_id&&peer.kind!=='subagent');if(matches.length!==1)throw new BridgeError('ambiguous_context','会话 ID 不唯一或不存在，请通过 --member 或 --pair 明确选择。');member=matches[0];}}
    const pair=member?this.store.pairFor(member.id):this.store.currentPair(p.pair_id);
    if(!pair){
      const coop=member?this.store.cooperationFor(member.id):undefined;
      if(coop?.kind==='room')throw pairOnlyRoomError(coop.id,member!.id);
      throw new BridgeError('unpaired','找不到这个窗口的当前配对。要接回之前的后台搭档，打开搭档选择（Claude 里 /nxbridge pair，Codex 里 nxbridge pair），或在终端运行 nxbridge pair 查看 ID，再用 nxbridge pair --claude <ID> --codex <ID> 配对。');
    }
    if(p.pair_id&&p.pair_id!==pair.id||p.peer_id&&!pairMemberIds(pair).includes(p.peer_id))throw new BridgeError('pair_selector_mismatch','指定配对与当前窗口不一致。');
    return pair;
  }
  private diagnosticContext(raw:unknown):unknown{
    const p=targetSchema.strict().parse(raw??{});
    if(p.peer_id||p.pair_id||p.session_id||!p.native&&!p.actor)throw new BridgeError('diagnostic_context_required','doctor --current 只能读取当前原生窗口，不能选择其他会话。');
    const ids=p.native?[...new Set([
      ...this.store.bindings.all().filter(b=>b.active&&b.host===p.native!.host&&b.pid===p.native!.pid&&b.procStart===p.native!.procStart).map(b=>b.peerId),
      ...this.store.endpoints().filter(e=>{const native=e.native??e;return e.active&&native.pid===p.native!.pid&&native.procStart===p.native!.procStart&&this.store.peer(e.peerId).host===p.native!.host;}).map(e=>e.peerId),
    ])]:[this.actor(p.actor!).id];
    if(ids.length!==1)throw new BridgeError('diagnostic_context_required','当前窗口没有唯一登记身份，停止自动诊断并告知用户。');
    const peer=this.store.peer(ids[0]!),binding=this.store.bindings.current(peer.id);
    if(!peer.sessionId||peer.kind==='subagent'||p.actor&&this.actor(p.actor).id!==peer.id)throw new BridgeError('diagnostic_context_required','无法核验当前主会话身份。');
    const pair=this.store.pairFor(peer.id),cooperation=this.store.cooperationFor(peer.id);
    const codexPeers=cooperation?.kind==='room'
      ?this.store.cooperationMembers(cooperation.id).map(id=>this.store.peer(id)).filter(member=>member.host==='codex')
      :peer.host==='codex'?[peer]:pair?[this.store.peer(pair.codex)]:[];
    const seenHomes=new Set<string>(),codexTargets:{cwd:string;configHome:string|undefined}[]=[];
    for(const member of codexPeers){
      const ep=this.store.endpoint(member.id),configHome=ep?.configHome??this.config.codexHome;
      const key=configHome?configHomeKey(configHome):'__default__';
      if(seenHomes.has(key))continue;
      seenHomes.add(key);
      codexTargets.push({cwd:member.cwd,configHome});
    }
    const codex=codexTargets[0];
    const status=this.status({host:peer.host,memberId:peer.id,sessionId:peer.sessionId,callId:randomUUID(),...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})}) as {problems?:ReturnType<typeof projectStatus>['problems']};
    return{status:modelStatus(status),...(status.problems?{problems:status.problems}:{}),...(codex?{codex}:{}),...(codexTargets.length>1?{codexTargets}:{})};
  }
  private dismissLostPair(raw:unknown):boolean{
    const p=targetSchema.parse(raw??{});let members:Peer[]=[];
    if(p.actor)members=[this.actor(p.actor)];
    else if(p.peer_id)members=[this.store.peer(p.peer_id)];
    else if(p.session_id){members=this.store.peers().filter(peer=>peer.sessionId===p.session_id&&peer.kind!=='subagent');if(members.length!==1)throw new BridgeError('ambiguous_context','会话 ID 不唯一或不存在，请用 --member 指定。');}
    else if(p.native){members=this.store.bindings.all().filter(binding=>binding.active&&binding.host===p.native!.host&&binding.pid===p.native!.pid&&binding.procStart===p.native!.procStart).map(binding=>this.store.peer(binding.peerId));if(members.length!==1)throw new BridgeError('ambiguous_context','当前窗口绑定无法核验，请用 --member 指定。');}
    else if(p.pair_id){const pair=this.store.pairById(p.pair_id);if(pair?.archived)members=pairMemberIds(pair).map(id=>this.store.peer(id));}
    if(!members.length||members.some(peer=>this.store.pairFor(peer.id)))return false;
    const selected=members.filter(peer=>pairLoss(this.store,peer));if(!selected.length)return false;
    for(const peer of selected)this.store.setSetting(pairLossKey(peer.id),null);
    this.store.event('pair.loss.dismissed',{members:selected.map(peer=>peer.id)});return true;
  }
  send(input:SendIntent,schedule=true):{message_id:string} {
    const {sender,pair}=this.pairedSender(input.actor,!!input.resolves);
    return this.acceptMessage(sender,pair,input,schedule);
  }
  private acceptRecoveredDraft(input:SendIntent,selectionId?:string):unknown{
    const sender=this.partnerActor(input.actor);
    const attachments=selectionId&&input.image_refs?.length?
      this.roomServices?.images.ownDraftAttachments(sender,input.actor,input.image_refs,selectionId):undefined;
    if(this.store.cooperationFor(sender.id)?.kind!=='room'){
      const {pair}=this.pairedSender(input.actor,true);
      const route=this.roomCoordinator?.pairRoute(input,sender,input.roomRequestKey);
      if(route?.control){
        const {message,reused}=this.requireRooms().send(input,sender,undefined,attachments);
        if(!reused)this.recordPairSend(sender);
        return{status:'sent',message_id:message.id,room_id:message.roomId,reused,persisted:true};
      }
      const receipt=route?.replay?{message_id:route.replay.message.id}:
        this.acceptMessage(sender,pair,route?{...input,...route.input,roomRequestKey:route.requestKey}:input,false,attachments);
      return{...receipt,status:'queued',persisted:true};
    }

    const rooms=this.requireRooms();
    if(input.resolves&&!input.message.trim())return rooms.resolveOnly(input);
    const {message,reused}=rooms.send(input,sender,undefined,attachments);
    return{status:'sent',message_id:message.id,room_id:message.roomId,reused,persisted:true};
  }
  private acceptMessage(sender:Peer,pair:Pair,input:SendIntent,schedule:boolean,retainedAttachments?:readonly RoomAttachment[]):{message_id:string}{
    const m=this.store.transaction(()=>{
      const attachments=retainedAttachments??this.pairAttachments(input,sender);
      const callId=`${input.actor.sessionId}:${input.actor.callId}`,previous=this.store.messageByCall(sender.id,callId);
      if(previous)return this.store.accept(pair,sender,input.message,callId,input.in_reply_to??(previous.replySource==='auto'?previous.inReplyTo??undefined:undefined),input.actor.via,previous.replySource,input.reply_expected??previous.replyExpected??false,attachments,
        {requestKey:input.roomRequestKey??roomRequestFingerprint(input)});
      let replyTo=input.in_reply_to,source:'explicit'|'auto'='explicit';
      const all=input.to==='all',neutral=this.roomServices?.instructions.adopted(sender)===true;
      if(input.reply_expected&&neutral&&input.to===undefined&&!replyTo&&!input.resolves)
        throw new BridgeError('room_addressee_required','需要回复时，请指定负责回答的成员。');

      const routing=all||neutral||input.resolves||input.required_responders||input.reply_expected?{
        requestKey:input.roomRequestKey??roomRequestFingerprint(input),broadcast:all||neutral&&!replyTo&&input.to===undefined&&!input.resolves,
        ...(all&&input.intent==='progress'?{intent:input.intent}:{}),...(input.reply_expected?{replyPolicy:'named' as const}:{}),
        ...(input.resolves?{resolves:this.requireRooms().pairResolutions(input,sender)}:{}),
      }:undefined;
      if(!replyTo&&!all&&!neutral&&!input.resolves){const quoted=this.quotedNativeReply(sender,input,pair.id);if(quoted){replyTo=quoted.id;source='auto';}}
      const expanded=this.references.expand(sender,input.message);
      const accepted=this.store.accept(pair,sender,input.message,callId,replyTo,input.actor.via??(sender.sessionId!==input.actor.sessionId?input.actor.sessionId:undefined),source,input.reply_expected??false,attachments,routing);
      const original=this.store.rooms.message(accepted.id);if(original)this.roomServices?.remember(original,input.actor);
      this.recordPairSend(sender);
      this.references.snapshot(accepted,expanded);this.communicationTips.partnerSent(sender,accepted);return accepted;
    });
    if(schedule){
      if(this.scheduling){this.wakeScheduledDelivery(m.to);this.wakeQueuedRecovery(m.to);}
      else queueMicrotask(()=>void this.pump());
    }
    return{message_id:m.id};
  }
  private recordPairSend(sender:Peer):void{
    this.turnEnds.sent(sender);
    const endpoint=this.store.endpoint(sender.id);
    if(endpoint)this.turnEndEvidence.sent(sender,endpoint);
  }
  private runtimeEndpoint(peerId:string):Endpoint|undefined{return this.store.endpoint(peerId)??this.store.endpoints(peerId).sort((a,b)=>b.seenAt-a.seenAt)[0];}
  private quotedNativeReply(sender:Peer,input:SendIntent,pairId:string):Message|undefined{
    if(input.in_reply_to||!input.auto_reply_to||!input.auto_reply_text||sender.host!=='claude'||input.actor.via||sender.sessionId!==input.actor.sessionId)return;
    try{
      const resolved=resolvePairMessageId(this.store,[pairId],sender.id,input.auto_reply_to,m=>m.to===sender.id&&m.from!==sender.id);
      const original=resolved.status==='ok'?resolved.message:undefined;
      if(original?.pairId===pairId&&original.to===sender.id&&original.from!==sender.id&&
        this.store.cooperationMembers(pairId).includes(original.from)&&input.auto_reply_text.includes(escapeInboxBody(this.references.message(original))))return original;
    }catch(error){if(!(error instanceof BridgeError)||!['message_missing','ref_missing'].includes(error.code))throw error;}
  }
  private async sendWithHealth(input:SendIntent,automaticSelection?:string):Promise<unknown>{
    const inventoryError=(error:unknown)=>{
      if(!(error instanceof BridgeError)||error.code!=='inventory_unverified'||automaticSelection)return error;
      const zh='还没查清有哪些可用的会话，这次没有新建后台成员，消息也没有发出。';
      const en='Available sessions could not be verified, so no background member was created and the message was not sent. Retry the same call shortly; don’t ask the user to resend.';
      return Object.assign(new BridgeError(error.code,zh),{user_text:zh,model_message:en});
    };
    const authorize=()=>{if(automaticSelection&&!this.store.selections.automaticDraft(input.actor,automaticSelection,this.config))throw new BridgeError('selection_expired','原发送草稿已结束，未自动启动或重发。');};authorize();
    const invoking=this.partnerActor(input.actor);
    const original=input,requestKey=()=>original.roomRequestKey??roomRequestFingerprint(original);
    const lineageReplay=this.store.selections.replayLineageDraft(invoking,input,this.config,requestKey);if(lineageReplay)return lineageReplay;
    const formationReplay=this.roomFormation?.formation.replayDraft(invoking,input);if(formationReplay)return formationReplay;
    if(input.resolves&&!input.message.trim())return this.sendRoom(input,invoking);
    const verifyOrigin=()=>{
      const current=this.partnerActor(input.actor);
      if(current.id!==invoking.id||current.sessionId!==invoking.sessionId)throw new BridgeError('session_changed','发起窗口的对话已经改变，原任务未提交。');
      this.requireEnabled(current);
    };
    const cooperation=this.store.cooperationFor(invoking.id);
    const submittedTarget=()=>automaticSelection?this.store.selections.submittedPartner(input.actor,automaticSelection,this.config)?.target:undefined;
    const canForm=!automaticSelection&&!!this.roomFormation&&input.actor.formationCapability&&this.store.endpoint(invoking.id)?.roomCapability===1;
    const heldDraft=(draft:SendIntent,offerFormation=false)=>{
      const peer=this.partnerActor(draft.actor);
      if(!this.windowRecovery.blocksAutomaticRelationship(peer))return;

      if(submittedTarget())return;
      const manualChoice=!automaticSelection&&!!this.windowRecovery.recoveryChoice(peer)&&!!draft.actor.binding&&!draft.actor.via;
      if(offerFormation&&manualChoice&&!this.store.selections.hasDraft(peer,draft.actor))return;
      const selected=roomImageSelection(draft.message,draft.image_refs);
      if(!selected.refs.length)return this.windowRecovery.hold({...draft,roomRequestKey:requestKey()},this.config,manualChoice);
      if(!this.roomServices)throw new BridgeError('image_capture_unavailable','当前入口不支持图片转发。');
      const refs=this.roomServices.images.ownDraftAttachments(invoking,draft.actor,selected.refs).map(attachment=>attachment.ref);
      return this.windowRecovery.hold({...draft,message:selected.body,image_refs:refs,roomRequestKey:requestKey()},this.config,manualChoice);
    };
    if(input.resolves&&!cooperation)throw new BridgeError('room_required','处理回复义务需要已有房间或配对。');
    if(invoking.host==='agy'&&cooperation?.kind!=='room')
      throw new BridgeError('room_membership_changed','Gemini 已不在当前房间，未另建配对或原生会话。');
    if(!cooperation&&this.windowRecovery.hasContinuationHold(invoking)){
      const prepared=await this.prepareOwnImages(input,invoking);
      verifyOrigin();
      if(!automaticSelection){
        const prior=this.store.selections.retryLaunchDraft(invoking,input.actor,prepared,this.config) as {selection_id?:string}|undefined;
        if(prior?.selection_id&&this.store.selections.submittedPartner(input.actor,prior.selection_id,this.config))return prior;
      }
      const held=heldDraft(prepared,!!canForm);if(held)return held;
      if(this.store.cooperationFor(invoking.id))throw new BridgeError('room_membership_changed','准备消息期间协作成员已改变，请查看最新名单。');
      input=prepared;
    }
    if(canForm&&this.roomFormation&&!cooperation){
      const prepared=await this.prepareOwnImages(input,invoking);
      verifyOrigin();
      const held=heldDraft(prepared,true);if(held)return held;
      if(this.store.cooperationFor(invoking.id))throw new BridgeError('room_membership_changed','准备消息期间协作成员已改变，请查看最新名单。');
      try{return await this.roomFormation.firstSend(prepared,requestKey());}
      catch(error){
        if(error instanceof BridgeError&&['lineage_choice','lineage_unverified'].includes(error.code)){
          const existing=this.roomFormation.formation.replayDraft(invoking,original);if(existing)return existing;
          const lateHold=heldDraft(prepared,true);if(lateHold)return lateHold;
        }
        throw error;
      }
    }
    if(cooperation?.kind==='room'){
      const original=this.store.legacyPairFor(invoking.id);
      if(!original&&input.to===undefined&&input.close_topic===undefined&&input.image_refs===undefined&&!input.resolves&&!input.required_responders&&this.store.endpoint(invoking.id)?.roomCapability!==1)
        throw new BridgeError('room_client_required','当前成员已在多人房间中，请使用支持房间路由的入口。');
      return this.sendRoom(input,invoking);
    }
    const admit=()=>{
      const current=this.partnerActor(input.actor);
      if(!this.store.cooperationFor(current.id))this.requireLegacyAdmission([current],input.actor,automaticSelection,{kind:'inspect'});
    };
    admit();
    if(this.roomCoordinator||input.to!==undefined||input.close_topic||input.resolves||input.required_responders){
      const route=this.requireRooms().pairRoute(input,invoking,input.roomRequestKey);
      if(route.control)return this.sendRoom(input,invoking);
      if(route.replay){
        this.pairedSender(input.actor,true);
        return this.pairSendResult({message_id:route.replay.message.id},input,{});
      }
      input={...input,...route.input,roomRequestKey:route.requestKey};
    }
    if(input.reply_expected&&input.to===undefined&&!this.store.pairFor(invoking.id)&&this.roomServices?.instructions.adopted(invoking))
      throw new BridgeError('room_addressee_required','需要回复时，请指定负责回答的成员。');
    input=await this.prepareOwnImages(input,invoking);
    this.requireEnabled(invoking);const invokingPair=this.store.pairFor(invoking.id);if(invokingPair)this.requireEnabled(this.store.peer(partnerOf(invokingPair,invoking.id)));
    if(input.resolves&&invokingPair?.id!==cooperation?.id)
      throw new BridgeError('room_membership_changed','准备答复期间配对已改变，请查看当前状态。');
    if(this.startupActive||invokingPair&&this.startupBlocked(invokingPair.codex)){
      const {sender,pair}=this.pairedSender(input.actor,true),saved=this.acceptMessage(sender,pair,input,false);
      return this.pairSendResult(saved,input,{});
    }
    await this.syncPendingWindows(invokingPair?new Set(pairMemberIds(invokingPair)):undefined);
    if(input.resolves){

      if(this.store.pairFor(invoking.id)?.id!==invokingPair!.id)
        throw new BridgeError('room_membership_changed','准备答复期间配对已改变，请查看当前状态。');
      const {sender,pair}=this.pairedSender(input.actor,true);
      return this.pairSendResult(this.acceptMessage(sender,pair,input,true),input,{});
    }

    if(!this.store.pairFor(invoking.id))refreshRestoreObservations(this.store,true);
    admit();
    if(pairLoss(this.store,invoking))return this.store.selections.create(invoking,input.actor,this.config,input,'pair_lost');
    if(!this.store.pairFor(invoking.id)&&this.implicitLaunchHeld(invoking)){
      if(automaticSelection)return this.store.selections.view(input.actor,automaticSelection,this.config);
      const original=this.store.selections.retryLaunchDraft(invoking,input.actor,input,this.config);
      if(original)return original;
      throw implicitPartnerPending();
    }
    const held=heldDraft(input);if(held)return held;
    if(!this.store.pairFor(invoking.id))try{await this.selectionResolver.probeCandidates(invoking);}
    catch(error){throw inventoryError(error);}
    const previouslyPaired=!!this.store.pairFor(invoking.id);
    const canAutoPair=()=>!previouslyPaired&&!this.store.cooperationFor(invoking.id)
      &&!this.selectionResolver.pairingCandidates(invoking).length&&this.config.implicit!=='never';
    let stagedPartner=false,automaticTarget:Peer|undefined;
    if(canAutoPair()){
      authorize();
      verifyOrigin();
      admit();
      const held=heldDraft(input);if(held)return held;
      const submitted=automaticSelection?this.store.selections.submittedPartner(input.actor,automaticSelection,this.config):undefined;
      if(submitted?.target.sessionId){
        automaticTarget=submitted.target;stagedPartner=true;
      }
    }
    if(!automaticTarget&&canAutoPair()){
      try{await prepareOwnedLaunch(selectHostLaunch(otherHost(invoking.host),this.config,{home:this.home,cwd:invoking.cwd}));}
      catch(error){if(recoveryPrecondition(error)){admit();return this.store.selections.launchBlocked(invoking,input.actor,this.config,input,error);}throw error;}
      if(this.store.cooperationFor(invoking.id))throw new BridgeError('session_changed','预检期间协作成员已改变，请查看最新名单。');
    }
    if(!automaticTarget&&canAutoPair()){
      authorize();
      verifyOrigin();
      const held=heldDraft(input);if(held)return held;

      this.requireLegacyAdmission([this.partnerActor(input.actor)]);
      try{this.selectionResolver.assertCandidateInventory(invoking);}
      catch(error){throw inventoryError(error);}
      if(this.implicitLaunchHeld(invoking)){
        if(automaticSelection)return this.store.selections.view(input.actor,automaticSelection,this.config);
        throw implicitPartnerPending();
      }
      const {target,reserved}=this.store.transaction(()=>{
        const previous=implicitPartner(this.store,invoking.id),original=previous&&previous.sessionId===invoking.sessionId&&this.store.getPeer(previous.peerId);
        const target=original&&original.owner==='nxbridge'&&!this.store.cooperationFor(original.id)?original:
          this.store.placeholder(otherHost(invoking.host),invoking.cwd);
        const reserved={peerId:target.id,sessionId:invoking.sessionId,callId:input.actor.callId,
          creationPending:previous?.peerId===target.id?implicitPartnerMayHaveStarted(previous):false};
        this.store.setSetting(implicitPartnerKey(invoking.id),reserved);
        return{target,reserved};
      });
      const persistDraft=()=>{
        if(automaticSelection)return;
        const staged=this.store.selections.launchBlocked(invoking,input.actor,this.config,input,implicitPartnerPending()) as {selection_id:string};
        automaticSelection=staged.selection_id;
      };
      const authorizeCreation=()=>{
        verifyOrigin();authorize();
        const current=this.partnerActor(input.actor);
        this.requireLegacyAdmission([current]);
        this.selectionResolver.assertCandidateInventory(current);
        if(this.selectionResolver.pairingCandidates(current).length)
          throw new BridgeError('selection_required','同项目存在已打开的未配对窗口，需要用户明确选择。');
      };
      const authorizeLaunch=()=>{
        if(submittedTarget()?.id===target.id){
          verifyOrigin();authorize();
          this.requireLegacyAdmission([this.partnerActor(input.actor)],input.actor,automaticSelection,{kind:'inspect'});
          return;
        }
        authorizeCreation();
      };
      try{await this.memberLifecycle.prepare(target,{provisional:{peerId:invoking.id,sessionId:invoking.sessionId!,authorize:authorizeLaunch,authorizeCreation,persistDraft}});}
      catch(error){
        if((error as BridgeError).code==='selection_expired')throw error;
        const current=this.partnerActor(input.actor);
        this.requireLegacyAdmission([current]);
        if((error as BridgeError).code==='inventory_unverified')throw inventoryError(error);
        if((error as BridgeError).code==='selection_required')return this.store.selections.create(current,input.actor,this.config,input);
        return this.store.selections.launchBlocked(current,input.actor,this.config,input,error);
      }
      authorize();const current=this.partnerActor(input.actor),pair=this.store.pairFor(current.id);
      if(current.sessionId!==invoking.sessionId||pair&&partnerOf(pair,current.id)!==target.id)throw new BridgeError('session_changed','后台就绪前发起窗口或搭档已变化，原消息未发送。');
      admit();
      if(!pair&&submittedTarget()?.id!==target.id){
        const held=heldDraft(input);if(held)return held;
        this.windowRecovery.assertRelationship(current,{kind:'establish'});
      }
      if(!pair&&this.selectionResolver.pairingCandidates(current).length)return this.store.selections.create(current,input.actor,this.config,input);
      if(!pair)try{this.selectionResolver.assertCandidateInventory(current);}
      catch(error){
        if((error as BridgeError).code==='inventory_unverified'&&automaticSelection)
          return this.store.selections.view(input.actor,automaticSelection,this.config);
        throw error;
      }
      if(!pair){if(automaticSelection)automaticTarget=target;else this.store.pair(current.host==='claude'?current.id:target.id,current.host==='codex'?current.id:target.id);}
      if(!automaticSelection)clearImplicitPartner(this.store,invoking.id,reserved);stagedPartner=true;
    }
    let saved:{message_id:string};
    try{saved=automaticSelection?this.store.selections.commitAutomatic(input.actor,automaticSelection,this.config,intent=>{
      if(automaticTarget){
        const currentSender=this.partnerActor(intent.actor);
        if(submittedTarget()?.id!==automaticTarget.id)this.windowRecovery.assertRelationship(currentSender,{kind:'establish'});
        this.store.pair(invoking.host==='claude'?invoking.id:automaticTarget.id,invoking.host==='codex'?invoking.id:automaticTarget.id);
        const current=implicitPartner(this.store,invoking.id);
        if(current?.peerId===automaticTarget.id&&current.sessionId===invoking.sessionId)clearImplicitPartner(this.store,invoking.id,current);
      }
      return this.send(intent,false);
    }):this.send(input,false);}catch(error){if(error instanceof BridgeError&&['selection_required','bootstrap_required'].includes(error.code))return this.store.selections.create(this.actor(input.actor),input.actor,this.config,input,error.code==='bootstrap_required'?error.code:undefined);throw error;}
    return this.pairSendResult(saved,input,{stagedPartner,previouslyPaired});
  }

  private committedSendFallback(messageId:string,scope:'room'|'pair',error:unknown){
    this.pumpFailed('send_result:'+scope,error);
    queueMicrotask(()=>void this.pump());
    return{message_id:messageId,persisted:true,status:'unverified',read_confirmed:false,
      message:'Message saved. Delivery status unavailable. Do not resend.'};
  }
  private async pairSendResult(saved:{message_id:string},input:RoomSendRequest,options:{stagedPartner?:boolean;previouslyPaired?:boolean;control?:boolean}){
    let resolutions;
    try{
      resolutions=this.roomCoordinator&&this.store.rooms.savedResolutions(saved.message_id);
      const result=await this.pairSendDetails(saved,input,options);
      this.store.faults.recovered('send_result:pair');
      return{...result,...(resolutions?{resolutions}:{})};
    }catch(error){return{...this.committedSendFallback(saved.message_id,'pair',error),...(resolutions?{resolutions}:{})};}
  }
  private async pairSendDetails(saved:{message_id:string},input:RoomSendRequest,{stagedPartner=false,previouslyPaired=true,control=false}){
    const message=this.store.message(saved.message_id),sender=this.store.peer(message.from),partner=this.store.peer(message.to),pair=this.store.pairById(message.pairId)!;
    if(this.startupActive||this.startupBlocked(pair.codex)){
      const observed=['contextObserved','responded'].includes(message.state);
      return{...saved,persisted:true,status:observed?'observed':'queued',delivery_state:message.state,read_confirmed:observed,
        route_recovery_pending:true,message:'saved; route recovery pending; not submitted or awakened by this request'};
    }
    const tip=this.runtimeHealth.communicationTip(sender,input.message,'partner',input.actor,message.id);
    if(hostingGate(this.store,partner)&&message.state==='accepted'){
      const hosting=this.hostingStatus(partner),record=hostingRecord(this.store,partner),choice=!control&&partner.owner==='user'&&!record?.released&&!record?.background?this.store.selections.hosting(sender,input.actor,this.config,message.id):undefined;
      return{...saved,persisted:true,delivery_state:message.state,read_confirmed:false,status:'held',holding_reason:hosting?.phase??'window_closed',hosting,...(tip?{tip}:{}),...(choice as object??{})};
    }
    const newPartner=stagedPartner||!previouslyPaired&&partner.owner==='nxbridge'&&!partner.sessionId;
    let availability:RuntimeAvailability;
    try{availability=await this.runtimeHealth.deliveryAvailability(sender,partner);}
    catch{availability={state:'unknown',reasons:['runtime availability check failed'],checked_at:Date.now()};}
    if(this.store.pairFor(sender.id)?.id===pair.id&&!this.store.pairFor(sender.id)?.paused)this.deliveryHealth.observe(pair,sender,partner,this.store.deliveryCounts(pair.id,sender.id),availability);
    const current=this.store.getMessage(saved.message_id)??(this.roomCoordinator?this.store.rooms.deliveryFor(saved.message_id,partner.id):undefined)??message;
    const health=this.runtimeHealth.peerHealth(partner),failed=health?.state==='failed'&&current.evidence?.includes('turn='+health.turnId+'，'),observed=['contextObserved','responded'].includes(current.state)&&!failed,paused=this.store.pairFor(sender.id)?.paused||['paused','needsHuman'].includes(this.store.peer(partner.id).state);
    const partnerEndpoint=this.store.endpoint(partner.id);if(partnerEndpoint?.daemon)await this.daemons.wakeReady(this.store.peer(partner.id),partnerEndpoint);
    const guidance=this.runtimeHealth.deliveryGuidance(this.store.peer(partner.id),observed?0:undefined),wait=guidance.delivery_wait;
    const status=observed?'observed':['unknown','refused','expired','held'].includes(current.state)?current.state:paused?'paused':availability.state==='blocked'?'blocked':availability.state==='unknown'?'unverified':availability.state==='starting'?'starting':wait?.state==='waiting_native_input'||wait?.state==='waiting_native_interaction'?wait.state:'queued';
    queueMicrotask(()=>void this.pump());
    const waitingContext=this.store.bindings.current(partner.id)?.transitioning===true||this.store.endpoint(partner.id)?.pendingContext===true;
    const admission=partner.host==='claude'&&!observed?inboundAdmission(sender.permission,this.store.endpoint(partner.id)):'accept',warning=inboundWarning(admission);
    const permission=permissionGuidance(this.store.peer(pair.codex),this.store.peer(pair.claude),this.store.endpoint(pair.claude));
    return{...saved,persisted:true,status,delivery_state:current.state,read_confirmed:observed,partner_runtime:availability,notes:this.runtimeHealth.incidentNotes([partner.id],sender.id),...(failed?{processing_failure:{turn_id:health.turnId,error:health.error??'native turn failed',notice:'消息已进入宿主历史，但该轮次失败，不能据此确认模型已处理；请检查原轮次，不要自动重发。'}}:{}),...(waitingContext?{waiting_context:true}:{}),...(newPartner?{notice:`no partner for this window -> started NEW ${partner.host} partner (no prior context; brief fully). expected an existing partner? tell user: nxbridge pair`}:{}),
      ...(warning?{inbound_admission:{state:admission,warning}}:{}),...(permission?{permission_guidance:permission}:{}),...(health?.nativeIssue&&health.nativeIssue.kind!=='tool_failed'?{native_issue:health.nativeIssue}:{}),...guidance,
      message:(observed?'native context/reply evidence confirmed':status==='unknown'?'submission outcome unknown; may have arrived; NEVER automatically replayed':wait?wait.message:partner.host==='codex'&&this.store.peer(partner.id).state==='paused'?"held: user interrupted codex window; delivers on user's next prompt there. tell user only if waiting matters":['refused','expired','held'].includes(status)?`saved; native delivery ${status}; not confirmed read`:paused?'saved; delivery paused or awaiting human':waitingContext?'accepted; partner context changing; msgs held until next verified native context':status==='blocked'?'saved; delivery blocked; not confirmed read; built-in monitor will report recovery':status==='unverified'?'saved; runtime availability unverified; not confirmed read':status==='starting'?'saved; partner startup pending; not submitted to native runtime yet':'handed to nxbridge; it delivers + reports problems itself (routine, not user news)')+(warning?'; '+warning:''),...(tip?{tip}:{})};
  }
  private async syncPendingWindows(peerIds?:ReadonlySet<string>):Promise<void>{
    if(!peerIds)await this.pumpStage('daemon_sync',()=>this.daemons.sync());

    const peers=peerIds?[...peerIds].map(id=>this.store.peer(id)):this.store.peers();
    await Promise.allSettled(peers.map(peer=>this.pumpStage('paused_window:'+peer.id,async()=>{
      if(peer.state!=='paused'||!this.enabled(peer.id)||this.memberLifecycle.isRestarting(peer.id))return;
      const endpoint=this.store.endpoint(peer.id);if(!endpoint||endpoint.daemon||endpoint.pendingContext)return;
      const value=await this.runtimeHealth.probeRuntime(peer,true);
      const current=this.store.peer(peer.id),active=this.store.endpoint(peer.id);
      if(value.nativeState==='dead'&&!this.memberLifecycle.isRestarting(peer.id)&&current.sessionId===peer.sessionId&&current.state==='paused'&&
        active?.epoch===endpoint.epoch&&active.pid===endpoint.pid&&active.procStart===endpoint.procStart){
        this.store.deactivate(peer.id,endpoint.epoch);this.store.updatePeer(peer.id,{state:'offline'});
      }
    })));
    const endpoints=this.store.activeEndpoints().filter(e=>e.pendingContext&&e.pid&&e.procStart&&(!peerIds||peerIds.has(e.peerId))&&this.enabled(e.peerId));
    if(!endpoints.length)return;
    const states=await probeProcesses(endpoints.map(e=>({pid:e.pid!,procStart:e.procStart!})));
    for(let i=0;i<states.length;i++)if(states[i]==='dead')await this.pumpStage('pending_window:'+endpoints[i]!.peerId,()=>{
      const endpoint=endpoints[i]!,peer=this.store.getPeer(endpoint.peerId);
      if(!peer||!this.store.endpoint(peer.id)?.pendingContext)return;
      this.store.deactivate(peer.id,endpoint.epoch);this.store.updatePeer(peer.id,{state:'offline'});
      const record=this.store.setting<{peerId:string;proposedSessionId?:string}>('pendingCodex:'+windowKey({host:'codex',pid:endpoint.pid!,procStart:endpoint.procStart!,configHome:endpoint.configHome!}));
      const pair=this.store.pairFor(peer.id);
      if(pair&&record&&!record.proposedSessionId){for(const m of this.store.pending(peer.id))this.store.transition(m.id,'held','未开始对话的窗口已退出，原配对已解除，消息保留。');this.store.unpair(pair.id,{reason:'window_exit',actor:'native window monitor'});}else if(pair&&peer.sessionId)closeHostedWindow(this.store,peer,endpoint.epoch);
    });
  }
  private rotationNotices(peer:Peer,{group=false,admit=false,noticeId}:{group?:boolean;admit?:boolean;noticeId?:string}={}):RuntimeNotice[]{
    return this.store.contextNotices(peer.id).filter(rotation=>!noticeId||rotation.id===noticeId).flatMap(rotation=>{
      if(admit&&!this.store.admitContextNotice(peer.id,rotation.id))return[];
      return[{id:rotation.id,message:contextNotice(rotation,this.store.peer(rotation.peerId),group),state:'pending',source:'context_rotation',wake:false}];
    });
  }
  private groupNoticesHeld(peer:Peer):boolean{
    return !this.enabled(peer.id)||['paused','needsHuman','offline'].includes(peer.state)||
      !!this.memberLifecycle.deliveryActivationHold(peer.id)||!!hostingGate(this.store,peer);
  }
  private async monitorSession(raw:unknown):Promise<unknown>{
    const p=z.object({actor:actorSchema,context_key:text.optional(),mod_version:z.string().max(100).optional(),mod_revision:z.string().regex(/^[a-f0-9]{16}$/).optional(),admit:z.boolean().optional(),notice_id:text.optional(),ready_boundary:z.boolean().optional()}).strict().parse(raw),sender=this.actor(p.actor),pair=this.store.pairFor(sender.id);
    if(p.admit!==false)this.runtimeHealth.assertClaudeNoticeSession(sender);
    const membership=this.store.cooperationFor(sender.id);
    if(membership?.kind==='room'){
      if(!this.roomCoordinator||membership.paused||this.groupNoticesHeld(sender)||sender.sessionId!==p.actor.sessionId||p.actor.via||
        sender.host==='codex'&&(!p.context_key||this.store.setting('hookContext:'+p.context_key)!==sender.sessionId))return{notices:[]};
      this.roomCoordinator.context(p.actor);
      return this.store.transaction(()=>{
        const notices=[...this.rotationNotices(sender,{group:true,admit:p.admit!==false,noticeId:p.notice_id}),
          ...this.passiveRoomNotices(sender,p.admit!==false,p.notice_id,p.ready_boundary)];
        return{notices:p.admit===false?notices.map(noticeSignal):notices};
      });
    }
    if(sender.sessionId===p.actor.sessionId&&(sender.host!=='codex'||p.context_key&&this.store.setting('hookContext:'+p.context_key)===sender.sessionId)){const changed=changeNotices(this.store,sender,{admit:p.admit,noticeId:p.notice_id});if(changed.length)return{notices:changed};}
    const loss=pairLoss(this.store,sender);
    if(loss&&sender.sessionId===p.actor.sessionId){
      if(sender.host==='codex'&&(!p.context_key||this.store.setting('hookContext:'+p.context_key)!==sender.sessionId))return{notices:[]};
      return this.store.transaction(()=>({notices:lossNotices(this.store,sender,loss,{admit:p.admit,noticeId:p.notice_id})}));
    }
    if(sender.sessionId!==p.actor.sessionId||!pair||!pairMemberIds(pair).includes(sender.id)||pair.paused)return{notices:[]};
    if(sender.host==='codex'&&(!p.context_key||this.store.setting('hookContext:'+p.context_key)!==sender.sessionId))return{notices:[]};
    if(sender.host==='claude')this.pairAnomalies.integration(sender,{mod:true,modVersion:p.mod_version,modRevision:p.mod_revision});
    const requestedNotice=p.notice_id?this.deliveryHealth.get(pair.id,sender.id,p.notice_id):undefined;
    if(p.admit!==false&&requestedNotice?.readyOnly&&!p.ready_boundary)return{notices:[],deferred:true};
    const scope=this.runtimeHealth.noticeScope(pair,sender),offered=await this.runtimeHealth.prepareNotices(p.actor,p.notice_id?[p.notice_id]:undefined,false);

    if(p.admit!==false&&p.ready_boundary&&sender.host==='claude')await this.turnEnds.scan(this.store.peer(pair.codex));
    return this.store.transaction(()=>{
    const current=this.actor(p.actor),currentPair=this.store.pairFor(current.id);
    if(!currentPair||currentPair.id!==pair.id||currentPair.paused||this.runtimeHealth.noticeScope(currentPair,current)!==scope)return{notices:[]};
    if(p.admit!==false)this.runtimeHealth.assertClaudeNoticeSession(current);
    if(p.admit!==false&&p.ready_boundary)this.turnEnds.refresh(currentPair);
    if(p.admit!==false&&requestedNotice?.readyOnly&&!this.turnEnds.ready(currentPair,true))return{notices:[],deferred:true};
    const notices=p.admit===false?offered:this.runtimeHealth.admitNotices(currentPair,current,offered,scope,false,p.ready_boundary===true);
    const selected=[...this.rotationNotices(sender,{admit:p.admit!==false,noticeId:p.notice_id}),...notices];

    const recovery=this.runtimeHealth.outageRecovery(sender,p.admit!==false,p.notice_id);if(recovery)selected.push(recovery);

    return{notices:p.admit===false?selected.filter(n=>!n.readyOnly||this.store.endpoint(current.id)?.modRevision===MOD_REVISION&&this.turnEnds.ready(currentPair)).map(noticeSignal):selected};
    });
  }
  private async register(input:RegisterInput,options:{managedCodexChecked?:boolean;daemonForkParent?:string}={}):Promise<Peer & {binding?:Actor['binding']}>{
    const disabled=this.disabledRegistration(input);if(disabled)return disabled;
    if(input.host==='codex')for(const managed of this.store.peersForSession(input.host,input.sessionId).filter(peer=>peer.owner==='nxbridge'))
      this.store.faults.sync('register_codex_launch_proof:'+managed.id,()=>{
        const records=managedRuntimes(this.home),bound=boundCodexRuntime(managed,this.store.endpoints(managed.id),records);
        const unresolved=records.filter(({value})=>value.peerId===managed.id&&!value.nativeExited);
        const runtime=bound?.keeper??(unresolved.length===1?unresolved[0]?.value:undefined);
        if(runtime)commitCodexLaunchProof(this.store,managed,runtime);
      });
    let child:ReturnType<typeof findClaudeChild>;
    if(input.host==='claude'&&process.platform==='linux'){

      const known=this.store.peersForSession('claude',input.sessionId).filter(peer=>{
        const endpoint=this.store.endpoint(peer.id);
        return !endpoint?.active||!endpoint.pid||!endpoint.procStart||!input.endpoint.pid||!input.endpoint.procStart||endpoint.pid===input.endpoint.pid&&endpoint.procStart===input.endpoint.procStart;
      }).map(peer=>peer.id);
      const launching=input.ownedLaunch&&this.store.getPeer(input.ownedLaunch.peerId);
      if(launching?.host==='claude')known.push(launching.id);
      child=findClaudeChild(this.home,input.sessionId,known);
    }
    const owned=child?.native?.pid===input.endpoint.pid&&child.native.startedAt===input.endpoint.procStart?child:undefined;
    const peer=owned?this.store.adopt(owned.peerId,{...input,endpoint:{...input.endpoint,managedSessionId:input.sessionId}}):await this.takeovers.registration(input)??await this.windowRecovery.register(input,options),binding=this.store.bindings.current(peer.id)??(input.endpoint.daemon?peer.rootBinding:undefined);
    const autoEndpoint=this.store.endpoint(peer.id);if(autoEndpoint)observeClaudeAuto(this.store,peer,autoEndpoint);
    if(autoEndpoint)this.deletedSessions.observe(peer,autoEndpoint);
    if(this.store.setting('legacyTakeoverNeedsUser:'+peer.id))this.store.setSetting('legacyTakeoverNeedsUser:'+peer.id,null);
    const lease=this.takeovers.get(peer.id);if(lease?.adopted)await this.memberLifecycle.returnTakeover(peer.id,lease.id);
    this.store.selections.resumeHeld(peer.id,(intent,id)=>this.acceptRecoveredDraft(intent,id));
    const endpoint=this.store.endpoint(peer.id),evidence=endpoint?.codexPermission??endpoint?.daemon;if(evidence)this.store.updatePeer(peer.id,{permission:daemonPermission(evidence)});
    this.pairAnomalies.integration(peer,input.host==='claude'&&input.endpoint.questionSupport?{mod:true,modVersion:input.endpoint.modVersion,modRevision:input.endpoint.modRevision}:{});
    const result=()=>({...this.store.peer(peer.id),...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})});
    if(process.platform==='linux'&&input.host==='claude'&&input.kind!=='subagent'&&input.endpoint.pid&&input.endpoint.procStart)recordClaudeForeground(this.home,peer.id,input.endpoint.pid,input.endpoint.procStart);
    this.wakeScheduledDelivery(peer.id);
    return result();
  }
  private modReadPeer(actor:Actor,receipt:ModReadReceipt,endpointEpoch?:string):{peer:Peer;endpoint:Endpoint}{
    const peer=this.actor(actor),endpoint=this.store.endpoint(peer.id),binding=this.store.bindings.current(peer.id);
    if(this.stopped||peer.host!=='claude'||!binding?.active||binding.transitioning||binding.key!==actor.binding?.key||binding.epoch!==actor.binding.epoch||
      peer.sessionId!==receipt.sessionId||!endpoint?.active||endpoint.mode!=='claude-inbox'||endpoint.pid!==receipt.native.pid||endpoint.procStart!==receipt.native.procStart||
      endpoint.modRevision!==receipt.revision||endpointEpoch!==undefined&&endpoint.epoch!==endpointEpoch)throw new BridgeError('mod_read_unavailable','Mod 只读通道不可用。');
    return{peer,endpoint};
  }
  private async modContextRecovery(raw:unknown):Promise<unknown>{
    const p=z.object({session_id:text,credential:z.unknown(),binding:actorSchema.shape.binding,
      boundary_started_at:z.number().finite().nonnegative(),completed_at:z.number().finite().nonnegative(),
      blocker:z.enum(RELOAD_BLOCKERS).optional()}).strict().parse(raw);
    const current=()=>{
      const receipt=readModReadReceipt(this.home,p.credential,true);
      if(!receipt.composer||receipt.sessionId!==p.session_id||receipt.revision!==MOD_REVISION)return;
      const key=windowKey({host:'claude',configHome:receipt.configHome,...receipt.native}),binding=this.store.bindings.get(key);
      if(!binding?.active||binding.transitioning||binding.sessionId!==p.session_id||[p.binding,receipt.binding].some(expected=>expected&&(expected.key!==key||expected.epoch!==binding.epoch)))return;
      const peer=this.store.getPeer(binding.peerId),endpoint=peer&&this.store.endpoint(peer.id);
      if(this.stopped||!peer||peer.host!=='claude'||peer.kind==='subagent'||peer.sessionId!==p.session_id||!this.enabled(peer.id)||
        !endpoint?.active||endpoint.mode!=='claude-inbox'||endpoint.bindingEpoch!==binding.epoch||endpoint.pid!==binding.pid||endpoint.procStart!==binding.procStart)return;
      const boundary=claudeRecoveryBoundary(binding);
      if(!boundary||p.boundary_started_at>=boundary.floorAt||p.completed_at<boundary.startedAt||p.completed_at>Date.now()||claudeRecoveryWorkChanged(peer,p.completed_at))return;
      return{binding:{key,epoch:binding.epoch},boundary:{...boundary,completedAt:p.completed_at},receipt};
    };
    const before=current();if(!before||(await probeProcesses([before.receipt.native],1500))[0]!=='alive')return{};

    const after=current();
    if(!after||after.binding.epoch!==before.binding.epoch||after.boundary.floorAt!==before.boundary.floorAt||after.boundary.endedAt!==before.boundary.endedAt||after.boundary.startedAt!==before.boundary.startedAt)return{};

    if(p.blocker)return{human_message:'nxbridge 正在恢复本窗口的连接，等'+reloadBlockerLabel(p.blocker)+'结束后会自动完成；消息保留原状态。',
      model_message:'nxbridge is restoring this window\'s connection; it completes automatically after the background '+
        reloadBlockerLabel(p.blocker,'en')+' finishes. Messages keep their recorded state.'};
    return{binding:after.binding,boundary:after.boundary};
  }
  private claudeContextFault(input:RegisterInput,error:BridgeError,credential:unknown):BridgeError{
    const window=registrationWindow(input),at=input.boundaryStartedAt;
    if(!window||at===undefined||input.endpoint.modRevision!==MOD_REVISION)return Object.assign(error,CLAUDE_CONTEXT_UNVERIFIED);
    const binding=this.store.bindings.get(windowKey(window)),peer=binding?.active?this.store.getPeer(binding.peerId):undefined;
    if(!binding||!peer||!this.enabled(peer.id)||input.expectedBinding&&
      (input.expectedBinding.key!==binding.key||input.expectedBinding.epoch!==binding.epoch)||input.expectedContextRecovery)
      return Object.assign(error,CLAUDE_CONTEXT_UNVERIFIED);
    const boundary=claudeRecoveryBoundary(binding),same=binding.sessionId===input.sessionId,endpoint=this.store.endpoint(peer.id);
    let direct=false;
    try{
      const receipt=readModReadReceipt(this.home,credential,true);
      direct=receipt.composer===true&&receipt.revision===MOD_REVISION&&receipt.sessionId===input.sessionId&&
        windowKey({host:'claude',configHome:receipt.configHome,...receipt.native})===binding.key&&
        (!receipt.binding||receipt.binding.key===binding.key&&receipt.binding.epoch===binding.epoch);
    }catch{}
    const canRecover=direct&&endpoint?.active&&endpoint.mode==='claude-inbox'&&endpoint.bindingEpoch===binding.epoch&&endpoint.pid===binding.pid&&endpoint.procStart===binding.procStart;

    const awaiting=awaitingClaudeStart(binding),expired=binding.transitioning&&binding.contextEndAt!==undefined&&!awaiting;

    if(awaiting)return Object.assign(error,{
      user_text:'Claude 正在切换会话，nxbridge 稍后会自动接上新会话。',
      model_message:'Claude is switching sessions; nxbridge is waiting for the native start. This call did not run. Resend it after the switch completes if still needed.',
    });

    if(same&&canRecover&&boundary&&at<boundary.floorAt)return Object.assign(error,{
      user_text:'nxbridge 正在恢复本窗口的连接。Claude 正常结束一轮且窗口空闲后会自动恢复，消息保留原状态。',
      model_message:'This call did not run. nxbridge reconnects automatically after this turn ends; resend it then if still needed.',
      recoverable:true,uncertain:false,
    });
    if(peer.owner==='nxbridge'){
      if(direct&&(same||expired)&&(!binding.transitioning||expired)){
        const key='claudeContextHold:'+peer.id,scope=this.claudeContextHoldScope(peer,binding);
        if(this.store.setting<string>(key)!==scope)
          this.store.faults.sync('claude_context_hold:'+peer.id,()=>this.store.setSetting(key,scope));

        const hold=managedClaudeContextHold(peer.name,binding.sessionId);
        return Object.assign(error,{user_text:hold.zh,model_message:'This call did not run. '+hold.en});
      }

      return Object.assign(error,{
        user_text:`nxbridge 无法确认后台 Claude「${peer.name}」的当前会话，消息保留原状态。目前无法自动恢复。`,
        model_message:`This call did not run. nxbridge cannot verify the current session of background Claude "${peer.name}". Messages keep their recorded state. Automatic recovery is not currently available.`,
      });
    }
    if(peer.owner==='user'&&(same||expired&&direct)&&/^[a-zA-Z0-9_-]+$/.test(input.sessionId)){
      if(!direct)try{

        assertClaudeSession(window.configHome,input.sessionId,window);
      }catch{return Object.assign(error,CLAUDE_CONTEXT_UNVERIFIED);}

      return Object.assign(error,{
        user_text:`nxbridge 无法确认这次会话切换，不能自动恢复本窗口的连接。请在 Claude 空闲时关闭这个窗口，再运行 claude --resume ${input.sessionId} 接着当前会话。`,
        model_message:`nxbridge could not verify this Claude session transition. This call did not run. Ask the user to close this window when idle and run claude --resume ${input.sessionId}.`,
      });
    }
    return Object.assign(error,CLAUDE_CONTEXT_UNVERIFIED);
  }
  private claudeContextHoldScope(peer:Peer,binding:SessionBinding):string{
    const group=this.store.cooperationFor(peer.id),endpoint=this.store.endpoint(peer.id);
    return JSON.stringify([binding.key,binding.epoch,binding.sessionId,endpoint?.epoch,endpoint?.bindingEpoch,endpoint?.active,group?.id,group?.membershipId]);
  }
  private claudeContextHold(peer:Peer){
    if(peer.host!=='claude'||peer.owner!=='nxbridge'||peer.state==='offline'||!this.enabled(peer.id))return;
    const hold=this.store.setting<string>('claudeContextHold:'+peer.id),current=hold?this.store.bindings.current(peer.id):undefined;
    const binding=current?this.store.bindings.get(current.key):undefined;
    if(!binding?.active||binding.transitioning&&(binding.contextEndAt===undefined||awaitingClaudeStart(binding))||binding.sessionId!==peer.sessionId)return;
    const legacy=()=>{
      try{const scope:unknown=JSON.parse(hold!);
        return Array.isArray(scope)&&scope.length===13?JSON.stringify([...scope.slice(0,3),...scope.slice(8)]):undefined;
      }catch{return;}
    };
    const scope=this.claudeContextHoldScope(peer,binding);
    if(scope!==hold&&scope!==legacy())return;
    return managedClaudeContextHold(peer.name,binding.sessionId);
  }
  private composerVerified(actor:Actor,credential:unknown,disabledPeer?:Peer):boolean{
    if(actor.host!=='claude'||actor.via)return false;
    try{

      if(disabledPeer?.enabled===false){
        const receipt=readModReadReceipt(this.home,credential),disabled=disabledMember(this.home,{host:'claude',sessionId:receipt.sessionId,...receipt.native,configHome:receipt.configHome});
        return !!receipt.composer&&disabled?.peerId===disabledPeer.id&&disabled.windows.some(window=>window.pid===receipt.native.pid&&window.procStart===receipt.native.procStart);
      }
      const receipt=bindModReadReceipt(this.home,credential,actor.sessionId,actor.binding);
      if(!receipt.composer)return false;
      this.modReadPeer(actor,receipt);return true;
    }catch{return false;}
  }
  private requireComposer(actor:Actor,credential:unknown,disabledPeer?:Peer):void{
    const peer=disabledPeer??this.actor(actor),endpoint=this.store.endpoint(peer.id);

    if(!actor.via&&endpoint?.modRevision!==undefined&&endpoint.modRevision!==MOD_REVISION)return;
    if(!this.composerVerified(actor,credential,disabledPeer))throw new BridgeError('composer_unverified','这个窗口没能确认这条命令是你本人输入的，没有执行。请在这个窗口输入 /reload-plugins 重新加载插件，或关闭后重新打开窗口（/resume 可回到原会话），再输入一次命令。');
  }
  private async modWrite(input:Record<string,unknown>,actor:Actor,receipt:ModReadReceipt,endpointEpoch:string,admit:()=>void):Promise<unknown>{
    const binding=input.binding as Actor['binding'];
    if(input.sessionId!==receipt.sessionId||input.contextStart!==false||!binding||binding.key!==actor.binding?.key||binding.epoch!==actor.binding.epoch)throw new BridgeError('session_changed','Mod 写入上下文已改变。');
    if(!path.isAbsolute(receipt.configHome)||process.platform==='win32'&&/^(?:\\\\|\/\/)/.test(receipt.configHome))throw new BridgeError('hook_identity_unavailable','此配置目录须由 Mod 进程直接核验。');
    const deadline=performance.now()+9000;
    const identity=await claudeIdentity(receipt.sessionId,{pid:receipt.native.pid,home:receipt.configHome,timeout:2000,...(process.platform==='win32'?{readNative:()=>{this.hookIdentity??=new WindowsIdentitySession(this.home);return this.hookIdentity.read(receipt.native.pid,2000,false,'claude');}}:{})});
    const {endpoint}=this.modReadPeer(actor,receipt,endpointEpoch);
    if(!endpoint.configHome||identity.pid!==receipt.native.pid||identity.native.startedAt!==receipt.native.procStart||input.inbox!==endpoint.address||input.mod_revision!==receipt.revision)throw new BridgeError('unverified_identity','Mod 写能力不属于当前原生窗口。');
    admit();
    return mod(input,{home:this.home,configHome:endpoint.configHome!,identity,request:async<T>(method:string,params:unknown,options:Parameters<ModExecution['request']>[2])=>{
      const timeout=remainingTime(deadline,options?.timeout??130000);let timer:NodeJS.Timeout|undefined;
      try{return await Promise.race([this.dispatchAdmitted(method,params) as Promise<T>,new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new DeliveryError('timeout','Mod 本地调用超时，结果尚未确认。',true)),timeout);})]);}
      finally{clearTimeout(timer);}
    }});
  }
  private async modRead(actor:Actor,operation:ModReadOperation,receipt:ModReadReceipt,endpointEpoch:string,nativeHealth?:TurnHealth):Promise<unknown>{
    const {peer,endpoint:ownEndpoint}=this.modReadPeer(actor,receipt,endpointEpoch),pair=this.store.pairFor(peer.id);
    if(!this.enabled(peer.id))return operation==='monitor'?{...this.offResult(peer),notices:[]}:this.offResult(peer);

    return this.codexHooks.withConfigObservation(()=>this.store.transaction(()=>{
    if(nativeHealth){
      const prior=ownEndpoint.nativeHealth,fresh=!prior||nativeHealth.lastEventAt>prior.lastEventAt;
      const newerMeasure=nativeHealth.claudeRateLimits&&nativeHealth.claudeRateLimits.at<=(Date.now()+1000)&&
        nativeHealth.claudeRateLimits.at>(prior?.claudeRateLimits?.at??-Infinity)?nativeHealth.claudeRateLimits:undefined;
      if(fresh||newerMeasure){
        const observed={...(fresh?nativeHealth:prior!),source:'native-mod' as const,claudeRateLimits:newerMeasure??prior?.claudeRateLimits};
        this.store.saveEndpoint({...ownEndpoint,nativeHealth:observed});
        if(newerMeasure)this.providerPauses.observeClaudeMeasure(peer,ownEndpoint,observed);
        if(fresh){
          this.turnEnds.native(peer,nativeHealth);
          this.roomServices?.rejectImage(peer,ownEndpoint,nativeHealth);
          this.providerPauses.observeClaude(peer,ownEndpoint,observed);
        }
      }
    }
    this.pairAnomalies.integration(peer,{mod:true,modVersion:ownEndpoint.modVersion,modRevision:receipt.revision});
    const group=this.store.cooperationFor(peer.id);
    if(operation==='monitor'){
      if(group?.kind==='room'){
        if(!this.roomCoordinator||group.paused||this.groupNoticesHeld(peer))return{notices:[]};
        return{notices:[...this.store.contextNotices(peer.id).map(n=>({id:n.id,source:'context_rotation',wake:false})),
          ...this.passiveRoomNotices(peer).map(noticeSignal)]};
      }
      const changed=changeNotices(this.store,peer,{admit:false});if(changed.length)return{notices:changed};
      const loss=pairLoss(this.store,peer);if(loss)return{notices:lossNotices(this.store,peer,loss,{admit:false})};
      if(!pair||pair.paused||['paused','needsHuman','offline'].includes(peer.state))return{notices:[]};

      this.runtimeHealth.refreshNoticeConditions(pair,'mod_monitor');
      const recovery=this.runtimeHealth.outageRecovery(peer,false);
      return{notices:[...this.store.contextNotices(peer.id).map(n=>({id:n.id,source:'context_rotation',wake:false})),...this.deliveryHealth.peek(pair.id,peer.id).filter(n=>!n.readyOnly||this.turnEnds.ready(pair)).map(noticeSignal),...(recovery?[noticeSignal(recovery)]:[])]};
    }
    const partner=pair?this.store.peer(pair.codex):undefined,endpoint=partner?this.store.endpoint(partner.id):undefined,loss=!pair?pairLossView(this.store,peer,this.config):undefined;
    const permission=pair?permissionGuidance(partner!,peer,ownEndpoint):undefined;

    const member=(value:Peer)=>{
      const {health,native_issue,...facts}=this.memberFacts(value);
      return{id:value.id,state:value.state,...facts,...(native_issue&&native_issue.kind!=='tool_failed'?{native_issue}:{}),...(health?{health:{state:health.state,progressEvidence:health.progressEvidence,...(health.retry?{retry:health.retry}:{}),...(health.modelRequest?{modelRequest:health.modelRequest}:{})}}:{})};
    };
    const ids=partner?[peer.id,partner.id]:[peer.id],formation=this.formationStatus(peer);
    const windowRecovery=!group?this.windowRecovery.status(peer.id):undefined;
    const continuation=group?.kind==='room'?undefined:this.continuationStatus(peer,windowRecovery);
    const status={
      self:member(peer),incidents:this.runtimeHealth.incidentViews(ids),
      ...(continuation?{problems:[continuation],status_bar:{user:continuation.zh}}:{}),
      ...(windowRecovery?{window_recovery:windowRecovery}:{}),
      ...formation,
      integrationIssues:this.integrationIssues(ids,false,false,group?.kind==='room'),
      ...reloadStatusView(this.store,peer,this.pairAnomalies.modStale(peer)?.evidence,MOD_REVISION,true),
    };
    if(group?.kind==='room'&&this.roomCoordinator){
      const old=this.store.legacyPairFor(peer.id);
      const view=redactDiagnosticView({...this.roomStatus(actor,undefined,true,formation),...status,paired:!!old,
        ...(old?{partner:member(this.store.peer(old.codex)),paused:group.paused}:{})});

      if(Buffer.byteLength(JSON.stringify(view))>32768&&'problems'in view){
        const {lines:_lines,problems:_problems,...brief}=view;
        return brief;
      }
      return view;
    }
    return{...status,completion_guard:this.turnEnds.status(peer),notes:this.runtimeHealth.incidentNotes(partner?[partner.id]:[],peer.id),paired:!!pair,...(loss?{pair_lost:loss}:{}),...(permission?{permission_guidance:permission}:{}),...(pair?{paused:pair.paused,waiting_context:(this.store.bindings.current(partner!.id)?.transitioning===true||endpoint?.pendingContext===true)&&this.store.pendingCount(partner!.id)>0,partner:member(partner!),...this.stuckSessionResult(peer,pair)}:{}),
      ...(pair&&this.roomServices?{native_requests:this.roomServices.nativeUser.status(peer.id)}:{}),
      ...(pair?{delivery_admission:this.runtimeHealth.deliveryAdmission(peer,pair)}:{})};
    }));
  }
  private deferOutdatedServiceNotice():boolean{
    if(this.handoffInProgress())return true;
    if(this.noticeStartupReservation===undefined){

      this.noticeStartupReservation=this.observeStartupReservationNotice();
      setImmediate(()=>{this.noticeStartupReservation=undefined;}).unref();
    }
    return this.noticeStartupReservation;
  }
  private integrationIssues(ids:readonly string[],includeMessage=false,global=false,strictScope=false){
    const configs=this.codexHooks.configIssues(global?undefined:ids,false,strictScope),runtimes=this.codexHooks.runtimeIssues(ids);
    const issues=this.store.faults.map('status_integration',[...ids],id=>id,peerId=>this.runtimeHealth.integrationIssues(peerId,includeMessage)).flat().filter(issue=>{
      if(issue.code==='hooks_refresh_pending')return false;
      if(issue.code==='hooks_restart_required'&&'owner'in issue&&issue.owner==='user'&&configs.some(config=>config.code==='hooks_restart_required'&&config.user_windows.some(window=>window.peer_id===issue.peerId&&window.certainty==='confirmed')))return false;
      if(issue.code!=='hooks_trust_required')return true;
      const peer=this.store.peer(issue.peerId),configHome=this.runtimeEndpoint(peer.id)?.configHome??this.config.codexHome;
      return !configHome||!configs.some(config=>config.code==='hooks_trust_required'&&sameDirectory(config.config_home,configHome));
    });
    const roomMembers=global||strictScope?ids:[...new Set(ids.flatMap(id=>{const room=this.store.cooperationFor(id);return room?.kind==='room'?this.store.cooperationMembers(room.id):[id];}))];
    const restarts=roomMembers.flatMap(peerId=>{
      const peer=this.store.peer(peerId),state=this.memberLifecycle.modRefreshStatus(peer);
      if(!state?.status_text)return[];
      const {status_text,...progress}=state;
      return[{peerId,host:peer.host,code:'claude_mod_restart',...progress,human_message:status_text.zh,model_message:status_text.en,
        ...(includeMessage?{message:status_text.zh}:{})}];
    });
    return[...issues.filter(issue=>issue.code!=='mod_stale'||!restarts.some(state=>state.peerId===issue.peerId)),...restarts,...configs,...runtimes];
  }
  codexHookAutoRefresh():boolean{return process.platform!=='win32'||this.runtime?.windowsIndependent===true;}

  private memberFacts(peer:Peer){
    const readFacts=()=>{
      const health=this.runtimeHealth.peerHealth(peer),recovery=this.memberLifecycle.recoveryStatus(peer),change=this.takeoverPermissions.view(peer),refresh=this.memberLifecycle.modRefreshStatus(peer);
      const rulesGap=currentMemberEndpoint(this.store,peer)?.neutralRulesGap,contextHold=this.claudeContextHold(peer);
      const status_text=change&&takeoverPermissionStatus(change,{host:peer.host,member_id:peer.id});
      return{enabled:this.enabled(peer.id),...this.providerFacts(peer),...(rulesGap?{rules_gap:rulesGap}:{}),...(contextHold?{claude_context_hold:contextHold}:{}),...this.runtimeHealth.deliveryGuidance(peer,undefined,{health}),...(recovery?{recovery}:{}),...(refresh?{mod_reload_restart:refresh}:{}),...(health?.nativeIssue?{native_issue:health.nativeIssue}:{}),...(health?{health}:{}),
        partner_profile:this.profiles.view(peer),...(change?{permission_change:{...change,...(status_text?{status_text}:{})}}:{}),completion_guard:this.turnEnds.status(peer)};
    };
    let facts:ReturnType<typeof readFacts>|undefined;
    this.store.faults.sync('member_facts:'+peer.id,()=>{facts=readFacts();});
    const unavailable:Partial<ReturnType<typeof readFacts>>&{enabled:boolean;state:'unknown';diagnosticUnavailable:true}=
      {enabled:this.enabled(peer.id),state:'unknown',diagnosticUnavailable:true};
    return facts??unavailable;
  }
  private stuckSessionResult(peer:Peer,pair:Pair){
    const stuck=this.store.setting<{pairId:string;incidentId:string;line:string}>('codexRecycleUserLine:'+peer.id);
    return stuck?.pairId===pair.id?{stuck_session_result:{id:stuck.incidentId,line:stuck.line}}:{};
  }
  status(actor?:Actor,options?:{heartbeat?:boolean}):unknown{return redactDiagnosticView(this.statusSnapshot(actor,options));}
  private duplicateRuntimeStatus(ids:string[]){
    const records=managedRuntimes(this.home),endpoints=this.store.endpoints();
    return ids.flatMap(id=>{
      const pending=records.filter(({value})=>value.peerId===id&&!value.nativeExited);
      if(pending.length<2)return[];
      const peer=this.store.peer(id),bound=boundCodexRuntime(peer,endpoints,records);
      return[{member_id:id,retained_runtime_id:bound?.keeper.id??null,others:pending.filter(({value})=>value.id!==bound?.keeper.id).map(({value})=>({runtime_id:value.id,state:value.state,
        ...(!supportsDuplicateCodexStop(value)||bound&&!supportsDuplicateCodexKeeper(bound.keeper)?{retirement_hold:'runtime_duplicate_endpoint_unverified'}:{})}))}];
    });
  }
  private statusSnapshot(actor?:Actor,options?:{heartbeat?:boolean}):unknown {
    for(const pair of this.store.pairs())this.store.faults.sync('subagent_hold:'+pair.codex,()=>this.refreshSubagentHold(this.store.peer(pair.codex)));
    const retirements=Object.entries(this.memberLifecycle.retirements()).map(([peerId,value])=>retirementStatus(peerId,value));
    const background=claudeBackground(this.home,this.config),observer=actor?this.actor(actor):undefined,pairScope=observer?this.store.pairFor(observer.id):undefined;
    const outgoing=observer&&this.runtimeHealth.staleDeliveryNote(observer),observerRoom=observer&&this.store.cooperationFor(observer.id);
    const ids=(observer?observerRoom?.kind==='room'?this.store.cooperationMembers(observerRoom.id):pairScope?pairMemberIds(pairScope):[observer.id]:this.store.peers().map(peer=>peer.id)).filter(id=>this.enabled(id));
    const capability={identityIssues:this.store.faults.map('status_identity',ids,id=>id,peerId=>{const issue=this.store.setting('codexIdentity:'+peerId);return issue?[{peerId,...issue as object}]:[];}).flat(),...(background?{claudeBackground:background}:{}),pluginCaches:installedCacheStatus(this.home),processProbes:processProbeStatus(),processAncestry:processAncestryStatus(),...(this.resources?{resources:this.resources.snapshot()}:{}),integrationIssues:this.integrationIssues(ids,true,!observer,observerRoom?.kind==='room'),
      ...(observer?.host==='claude'&&this.enabled(observer.id)?reloadStatusView(this.store,observer,this.pairAnomalies.modStale(observer)?.evidence,MOD_REVISION,options?.heartbeat===true):{})};
    this.store.faults.sync('status_runtime_duplicates',()=>{const rows=this.duplicateRuntimeStatus(ids);if(rows.length)Object.assign(capability,{runtime_duplicates:rows});});
    if(this.roomCoordinator)Object.assign(capability,actor?{capabilities:this.roomCoordinator.capabilities}:this.roomCoordinator.capabilities);
    const notes=this.runtimeHealth.incidentNotes(ids,observer?.id);

    const retiredScopeIds=observer?new Set<string>(ids):undefined;
    if(observer&&retiredScopeIds){
      const coop=this.store.cooperationFor(observer.id);
      const former=coop?[...this.store.rooms.members(coop.id,true).filter(m=>m.leftAt!==null),...this.store.rooms.previousMembers(observer.id)]:this.store.rooms.previousMembers(observer.id);
      for(const row of former){
        const peer=this.store.getPeer(row.peerId);
        if(peer?.owner==='nxbridge')retiredScopeIds.add(peer.id);
      }
    }
    const incidents=this.runtimeHealth.incidentViews(ids);

    const reads=ids.flatMap(id=>{const value=this.store.setting<{sessionId?:string}>('modReadDiagnostic:'+id);return value?.sessionId===this.store.peer(id).sessionId?[value]:[];});
    if(reads.length)Object.assign(capability,{mod_read_diagnostics:reads});
    Object.assign(capability,{retirements:retiredScopeIds?retirements.filter(value=>retiredScopeIds.has(value.peerId)):retirements,incidents,notes:outgoing?[outgoing,...notes]:notes,rpc:this.adapters.codex.rpcMetrics?.(),degraded:this.store.faults.status().filter(value=>value.degraded).map(value=>actor?{stage:value.stage.split(':')[0],count:value.count,retryAt:value.retryAt}:value),outageLedger:brokerOutageDiagnostic(this.home)});
    Object.assign(capability,{codexHookAutoRefresh:this.codexHookAutoRefresh(),startupRoutes:[...this.startupRoutes.status(ids),...this.turnEnds.startupStatus(ids)],hookTimings:ids.flatMap(id=>{const timing=this.pairAnomalies.hookTimings(this.store.peer(id));return timing?[timing]:[];})});
    if(!observer)Object.assign(capability,{managedRecovery:this.store.faults.map('status_recovery',ids,id=>id,id=>{
      const peer=this.store.peer(id),incident=this.managedRecovery.get(id);
      const value=incident&&this.memberLifecycle.publicRecoveryIncident(peer,incident);
      return value&&value.sessionId===peer.sessionId&&value.state!=='closed'?[{peer_id:id,state:value.state,precondition:value.preconditionCode,attempts:value.attempts.length,since:value.openedAt}]:[];
    }).flat()});
    const frozen=frozenProfileStatus(this.home,this.config),profileWarnings=[...this.config.profileWarnings??[],...frozen.warnings,...this.profiles.warnings()];Object.assign(capability,{configurationReload:this.configurationReload.status,frozen_profiles:frozen.profiles,...(profileWarnings.length?{profile_warnings:profileWarnings}:{})});
    const describePeer=(p:Peer,formation?:ReturnType<Broker['formationStatus']>)=>{
      const facts=this.memberFacts(p);if('diagnosticUnavailable'in facts)return{...p,...facts};
      const binding=this.store.bindings.current(p.id),endpoint=this.store.endpoint(p.id),child=p.host==='claude'?claudeChild(this.home,p.id):undefined,budget=endpoint?this.providerRetries.get(endpoint.address):undefined;
      const inForeground=this.isForegroundOpen(p);
      return{...p,permission_facts:permissionFacts(p,endpoint),...facts,...(formation??this.formationStatus(p)),...(inForeground?{in_foreground:true}:{}),...(p.host==='codex'?{nativeHistory:this.store.setting('codexHistoryCompatibility:'+p.id),directDelivery:this.codexDirect.status(p.id)}:{}),...(binding?{context:{sessionId:binding.sessionId,epoch:binding.epoch,transitioning:binding.transitioning,lineage:this.store.bindings.lineage(p.id)}}:{}),...(budget?{retryBudget:budget}:{}),...(child?{backgroundMode:'child',worker:{phase:child.phase,pid:child.worker?.pid,nativePid:child.native?.pid,configHome:child.configHome,...(child.human?{human:child.human}:{}),...(child.error?{error:child.error}:{})},takeoverCommand:`nxbridge open claude --member ${p.id}`+(p.state==='busy'?' --interrupt':'')}:{})};
    };
    const withHealth=(peer:Peer,formation?:ReturnType<Broker['formationStatus']>)=>{
      let result:ReturnType<typeof describePeer>|undefined;
      let additional:{transport_migration?:unknown;childCompletions?:ReturnType<SubagentCompletions['status']>&{hold?:{reason?:string;observing?:boolean}|null}}={};
      this.store.faults.sync('status:'+peer.id,()=>{
        const children=this.subagentCompletions.status(peer),transport=this.memberLifecycle.transportStatus(peer);
        result=describePeer(peer,formation);
        additional={...(transport?{transport_migration:transport}:{}),...(children?{childCompletions:{...children,hold:this.pairAnomalies.evidence(peer).subagentHold??null}}:{})};
      });return{...(result??{...peer,state:'unknown' as const,diagnosticUnavailable:true}),...additional,host_enabled:hostEnabled(this.config,peer.host)};
    };
    if(!actor){
      const pairs=this.store.pairs().map(pair=>({...pair,pending:this.store.pairPendingCount(pair.id),...(this.roomCoordinator?{revision:this.store.rooms.room(pair.id)?.revision}:{})}));
      const rawPeers=this.store.peers(),peers=rawPeers.map(peer=>withHealth(peer)),byId=new Map(peers.map(peer=>[peer.id,peer]));
      const roomIds=new Set<string>();
      const rooms=this.roomCoordinator&&this.store.rooms.activeGroups().map(room=>{
        const members=this.roomCoordinator!.memberViews(room.id,undefined,false);
        const agy=this.roomServices?.agy.status(room.id);
        if(room.kind!=='room')return{...room,members,questions:this.store.pendingQuestionsInRoom(room.id),...(agy?{agy}:{})};
        const facts=members.map(member=>{
          roomIds.add(member.member_id);
          const peer=byId.get(member.member_id)!;
          return{...peer,...member,health:'health'in peer?peer.health:undefined};
        });
        const agy_enrollments=members.flatMap(member=>{
          const peer=byId.get(member.member_id);
          return peer&&'agy_enrollment'in peer&&peer.agy_enrollment?[peer.agy_enrollment]:[];
        });
        const {problems}=projectStatus({quietClock:this.statusQuietClock,room,members:facts,agy,agy_enrollments,incidents,
          integrationIssues:capability.integrationIssues.filter(issue=>'peerId'in issue)});
        const roster=members.map((member,index)=>{
          const health=facts[index]?.health;
          return{...member,...(health?{health:{state:health.state,completion:health.completion,modelRequest:health.modelRequest}}:{})};
        });
        return{...room,members:roster,problems,questions:this.store.pendingQuestionsInRoom(room.id),...(agy?{agy}:{})};
      });
      const otherMembers=peers.filter(peer=>!roomIds.has(peer.id)&&['root','fork'].includes(peer.kind)).map(peer=>({
        ...peer,member_id:peer.id,address:peer.id,enabled:peer.enabled!==false&&peer.host_enabled,
      }));
      const {problems:otherProblems}=projectStatus({quietClock:this.statusQuietClock,members:otherMembers,incidents,integrationIssues:capability.integrationIssues});
      const problems=[...(rooms??[]).flatMap(room=>'problems'in room?room.problems??[]:[]),...otherProblems,
        ...rawPeers.flatMap(peer=>{
          const problem=this.continuationStatus(peer,this.store.cooperationFor(peer.id)?undefined:this.windowRecovery.status(peer.id));
          return problem?.member_id===peer.id?[problem]:[];
        })];
      return{pairs,...(rooms?{rooms}:{}),problems,...(pairs.length<=1?{pair:pairs[0]??null}:{}),peers,
        lostPairs:this.store.faults.map('status_loss',rawPeers,peer=>peer.id,peer=>{const loss=pairLossView(this.store,peer,this.config);return loss?[{...loss,member_id:peer.id,member_name:peer.name}]:[];}).flat(),
        bindings:this.store.bindings.all(),endpoints:this.store.endpoints(),messages:this.store.messages(100),questions:this.store.questions(),degraded:this.store.faults.status(),
        communicationTips:this.store.faults.map('status_tips',rawPeers,peer=>peer.id,p=>{const stats=this.communicationTips.summary(p.id);return stats?[{peerId:p.id,host:p.host,...stats}]:[];}).flat(),
        capabilities:{compatibilityWake:this.config.compatibilityWake,hookObserved:this.store.setting('lastHook')??null,...capability}};
    }
    const peer=observer!,pair=pairScope,cooperation=this.store.cooperationFor(peer.id);
    if(this.roomCoordinator&&cooperation?.kind==='room'){
      const formation=this.formationStatus(peer);
      const status=this.roomStatus(actor,{incidents,integrationIssues:capability.integrationIssues},false,formation),room=status.room,now=Date.now();
      const outbound=!options?.heartbeat&&room&&status.members&&cooperation.membershipId&&roomOutboundStatus(
        this.store.rooms.outboundFacts(room.id,cooperation.membershipId,this.roomServices?.outboundActiveDelivery(
          room.id,status.members.find(member=>member.host==='agy'&&member.member_id!==peer.id))),status.members,
        id=>this.roomOutboundReason(room,this.store.peer(id),now));
      return{self:withHealth(peer,formation),...capability,...status,...(outbound?{outbound}:{})};
    }
    const windowRecovery=!cooperation?this.windowRecovery.status(peer.id):undefined;
    const continuation=this.continuationStatus(peer,windowRecovery),problems=continuation?{problems:[continuation],status_bar:{user:continuation.zh}}:{};
    if(!pair||!pairMemberIds(pair).includes(peer.id)){
      const loss=pairLossView(this.store,peer,this.config);
      return{paired:false,self:withHealth(peer),...capability,...problems,...(loss?{pair_lost:loss}:windowRecovery?{}:{notice:'需要协作时可直接发信；已有窗口必须由人明确选择，没有候选时才按配置新建后台搭档。'}),
        ...(windowRecovery?{window_recovery:windowRecovery}:{}),communicationTips:this.communicationTips.summary(peer.id)};
    }
    const partner=this.store.peer(partnerOf(pair,peer.id));
    const permission=permissionGuidance(this.store.peer(pair.codex),this.store.peer(pair.claude),this.store.endpoint(pair.claude));
    return{paired:true,pair_id:pair.id,paused:pair.paused,self:withHealth(peer),partner:withHealth(partner),...(permission?{permission_guidance:permission}:{}),delivery_admission:this.runtimeHealth.deliveryAdmission(peer,pair),waiting_context:(this.store.bindings.current(partner.id)?.transitioning===true||this.store.endpoint(partner.id)?.pendingContext===true)&&this.store.pendingCount(partner.id)>0,...capability,communicationTips:this.communicationTips.summary(peer.id),receive_mode:this.store.endpoint(peer.id)?.mode??'unavailable',pending:this.store.pendingCount(peer.id),questions:this.store.pendingQuestionsInRoom(pair.id).filter(q=>q.from===peer.id||q.to===peer.id).map(q=>this.questions.view(peer,q.id)),
      ...problems,...(this.roomServices?{native_requests:this.roomServices.nativeUser.status(peer.id)}:{}),
      ...(this.engineAdmission?{promotion_hold:this.store.rooms.promotionHold(pair.id)}:{}),
      ...this.stuckSessionResult(peer,pair)};
  }
  receive(actor:Actor):unknown {
    const peer=this.partnerActor(actor),pair=this.store.pairFor(peer.id);
    if(!this.enabled(peer.id))return{...this.offResult(peer),messages:[]};
    if(this.store.cooperationFor(peer.id)?.kind==='room'){
      if(!this.roomServices)throw new BridgeError('room_unavailable','当前协调器尚未准备好房间收件入口。');
      return this.roomServices.runtime.received(actor,peer);
    }
    if(!pair||!pairMemberIds(pair).includes(peer.id))throw new BridgeError('unpaired','当前窗口不是已配对成员。');
    if(this.providerPauses.waiting(peer))return{messages:[],status:'held',reason:'provider_paused'};
    if(!this.enabled(pair.claude)||!this.enabled(pair.codex))return{...this.offResult(this.store.peer(!this.enabled(pair.claude)?pair.claude:pair.codex)),messages:[]};
    if(this.takeoverPermissions.holdsDelivery(peer.id))return{messages:[],status:'held',reason:'permission_restore_unverified'};
    if(hostingGate(this.store,peer))return{messages:[],status:'held',hosting:this.hostingStatus(peer)};
    if(this.profiles.blocks(peer))return{messages:[],status:'held',partner_profile:this.profiles.view(peer)};
    if(pair.paused||peer.state==='paused'||peer.state==='needsHuman')return{messages:[],status:'paused'};
    const activation=this.memberLifecycle.deliveryActivationHold(peer.id);if(activation)return{messages:[],status:'held',reason:activation};

    const endpoint=this.store.endpoint(peer.id);
    if(endpoint?.mode!=='embedded'&&!(peer.host==='codex'&&endpoint?.mode==='app-server'))return{status:'automatic'};
    const key=`receive:${peer.id}:${actor.binding?.epoch??actor.sessionId}:${actor.callId}`,cached=this.store.setting<{messages:{message:string}[];status:string}>(key);
    const result=cached??this.store.transaction(()=>{
      const selected=this.store.pending(peer.id),messages=[];
      let bytes=Buffer.byteLength(JSON.stringify({messages:[],status:'received'}));
      for(const m of selected){
        const body=this.deliveryBody(m);if(body===undefined)continue;
        const message=this.receivedMessage(m,body);
        const size=Buffer.byteLength(JSON.stringify(message))+(messages.length?1:0);

        if(messages.length&&bytes+size>RECEIVE_BATCH_BYTES)break;
        if(!this.store.claim(m.id))continue;
        messages.push(message);bytes+=size;this.store.transition(m.id,'unknown','取件结果已生成，等待宿主工具完成证据');
        if(messages.length===20)break;
      }
      const response={messages,status:'received'};this.store.setSetting(key,response);return response;
    });
    return{...result,messages:result.messages.map(m=>({...m,...fileHintFields(m.message,peer.cwd)}))};
  }
  private receivedMessage(message:Message,body:string){
    const control=this.pairControlDelivery(message),reply=this.store.pairReplyFacts(message)?.resolution;
    return control?receivedRoomMessage(this.store,control.original,control.delivery,body,{shortMessageId:false,shortRefs:true}):
      {message_id:message.id,from:modelPeerName(this.store.peer(message.from)),message:body,
        ...(reply?{reply_resolution:reply}:message.replyExpected?{reply_expected:true}:{}),
        ...(message.inReplyTo?{in_reply_to:message.inReplyTo}:{}),...(message.via?{via:message.via}:{})};
  }
  private pairControlDelivery(message:Message){
    const original=this.roomCoordinator&&this.store.rooms.message(message.id);
    if(original?.intent!=='operator'&&original?.intent!=='close')return;
    const delivery=this.store.rooms.deliveryFor(message.id,message.to);
    if(delivery)return{original,delivery};
  }
  private deliveryBody(message:Message):string|undefined{
    try{return this.references.message(message);}
    catch(error){
      if(!(error instanceof BridgeError)||error.code!=='ref_missing')throw error;

      this.store.transition(message.id,'expired',undefined,describeError(error));return undefined;
    }
  }
  private async checkCodexIdentities():Promise<void>{
    await this.restoreOwnedCodexRoutes();
    await Promise.allSettled(this.store.pairs().filter(pair=>!pair.paused).map(pair=>this.pumpStage('codex_identity:'+pair.codex,async()=>{
      const peer=this.store.peer(pair.codex),endpoint=this.store.endpoint(peer.id);
      if(this.startupBlocked(peer.id))return;
      if(!this.enabled(peer.id)||!peer.sessionId||!endpoint||endpoint.mode!=='app-server'||endpoint.daemon||this.memberLifecycle.isRetiring(peer.id)||this.memberLifecycle.isRestarting(peer.id)||['paused','needsHuman'].includes(peer.state)||this.memberLifecycle.retryPending(peer.id))return;
      const conflict=this.identityConflicts.get(peer.id),runtime=conflict?runtimeFor(this.home,{endpoint:endpoint.address})?.value:undefined;
      if(conflict&&runtime?.pid===conflict.pid&&runtime.procStart===conflict.procStart&&endpoint.address===conflict.endpoint){await this.migrateCodexIdentity(peer,endpoint,conflict.error);return;}
      this.identityConflicts.delete(peer.id);
      try{await this.adapters.codex.connect(endpoint.address);if(this.store.setting('codexIdentity:'+peer.id))this.store.setSetting('codexIdentity:'+peer.id,null);}
      catch(error){if(isCodexIdentityError(error))await this.migrateCodexIdentity(peer,endpoint,error);}
    })));
  }
  private async verifyCodexRestartHistory(peer:Peer,thread:CodexThread,guard:()=>void,confirmTailTurn?:ConfirmCodexTailTurn):Promise<Set<string>>{
    if(thread.id!==peer.sessionId)throw new BridgeError('delivery_unsettled','原生投递核验的会话不符，未停止运行时。');
    const verified=new Set<string>(),repairKey='codexHistoryRepair:'+peer.id;
    const finish=()=>{if(this.store.setting(repairKey))this.store.setSetting(repairKey,null);return verified;};
    if(!this.store.restartUnsettled(peer.id))return finish();
    const membership=this.store.cooperationFor(peer.id);
    if(membership?.kind==='room'&&membership.membershipId){
      if(!this.roomServices)throw new BridgeError('delivery_unsettled','房间投递核验尚未就绪，未停止原运行时。');
      for(const id of await this.roomServices.runtime.verifyCodexHooks(peer,thread.path,guard,confirmTailTurn))verified.add(id);
      guard();
      if(!this.store.restartUnsettled(peer.id,verified))return finish();
    }
    const attempts=this.codexDirect.status(peer.id)?.attempts??[],cursor=attempts.flatMap(attempt=>attempt.historyCursor?[attempt.historyCursor]:[]).sort((a,b)=>a.offset-b.offset)[0];

    const scan=this.store.setting<{sessionId:string;path:string;checkpoint:HistoryCheckpoint}>(repairKey);
    let resume=scan?.sessionId===peer.sessionId&&scan.path===thread.path?scan.checkpoint:undefined;
    let history:Awaited<ReturnType<typeof readCodexHistory>>;
    const unsettled=()=>history?.pending
      ?new RuntimeRecoveryHold('history_read_unverified','原会话记录暂时无法完整读取，原进程和消息已保留，稍后重新核验。')
      :new BridgeError('delivery_unsettled','旧投递缺少完整持久历史核验，未停止原运行时；未知消息保持原状，不会自动重发。');
    const readHistory=async()=>{guard();const value=await readCodexHistory(thread.path,peer.sessionId!,cursor?{cursor}:{checkpoint:true,resume});guard();return value;};
    let recoveryDeadline:number|undefined;
    do{
      if(recoveryDeadline!==undefined&&performance.now()>=recoveryDeadline)throw unsettled();
      history=await readHistory();

      if(history.pending&&!history.bytesRead){
        recoveryDeadline??=performance.now()+250;
        if(performance.now()<recoveryDeadline)history=await settleFileRead(readHistory,value=>value.pending===true&&!value.bytesRead,recoveryDeadline);
      }
      if(!cursor)this.store.setSetting(repairKey,history.checkpoint?{sessionId:peer.sessionId,path:thread.path,checkpoint:history.checkpoint}:null);
      if(history.status!=='supported'||!history.complete&&!history.bytesRead)throw unsettled();
      if(!history.complete){resume=history.checkpoint;await delay(0);}
    }while(!history.complete);
    const receipts=[...history.receipts,...(thread.turns??[]).flatMap(turn=>(turn.items??[]).flatMap((item:any)=>codexContextReceipts(item,turn.id)))];
    for(const receipt of receipts){
      this.observeCodexContext(peer,receipt,'重启前只读历史',{kind:'history'});
      if(!receipt.roomReceipt&&this.store.cooperationFor(peer.id)?.kind==='room')
        this.store.rooms.observeLegacyCodexDelivery(peer.id,thread.id,receipt.messageId,'重启前原生完整历史确认旧配对回执');
    }

    const messages=membership?.kind==='room'?this.store.recycleDeliveryFacts(membership.id,peer.id):this.store.reconcilable(peer.id);
    const otherContext=new Set(membership?.kind==='room'?this.store.rooms.legacyCodexDeliveries(peer.id).filter(({origin})=>origin.sessionId!==thread.id).map(({copy})=>copy.messageId):[]);
    for(const id of this.roomServices?.runtime.otherCodexContextClaims(peer)??[])otherContext.add(id);
    for(const message of messages)if(!otherContext.has(message.id)&&(!cursor||attempts.some(attempt=>attempt.id===message.id&&attempt.historyCursor))&&!receipts.some(receipt=>receipt.messageId===message.id))verified.add(message.id);
    return verified;
  }
  private async migrateCodexIdentity(peer:Peer,endpoint:Endpoint,error:BridgeError):Promise<void>{
    this.requireEnabled(peer);
    const key='codexIdentity:'+peer.id,pair=this.store.pairFor(peer.id);
    const hold=(reason:string)=>{const value=redactDiagnosticView({code:error.code,sessionId:peer.sessionId,endpoint:endpoint.address,message:'投递已暂停：'+reason});if(JSON.stringify(this.store.setting(key))!==JSON.stringify(value))this.store.setSetting(key,value);};
    if(!this.store.setting(key))hold(error.message);this.memberLifecycle.delayRetry(peer.id,30000);
    if(error.code!=='codex_identity_conflict'||peer.owner!=='nxbridge'||!localCodexEndpoint(this.home,endpoint.address)||endpoint.daemon)throw error;
    const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
    if(!runtime||runtime.peerId!==peer.id){hold('无法证明此端点是当前成员的专用后台；请在原生宿主中完成重载。');throw error;}
    const previous=this.identityConflicts.get(peer.id),conflict={endpoint:endpoint.address,pid:runtime.pid!,procStart:runtime.procStart!,error,attempts:previous&&previous.pid===runtime.pid&&previous.procStart===runtime.procStart?previous.attempts:0};
    this.identityConflicts.set(peer.id,conflict);
    const verifiedDeliveries=new Set<string>();
    const verifyDelivery:VerifyCodexRestartDeliveries=async(thread,_children,confirmTailTurn)=>{
      for(const id of await this.verifyCodexRestartHistory(peer,thread,()=>guard(false),confirmTailTurn))verifiedDeliveries.add(id);
    };
    const guard=(checkDelivery=true)=>{
      if(!pair||this.store.pairFor(peer.id)?.paused||this.memberLifecycle.isRetiring(peer.id)||this.store.bindings.current(peer.id)?.transitioning||this.store.endpoint(peer.id)?.pendingContext)throw new BridgeError('session_changed','配对或上下文正在变化，等待稳定后迁移。');
      this.restartGuard(peer,endpoint,pair,checkDelivery,undefined,{identityMigration:true,absent:verifiedDeliveries});
    };
    if(this.memberLifecycle.isRestarting(peer.id))throw error;
    const releaseRestart=this.memberLifecycle.beginRestart(peer.id);
    try{
      await withCodexRestartTiming({kind:'identity_migration',brokerGeneration:this.runtime?.generation},timing=>this.store.event('codex.restart.timing',timing),async()=>{
        traceCodexRestartTarget(peer,endpoint);timeCodexRestart('guard',()=>guard(false));

        const result=await this.adapters.codex.restart(peer,endpoint,stage=>timeCodexRestart('guard',()=>guard(stage!=='prepare')),{identityMigration:true,requesterSession:codexRequester(this.store,peer),verifyDelivery});
        traceCodexRestartReplacement(undefined,result.pid);
        timeCodexRestart('broker_post_ack',()=>{
          this.store.deactivate(peer.id,endpoint.epoch);this.store.setSetting(key,null);
          for(const id of verifiedDeliveries)this.store.retireQueuedDelivery(id,'旧运行时已空闲且原生队列已核验为空；身份迁移后投递状态保留为未知，不自动重发。');
          if(verifiedDeliveries.size){
            const verified=new Map(this.store.reconcilable(peer.id).filter(({id})=>verifiedDeliveries.has(id)).map(({id})=>{
              const {attempts,updatedAt}=this.store.message(id);return[id,{attempts,updatedAt}];
            }));
            this.store.recordLegacyCodexRetirement(peer,endpoint,verified);
          }
          this.identityConflicts.delete(peer.id);
          this.memberLifecycle.clearBackoff(peer.id);
          this.pairAnomalies.restarted(this.store.peer(peer.id));
          this.store.event('codex.identity.migrated',{peerId:peer.id,sessionId:peer.sessionId,oldPid:result.oldPid,pid:result.pid});
        });
      });
    }catch(failure){
      hold(describeError(failure));this.memberLifecycle.delayRetry(peer.id,Math.min(30000,5000*2**Math.min(conflict.attempts++,3)));
      if(failure instanceof BridgeError&&failure.code==='restart_incomplete')this.store.updatePeer(peer.id,{state:'paused',pauseReason:'restart_incomplete'});
      throw error;
    }finally{releaseRestart();}
  }
  private schedulePairedRecoveries(targets?:ReadonlySet<string>):Map<string,Promise<boolean>>{
    if(this.producersPaused)return new Map();
    this.store.faults.sync('configuration_reload',()=>{
      const hadError=!!this.configurationReload.status.error,result=this.configurationReload.poll(()=>this.applyConfiguration(false));
      if(result==='failed'||result==='applied'||hadError&&!this.configurationReload.status.error)
        this.store.event('configuration.reload.'+(result==='unchanged'?'recovered':result),this.configurationReload.status);
    });
    return this.memberLifecycle.schedulePairedRecoveries(targets);
  }
  pump():Promise<void>{
    if(this.producersPaused)return Promise.resolve();
    if(this.pumping){this.pumpRequested=true;return this.pumping;}
    if(!this.store.faults.ready('pump'))return Promise.resolve();

    const drain=async()=>{
      try{do{this.pumpRequested=false;await this.pumpOnce();}while(this.pumpRequested&&!this.producersPaused);this.store.faults.recovered('pump');}
      catch(error){this.pumpRequested=false;this.pumpFailed('pump',error);}
      finally{this.pumping=undefined;}
    };
    return this.pumping=drain();
  }
  private pumpFailed(stage:string,error:unknown):void{
    this.store.faults.failed(stage,error);
  }
  private background(stage:string,work:()=>unknown|Promise<unknown>):void{
    if(this.producersPaused)return;
    void this.runtimeHealth.trackHealth(this.pumpStage(stage,work));
  }
  private async pumpStage(stage:string,work:()=>unknown|Promise<unknown>):Promise<boolean>{
    const result=await this.store.faults.run(stage,work);

    if(this.startupActive||this.handoffInProgress())await yieldToIo();
    return result;
  }
  private async pumpOnce():Promise<void>{
    this.providerPauses.tick();
    this.background('codex_hooks',()=>this.codexHooks.refresh());
    this.turnEnds.retryStartupChecks();
    for(const route of this.startupRoutes.status())if(this.store.faults.ready('handoff_catchup:'+route.memberId))
      void this.catchUpOwnedRoutes([route.memberId]);
    const recoveries=this.schedulePairedRecoveries();
    await this.pumpStage('launch_preferences',()=>this.syncLaunchPreferences());
    if(this.producersPaused)return;
    const foregroundReady=await this.pumpStage('codex_foreground',()=>this.codexForeground.sweep());
    const windowsReady=await this.pumpStage('window_recovery',()=>this.windowRecovery.retry((input,id)=>this.acceptRecoveredDraft(input,id)));
    const pendingReady=await this.pumpStage('pending_windows',()=>this.syncPendingWindows());
      await this.pumpStage('questions',()=>this.questions.sweep());
      if(this.topicRelease)await this.pumpStage('room_topics',()=>this.topicRelease!.tick());
      if(!this.producersPaused&&this.roomCoordinator)await this.pumpStage('room_member_facts',()=>this.roomCoordinator!.refreshMemberFacts());
      for(const id of this.store.activeGroupMembers()){
        const peer=this.store.peer(id);
        if(peer.host==='codex'&&this.enabled(id))await this.pumpStage('subagent_results:'+id,()=>this.observeCodexHistory(peer));
      }
      if(!this.producersPaused&&this.roomRuntime?.pump){
        await this.pumpStage('room_health_notices',()=>this.codexHooks.withConfigObservation(()=>this.runtimeHealth.refreshRoomNotices()));
        await this.pumpStage('room_delivery',()=>this.roomRuntime!.pump!());
      }
      await this.pumpStage('codex_subscriptions',()=>this.releaseIdleCodexSubscriptions(undefined,undefined,false));
      await this.pumpStage('retirement_schedule',()=>{if(!this.pairChanges)this.memberLifecycle.scheduleDueRetirements();});
      if(this.producersPaused)return;
      this.background('deleted_sessions',()=>this.deletedSessions.sweep());
      await this.pumpStage('claude_children',()=>this.syncClaudeChild());
      await this.pumpStage('claude_auto_mode',()=>this.memberLifecycle.sweepClaudeAuto());
      for(const pair of this.store.pairs())if(!pair.paused&&!this.startupBlocked(pair.codex))for(const id of pairMemberIds(pair))this.background('partner_profile:'+id,()=>this.syncPartnerProfile(id));
      for(const id of this.store.activeGroupMembers())if(!this.startupBlocked(id))this.background('partner_profile:'+id,()=>this.syncPartnerProfile(id));
      for(const peer of this.store.peers())if(peer.owner==='nxbridge'&&peer.host==='codex')
        this.background('takeover_permission:'+peer.id,async()=>{
          const lease=this.takeovers.get(peer.id);
          if(lease&&!this.startupBlocked(peer.id)&&this.takeoverPermissions.tracked(lease,peer)&&!this.store.cooperationFor(peer.id))
            await this.memberLifecycle.returnTakeover(peer.id,lease.id);
          await this.takeoverPermissions.synchronize(peer.id);
        });
      if(this.producersPaused)return;
      const identitiesReady=await this.pumpStage('codex_identities',()=>this.checkCodexIdentities());
      if(this.producersPaused)return;
      await this.pumpStage('claude_inbound',()=>this.claudeInbound.sweep());
      for(const pair of this.store.pairs())await this.pumpStage('turn_end:'+pair.codex,()=>this.turnEnds.scan(this.store.peer(pair.codex)));
      for(const pair of this.store.pairs())if(this.enabled(pair.codex))await this.pumpStage('subagent_results:'+pair.codex,()=>{
        return this.observeCodexHistory(this.store.peer(pair.codex));
      });
      const refreshPairNotices=(pair:Pair)=>{
        this.refreshSubagentHold(this.store.peer(pair.codex));this.runtimeHealth.refreshNoticeConditions(pair,'periodic_pump');
      };
      const noticePairs=this.store.pairs();
      if(this.startupActive||this.handoffInProgress()){

        for(const pair of noticePairs)await this.pumpStage('notice_conditions:'+pair.id,()=>refreshPairNotices(pair));
      }else this.codexHooks.withConfigObservation(()=>{
        for(const pair of noticePairs)this.store.faults.sync('notice_conditions:'+pair.id,()=>refreshPairNotices(pair));
      });
      for(const peer of this.store.peers())if(['root','fork'].includes(peer.kind)&&!this.store.cooperationFor(peer.id))await this.pumpStage('cooperation_unpaired:'+peer.id,()=>this.communicationTips.cooperation.observe(peer));
      await this.pumpStage('delivery_health',()=>this.runtimeHealth.checkDeliveryHealth());
      if(this.producersPaused)return;
      await this.pumpStage('turn_health',()=>this.runtimeHealth.checkTurnHealth());
      if(this.producersPaused)return;
      if(Date.now()-this.lastMaintenance>({...DEFAULT_RETENTION,...this.config.retention}).maintenanceIntervalMs)await this.pumpStage('maintenance',()=>this.maintain());

      if(!foregroundReady||!windowsReady||!pendingReady||!identitiesReady)return;
      const byTarget=new Map<string,PendingMessageFacts[]>();for(const m of this.store.pendingFacts()){const list=byTarget.get(m.to)??[];list.push(m);byTarget.set(m.to,list);}
      for(const id of this.deliveryCandidates(byTarget.keys()))if(!byTarget.has(id))byTarget.set(id,[]);

      for(const id of byTarget.keys())if(!recoveries.has(id))recoveries.set(id,this.memberLifecycle.schedulePairedRecovery(id,true));
      const deliveries=[...byTarget].map(([id,messages])=>this.pumpStage('delivery:'+id,async()=>{
        if(this.startupBlocked(id))return SKIPPED;

        const recovering=this.memberLifecycle.restoringWork(id);if(recovering)return this.memberLifecycle.deferRecoveryDelivery(id,recovering);
        if(!await recoveries.get(id))return SKIPPED;

        const route=this.deliveryTarget(id,messages[0]?.id??null);if(!route)return SKIPPED;
        const {peer:target,endpoint}=route;
        try{
          if(target.host==='claude'&&await this.roomServices?.imageWakePaused(target,endpoint))return SKIPPED;
          if(target.host==='claude'&&target.owner==='nxbridge')await this.memberLifecycle.verifyOwnedClaudeLaunch(id,false);
          if(endpoint.daemon)return this.signalCodexWake(target,endpoint);
          if(endpoint.pid&&!liveProcess(endpoint.pid)){this.store.deactivate(id,endpoint.epoch);this.store.updatePeer(id,{state:'offline'});return SKIPPED;}
          const availability=await this.runtimeHealth.probeRuntime(target);
          if(!this.enabled(id))return SKIPPED;
          if(availability.state==='blocked'){
            this.memberLifecycle.delayRetry(id,5000);
            if(!availability.deliveryIssue){this.store.deactivate(id,endpoint.epoch);this.store.updatePeer(id,{state:'offline'});}
            return SKIPPED;
          }
          if(endpoint.mode==='embedded'){
            if(this.config.compatibilityWake==='notify')await this.signalEmbeddedWake(target,endpoint);
            return;
          }
          if(target.host==='codex'&&endpoint.mode==='app-server'){
            return this.signalCodexWake(target,endpoint);
          }
          for(const facts of messages){
            if(this.memberLifecycle.isRetiring(id)||this.memberLifecycle.isRestarting(id))break;
            const currentPair=this.store.pairFor(id),currentTarget=this.store.peer(id),binding=this.store.bindings.current(id);
            if(this.producersPaused||currentPair?.paused||currentPair?.id!==facts.pairId)break;
            if(binding?.transitioning||currentTarget.sessionId!==target.sessionId||['paused','needsHuman'].includes(currentTarget.state))break;
            const message=this.store.pendingMessage(facts);if(!message)continue;
            const body=this.deliveryBody(message);if(body===undefined)continue;
            const sender=this.store.peer(message.from),senderBinding=this.store.bindings.current(sender.id)?.epoch,targetBinding=binding?.epoch;
            if(this.memberLifecycle.isRestarting(id)||!this.store.claim(message.id))continue;
            try{
              const control=this.pairControlDelivery(message);
              const replyFacts=message.replyExpected?this.store.pairReplyFacts(message):undefined;
              const replyExpected=message.replyExpected&&!replyFacts?.resolution;
              const delivery={...message,body,
                ...(message.replyExpected?{replyExpected}:{}),
                ...(control?{roomHeader:roomHeader(this.store,control.original,control.delivery)}:{}),
                ...(!control&&replyFacts&&replyExpected?{replyHint:roomReplyHint('claude',roomAlias(this.store,message.pairId,sender.id),
                  shortRoomMessageId(this.store,message.pairId,message.id))}:{}),
                ...fileHintFields(body,target.cwd),senderSnapshot:()=>this.store.peer(sender.id),beforeSubmit:async()=>{
                if(await this.roomServices?.imageWakePaused(this.store.peer(id),endpoint))return false;
                const currentTarget=this.store.peer(id),currentSender=this.store.peer(sender.id),pair=this.store.pairFor(id);
                const allowed=this.claudeDeliveryAllowed(target,endpoint)&&memberEnabled(this.store,currentSender)&&pair?.id===message.pairId&&!pair.paused&&!['paused','needsHuman'].includes(currentTarget.state)&&currentSender.sessionId===sender.sessionId&&this.store.bindings.current(sender.id)?.epoch===senderBinding&&this.store.bindings.current(id)?.epoch===targetBinding;
                if(allowed&&control)delivery.roomHeader=roomHeader(this.store,control.original,control.delivery,undefined,{shortIds:false,omitReplyHint:this.roomServices?.instructions.adopted(this.store.peer(id))===true});
                return allowed;
              }};
              const result=await this.adapters.claude.deliver(target,endpoint,delivery,sender);
              if(result.state!=='expired')this.runtimeHealth.deliverySucceeded(target,endpoint);
              const current=this.store.message(message.id);

              if(current.state==='sending')this.store.transition(message.id,result.state==='expired'?'accepted':result.state,result.evidence);
              if(result.state==='expired'){this.memberLifecycle.delayRetry(id,1000);break;}
            }catch(error){
              const uncertain=!(error instanceof DeliveryError)||error.uncertain;
              this.store.transition(message.id,uncertain?'unknown':'accepted',undefined,describeError(error));
              throw error;
            }
          }
        }catch(error){
          if(target.host==='codex'&&isCodexIdentityError(error)){const endpoint=this.store.endpoint(id);if(endpoint)await this.migrateCodexIdentity(target,endpoint,error);return;}
          if(error instanceof RuntimeRecoveryHold&&this.memberLifecycle.codexRecycle.noteHold(target,error))return SKIPPED;
          if(target.host!=='codex')this.incidents.failed(target,this.runtimeEndpoint(id),error,messages.map(message=>message.id));
          this.memberLifecycle.delayRetry(id,10000);
          this.store.event('delivery.blocked',{peerId:id,error:describeError(error)});
          if(!target.sessionId)this.store.updatePeer(id,{state:'offline'});
          throw error;
        }
      }));
      await Promise.all(deliveries);
    if(!this.producersPaused&&Date.now()-this.lastReconcile>30000){this.lastReconcile=Date.now();await this.pumpStage('reconcile',()=>this.reconcile());}
  }
  private async syncClaudeChild():Promise<void>{
    await Promise.allSettled(this.store.pairs().map(pair=>this.pumpStage('claude_child:'+pair.claude,()=>this.syncClaudePair(pair))));
  }
  private async syncClaudePair(pair:Pair):Promise<void>{
    if(!this.enabled(pair.claude))return;
    const peer=this.store.peer(pair.claude),child=claudeChild(this.home,peer.id);if(!child)return;
    if(child.phase==='user'&&child.foreground&&child.handoffId){
      const lease=this.takeovers.get(peer.id);if(lease){await this.memberLifecycle.returnTakeover(peer.id,lease.id);return;}
      let exited=!liveProcess(child.foreground.pid);if(!exited)try{exited=(await processIdentity(child.foreground.pid)).startedAt!==child.foreground.startedAt;}catch(error){if((error as BridgeError).code==='process_missing')exited=true;else throw error;}
      if(exited){this.memberLifecycle.returnClaudeChild(peer,child,child.handoffId);this.profiles.clear(peer);this.store.deactivate(peer.id);this.store.updatePeer(peer.id,{owner:'nxbridge',state:'offline'});this.store.event('claude.foreground.returned',{peerId:peer.id,sessionId:peer.sessionId,evidence:'前台 PID 与代次核验已退出'});}return;
    }
    if(peer.owner!=='nxbridge'||['handoff','user','released','stopped'].includes(child.phase))return;
    let workerDead=!!child.worker&&!liveProcess(child.worker.pid);if(child.worker&&!workerDead)try{workerDead=(await processIdentity(child.worker.pid)).startedAt!==child.worker.startedAt;}catch(error){if((error as BridgeError).code==='process_missing')workerDead=true;else throw error;}
    const next=child.phase==='failed'||workerDead?'offline':child.human?'needsHuman':undefined;
    if(next&&peer.state!=='paused'&&peer.state!==next){this.store.updatePeer(peer.id,{state:next});if(next==='needsHuman')this.store.event('claude.needsHuman',{peerId:peer.id,tool:child.human?.tool,takeoverCommand:'nxbridge open claude'});}
    if(child.phase==='failed'||workerDead)this.store.deactivate(peer.id);
    const health=this.runtimeHealth.claudeHealth(peer,child);
    if(health?.state==='networkRetrying'||health?.state==='silent'||health?.state==='failed'){
      const key='claudeHealth:'+peer.id,signature=health.turnId+':'+health.state;if(this.store.setting(key)!==signature){this.store.setSetting(key,signature);this.store.event('claude.health',{peerId:peer.id,state:health.state,takeoverCommand:'nxbridge open claude --interrupt',error:health.error??null});}
    }
  }
  private observeCodexContext(peer:Peer,receipt:CodexContextReceipt,source:string,origin:
    | {kind:'native';endpoint:Endpoint}
    | {kind:'history';context?:{sessionId:string|null;epoch?:string}},
  ):void{
    if(!this.enabled(peer.id))return;
    const durable=origin.kind==='history',context=durable?origin.context:undefined;
    if(this.store.cooperationFor(peer.id)?.kind==='room'){

      if(this.roomServices?.runtime.observed(peer,receipt,{sessionId:context?.sessionId??peer.sessionId!,epoch:durable?context?.epoch:origin.endpoint.epoch,durable})
        &&receipt.turnId!=='persisted-history')this.memberLifecycle.codexRecycle.observeDeliveredTurn(peer,receipt.turnId,'received');
      return;
    }
    let message:Message;
    try{message=this.store.message(receipt.messageId);}catch(error){if(error instanceof BridgeError&&error.code==='message_missing')return;throw error;}
    if(message.to!==peer.id)return;
    this.store.transition(message.id,'contextObserved',`Codex ${source} 确认工具输出进入上下文，thread=${peer.sessionId}，turn=${receipt.turnId}，item=${receipt.itemId}`);
    if(message.pairId===this.store.pairFor(peer.id)?.id&&receipt.turnId!=='persisted-history'){
      this.memberLifecycle.codexRecycle.observeDeliveredTurn(peer,receipt.turnId,'received');
      if(!durable)this.turnEndEvidence.observedMessage(peer,origin.endpoint,receipt.turnId,message.id);
    }
    const current=this.store.peer(peer.id);

    if(!context||context.sessionId===current.sessionId&&context.epoch===this.store.bindings.current(peer.id)?.epoch)this.communicationTips.partnerReceived(current,message);
  }
  private codexDeliveryTransport(endpoint:Endpoint){
    return endpoint.daemon?this.daemons:this.adapters.codex;
  }
  async reconcile(peerId?:string,exclude?:ReadonlySet<string>):Promise<boolean>{
    if(this.stopped)return false;
    const roomResults=await Promise.allSettled((peerId?[peerId]:this.store.activeGroupMembers()).filter(id=>!exclude?.has(id)).map(id=>{
      const peer=this.store.getPeer(id);
      return (peer?.host==='codex'||peer?.host==='agy'||peer?.host==='claude')&&this.store.cooperationFor(id)?.kind==='room'
        ?this.roomServices?.runtime.reconcile(peer)??Promise.resolve(false):Promise.resolve(true);
    }));
    const groups=new Map<string,Set<string>>();
    for(const message of this.store.reconcilable(peerId)){
      if(exclude?.has(message.to))continue;
      const ids=groups.get(message.to)??new Set<string>();ids.add(message.id);groups.set(message.to,ids);
    }
    if(!peerId)for(const id of this.reconcileOffline.keys())if(!groups.has(id))this.reconcileOffline.delete(id);
    const results=await Promise.allSettled([...groups].map(([id,ids])=>{
      if(!this.store.faults.ready('reconcile:'+id))return Promise.resolve(false);
      const pending=this.reconciling.get(id);if(pending)return pending;
      const work=(async()=>{
        let target:{endpoint:Endpoint;sessionId:string|null}|undefined;
        try{
          const peer=this.store.peer(id);if(peer.host!=='codex'||!this.enabled(id))return false;

          const endpoint=this.store.endpoint(id)??this.store.endpoints(id).filter(e=>e.mode==='app-server'||e.daemon).sort((a,b)=>a.seenAt-b.seenAt).at(-1);
          if(endpoint?.mode!=='app-server'&&!endpoint?.daemon)return false;
          target={endpoint,sessionId:peer.sessionId};
          const offline=this.reconcileOffline.get(id);
          if(!endpoint.active&&offline&&offline.sessionId===peer.sessionId&&offline.endpoint.address===endpoint.address&&offline.endpoint.epoch===endpoint.epoch&&offline.endpoint.seenAt===endpoint.seenAt&&Date.now()<offline.retryAt)return false;
          const context={sessionId:peer.sessionId,epoch:this.store.bindings.current(peer.id)?.epoch};
          const since=Math.min(...[...ids].map(messageId=>this.store.message(messageId).createdAt));
          const receipts=await this.codexDeliveryTransport(endpoint).reconcile(peer,endpoint,{since});if(this.stopped||!this.enabled(id))return false;
          for(const receipt of receipts)if(ids.has(receipt.messageId))this.observeCodexContext(peer,receipt,'thread/read',{kind:'history',context});
          this.reconcileOffline.delete(id);
          this.store.faults.recovered('reconcile:'+id);
          return true;
        }catch(error){
          if(this.stopped)return false;
          const code=(error as {code?:string})?.code,missingSocket=code==='ENOENT'&&(error as {syscall?:string}).syscall==='connect';

          if(target&&!target.endpoint.active&&(missingSocket||['ECONNREFUSED','ECONNRESET','EPIPE','ETIMEDOUT','ERR_STREAM_PREMATURE_CLOSE','proxy_closed','disconnected','timeout'].includes(code??''))){
            if(!this.reconcileOffline.has(id))this.store.event('reconcile.offline',redactDiagnosticView({peerId:id,endpoint:target.endpoint.address,error:describeError(error)}));
            this.reconcileOffline.set(id,{...target,retryAt:Date.now()+60000});this.store.faults.recovered('reconcile:'+id);
          }else{this.reconcileOffline.delete(id);this.pumpFailed('reconcile:'+id,error);}
          return false;
        }
      })();
      this.reconciling.set(id,work);
      void work.then(()=>{if(this.reconciling.get(id)===work)this.reconciling.delete(id);},error=>{this.reconciling.delete(id);this.pumpFailed('reconcile:'+id,error);});
      return work;
    }));
    if(this.engineAdmission&&!this.producersPaused)await this.pumpStage('retired_room_receipts',()=>this.engineAdmission!
      .reconcileLegacyCodex(id=>!this.producersPaused&&this.enabled(id),peerId,exclude));
    return [...roomResults,...results].every(result=>result.status==='fulfilled'&&result.value);
  }
  private serialCodexWake(peer:Peer,work:()=>Promise<void|typeof SKIPPED>):Promise<void|typeof SKIPPED>{
    if(this.producersPaused||this.startupBlocked(peer.id))return Promise.resolve(SKIPPED);
    const active=this.codexWakeWork.get(peer.id);if(active)return active;
    const next=work().finally(()=>{if(this.codexWakeWork.get(peer.id)===next)this.codexWakeWork.delete(peer.id);});
    this.codexWakeWork.set(peer.id,next);return next;
  }
  private codexWakeAllowed(peer:Peer,endpoint:Endpoint,pairId:string):boolean{
    return !this.subagentCompletions.wakeHookPending(peer)&&!this.codexDelivery.hold(peer,endpoint,pairId);
  }
  private hostingStatus(peer:Peer){return hostingStatus(this.store,peer,this.codexDelivery.hold(peer)??null);}
  private codexVerificationTarget(event:CodexVerificationSubject){
    const peer=this.store.getPeer(event.memberId),current=peer&&this.store.cooperationFor(peer.id);
    if(!peer||peer.host!=='codex'||peer.owner!=='nxbridge'||!peer.sessionId||peer.sessionId!==event.sessionId||!current||!this.enabled(peer.id))return;

    if(event.membership?event.membership.id!==current.id||event.membership.membershipId!==current.membershipId:current.kind==='room')return;
    return{peer,hosting:hostingRecord(this.store,peer)};
  }
  private codexVerificationGeneration(event:CodexVerificationSubject,hosting:ReturnType<typeof hostingRecord>):boolean{
    return (!hosting?.verificationRuntimeId||hosting.verificationRuntimeId===event.runtimeId)&&
      (!event.endpoint||!hosting?.verificationEndpoint||hosting.verificationEndpoint===event.endpoint);
  }
  private completionGate(background:Peer,foreground:Peer,boundaryPeerId?:string):CompletionHold|undefined{
    const pair=this.store.legacyPairFor(background.id);if(this.producersPaused||!pair)return'runtime_unavailable';
    if(this.startupBlocked(background.id))return'native_state_unverified';
    if(pair.paused)return'paused';
    if(!this.enabled(background.id)||!this.enabled(foreground.id))return'disabled';
    if(this.store.questions(true).some(question=>question.pairId===pair.id))return'pending_user';
    const children=background.host==='codex'?this.subagentCompletions.forwardChildren(background):undefined;
    if(children&&(children.pending.length||children.wakePending)||background.host==='codex'&&this.subagentCompletions.running(background))return'background_busy';
    for(const peer of [background,foreground]){
      const endpoint=this.store.endpoint(peer.id);
      if(!endpoint?.active||endpoint.pendingContext||this.store.bindings.current(peer.id)?.transitioning)return'native_state_unverified';
      if(peer.state==='paused')return'paused';
      const health=this.runtimeHealth.peerHealth(peer);
      if(peer.state==='needsHuman'||health?.state==='needsHuman'||health?.humanRequests?.length)return'pending_user';
      if(hostingGate(this.store,peer)||this.profiles.blocks(peer)||this.incidents.current(peer,endpoint)||providerBlocked(health)||health?.state==='failed')return'runtime_unavailable';
      if(this.memberLifecycle.blocksDeliveryActivation(peer.id))return'runtime_unavailable';
      if(peer.id!==boundaryPeerId&&(peer.state!=='ready'||health&&health.state!=='ready'))return peer.id===foreground.id?'foreground_busy':'background_busy';
      if(peer.id===boundaryPeerId&&!['ready','busy'].includes(peer.state))return'runtime_unavailable';
      if(!health&&peer.id!==boundaryPeerId)return'native_state_unverified';
      if(peer.host==='claude'&&(endpoint.modRevision!==MOD_REVISION||claudeAutoHolds(this.store,peer)||!this.memberLifecycle.ownedClaudeLaunchReady(peer)))return'native_state_unverified';
    }
    return;
  }
  private subagentContextAllowed(peer:Peer,synthetic:boolean):boolean{
    const current=this.store.peer(peer.id),room=this.store.cooperationFor(peer.id),endpoint=this.store.endpoint(peer.id);
    const pair=room?.kind==='pair'?this.store.pairFor(peer.id):undefined;
    return !this.producersPaused&&!this.startupBlocked(peer.id)&&!!room&&!room.paused&&this.enabled(peer.id)
      &&(!pair||this.enabled(pair.claude))
      &&current.sessionId===peer.sessionId
      &&!hostingGate(this.store,current)&&!this.profiles.blocks(current)&&!['paused','needsHuman','offline'].includes(current.state)
      &&!this.memberLifecycle.blocksDeliveryActivation(peer.id)
      &&!!endpoint?.active&&!endpoint.pendingContext&&!this.store.bindings.current(peer.id)?.transitioning
      &&(!synthetic||!endpoint.daemon||daemonWakeAuthorized(this.store,room,current)&&!daemonContextChanged(this.store,current,endpoint));
  }
  private codexWakeObservationScope(peer:Peer,endpoint:Endpoint):string|undefined{
    if(this.producersPaused||!this.enabled(peer.id)||peer.host!=='codex'||!peer.sessionId||
      this.store.getPeer(peer.id)?.sessionId!==peer.sessionId)return;
    const room=this.store.cooperationFor(peer.id),binding=this.store.bindings.current(peer.id),active=this.roomHookEndpoint(peer.id);
    if(!room||!active?.active||active.pendingContext||!codexRuntimeEndpoint(active,endpoint,'route')||
      active.bindingEpoch!==endpoint.bindingEpoch||active.bindingEpoch!==binding?.epoch||
      binding&&(!binding.active||binding.transitioning||binding.sessionId!==peer.sessionId)||
      (active.native??active).pid!==(endpoint.native??endpoint).pid||(active.native??active).procStart!==(endpoint.native??endpoint).procStart)return;
    return codexWakeScope(peer,active,room);
  }
  private completeCodexWake(peer:Peer,scope:string,turnId:string):void{
    this.codexWake.complete(peer.id,scope,turnId);
    this.subagentCompletions.completedWake(peer,scope,turnId);
  }
  private async observeCodexWake(peer:Peer,endpoint=this.roomHookEndpoint(peer.id)):Promise<void>{
    if(!endpoint||!peer.sessionId)return;
    const scope=this.codexWakeObservationScope(peer,endpoint);
    if(!scope)return;
    const turns=this.codexWake.pendingTurnIds(peer.id,scope),childWake=this.subagentCompletions.wakeTurn(peer,scope);
    if(childWake&&!turns.includes(childWake))turns.push(childWake);
    if(!turns.length)return;
    const current=()=>this.codexWakeObservationScope(peer,endpoint)===scope;
    const source=this.codexTranscript(peer);
    if(!source)return;
    const evidence=await catchUpCodexTurnEvidence(source,peer.sessionId,current,turns);
    if(evidence.status==='supported'&&evidence.caughtUp&&current()){
      const health=this.health.get(endpoint.address,peer.sessionId);
      for(const turnId of evidence.completedTargets??[])
        if(health?.turnId!==turnId||health.state!=='failed'&&health.completion!=='interrupted')this.completeCodexWake(peer,scope,turnId);
    }
  }
  private async observeCodexHistory(peer:Peer):Promise<void>{
    const file=this.subagentCompletions.status(peer)?this.codexTranscript(peer,true):undefined;
    await this.subagentCompletions.observe(peer,file);

    await this.observeCodexWake(peer);
  }
  private refreshSubagentHold(peer:Peer):void{
    const view=this.subagentCompletions.status(peer),pair=this.store.pairFor(peer.id),endpoint=view?this.store.endpoint(peer.id):undefined,retry=this.codexWake.status(peer.id);
    const observation=view?this.subagentCompletions.observation(peer):{state:'unknown' as const},health=view?this.runtimeHealth.peerHealth(peer):undefined;
    const unavailable=!endpoint||['offline','unknown','starting'].includes(peer.state),waiting=!!endpoint&&this.waitingOwnedCodexSubscription(peer,endpoint);
    const recentNative=observation.state!=='ended'&&peer.state==='busy'&&health&&!['ready','failed','needsHuman'].includes(health.state)
      &&health.progressEvidence!==false&&Date.now()-health.lastProgressAt<SUBAGENT_PROGRESS_STALE_MS;
    let reason:string|undefined,observing=false;
    if(view?.batchId&&pair&&(view.needsWake||view.awaitingContext)){
      if(pair.paused)reason='配对已暂停';
      else if(!this.enabled(pair.claude)||!this.enabled(pair.codex))reason='nxbridge 已禁用';
      else if(peer.state==='paused')reason=peer.pauseReason==='interrupted'?'用户已中断主线程':'主线程已暂停';
      else if(peer.state==='needsHuman')reason='原生会话正在等待人工处理';
      else if(hostingGate(this.store,peer))reason='宿主交接尚未完成';
      else if(this.profiles.blocks(peer))reason='模型设置正在核验，投递暂缓';
      else if(this.store.setting('managedSessionConflict:'+peer.id))reason='原生会话身份冲突，投递暂缓';
      else if(observation.state==='running'||recentNative){reason=subagentObservationReason('active');observing=true;}
      else if(observation.state==='checking'&&(unavailable||waiting||peer.state==='busy')){reason=subagentObservationReason('checking');observing=true;}
      else if(unavailable)reason='当前原生会话不可达或尚未核验';
      else if(waiting)reason='后台 Codex 还没重新接上，Codex 子任务的完成提醒先保留，接上后自动送达';
      else if(endpoint.daemon&&(!daemonWakeAuthorized(this.store,pair)||daemonContextChanged(this.store,peer,endpoint)))reason='用户窗口没有当前上下文的主动唤醒授权';
      else if(endpoint.mode==='embedded'&&!endpoint.daemon&&this.config.compatibilityWake!=='notify')reason='此用户窗口未启用兼容唤醒';
      else if(view.wake?.state==='unknown')reason='上次唤醒结果不明，未重复提交';
      else if(view.wake&&Date.now()-view.wake.at>=30000)reason=view.wake.state==='queued'?'提醒已入队，尚未观察到主线程消费':'原生已接受提醒，尚未确认主线程继续';
      else if(view.needsWake&&retry?.anchor===view.batchId&&(retry.exhausted||retry.error))reason=retry.exhausted?'唤醒次数已用完，自动尝试已停止':'唤醒通道未通过核验：'+retry.error;
      else if(observation.state==='stale'||peer.state==='busy'&&observation.state!=='ended')reason=subagentObservationReason('stale');

      else if(peer.state==='busy'&&observation.state==='ended'&&Date.now()-(observation.closedAt??Date.now())>=CODEX_WAKE_RETRY_MS)reason=subagentObservationReason('ended');
    }
    const previous=this.pairAnomalies.evidence(peer).subagentHold;
    const hold=reason&&view?.batchId?{batchId:view.batchId,reason,...(observing?{observing:true as const,
      at:previous?.batchId===view.batchId&&previous.observing?previous.at:Date.now()}:{})}:null;
    if(JSON.stringify(previous??null)===JSON.stringify(hold))return;
    this.pairAnomalies.integration(peer,{subagentHold:hold});
    if(pair)this.runtimeHealth.refreshNoticeConditions(pair,'subagent_completion_hold');
  }
  private waitingOwnedCodexSubscription(peer:Peer,endpoint:Endpoint):boolean{
    return peer.host==='codex'&&peer.owner==='nxbridge'&&endpoint.mode==='app-server'&&!endpoint.daemon
      &&!this.adapters.codex.hasSubscription(peer,endpoint);
  }
  private continuedCodexImages(peer:Peer,endpoint:Endpoint,turnId:string):void{
    this.roomServices?.runtime.nativeContinued(peer,endpoint,turnId);
    const scopes=this.codexDirect.continued(peer.id,turnId);
    this.roomServices?.images.exposed(peer,endpoint,turnId,scopes);
  }
  private observeCodexImageFailure(peer:Peer,endpoint:Endpoint,turnId:string|undefined):void{
    if(!this.roomServices||!turnId||!peer.sessionId||!this.roomServices.images.hasExposure(peer,endpoint,turnId))return;
    const health=this.health.get(endpoint.address,peer.sessionId);
    if(health?.turnId===turnId&&health.state==='failed')
      this.roomServices.rejectImage(peer,endpoint,health.imageRejection?health:this.runtimeHealth.modelRequestHealth(peer,endpoint,health));
  }
  private async continueRoomCodex(peer:Peer,endpoint:Endpoint,cause:Parameters<CodexAdapter['continueInjected']>[2],authorize?:()=>void):Promise<string>{
    let id:string|undefined;
    try{
      const turn=await this.codexDeliveryTransport(endpoint).continueInjected(peer,endpoint,cause,()=>{
        authorize?.();
        id=this.subagentCompletions.reserve(peer,'native_existing');
        if(!id)throw new DeliveryError('wake_coalesced','父会话已有待消费的唤醒。');
      });
      if(id)this.subagentCompletions.outcome(peer,id,'submitted',turn);
      return turn;
    }catch(error){

      if(id)this.subagentCompletions.outcome(peer,id,'not_submitted');
      throw error;
    }
  }
  private async submitCodexSignal(peer:Peer,channel:string,guard:()=>boolean,submit:(authorize:()=>Promise<boolean>)=>Promise<void|string|undefined>,queued=false,onReserved?:(id:string)=>void):Promise<boolean>{
    let id:string|undefined;
    try{
      const result=await submit(async()=>{
        if(await this.roomServices?.imageWakePaused(peer,this.runtimeEndpoint(peer.id))||!guard())return false;
        id=this.subagentCompletions.reserve(peer,channel);
        if(id)onReserved?.(id);
        return !!id;
      });
      const submitted=channel!=='native'&&channel!=='room_daemon'||result!==undefined;
      if(id)this.subagentCompletions.outcome(peer,id,!submitted?'not_submitted':queued?'queued':'submitted',typeof result==='string'?result:undefined);
      return !!id&&submitted;
    }catch(error){
      const notSubmitted=queued?(error as {code?:string}).code!=='queue_result_unknown':(error as {uncertain?:boolean}).uncertain===false;
      if(id)this.subagentCompletions.outcome(peer,id,notSubmitted?'not_submitted':'unknown');
      throw error;
    }
  }
  private async signalRoomSubagentWake(peer:Peer,endpoint:Endpoint,guard:()=>boolean):Promise<void>{
    const scope=this.subagentCompletions.context(peer);
    if(!scope)return;
    await this.signalSubagentWake(peer,endpoint,scope,()=>guard()&&this.subagentContextAllowed(peer,true)
      &&this.subagentCompletions.context(peer)===scope&&this.store.peer(peer.id).state==='ready',true);
  }
  private async signalRoomEmbeddedQueue(peer:Peer,endpoint:Endpoint,scope:string,guard:()=>boolean,submit:()=>Promise<boolean>):Promise<boolean>{
    if(this.config.compatibilityWake!=='notify'||!endpoint.configHome||!peer.sessionId||!guard())return false;
    let submitted=false;
    await this.wakeSignals.signal(peer.id,scope,endpoint.configHome,peer.sessionId,async()=>{
      if(!guard())return false;
      try{submitted=await submit();}
      catch(error){

        if(error instanceof DeliveryError&&error.code==='room_wake_unneeded'&&!error.uncertain)return false;
        throw error;
      }
      if(!submitted)return false;
    },true);
    return submitted;
  }
  private async signalRoomCodexWake(peer:Peer,endpoint:Endpoint,guard:(anchor:string)=>boolean,anchors:readonly string[]):Promise<boolean>{
    const scope=this.subagentCompletions.context(peer),room=this.store.cooperationFor(peer.id);
    const idle=()=>this.store.peer(peer.id).state==='ready'&&!this.subagentCompletions.blocked(peer);
    if(!scope||!room||!idle())return true;
    const {anchor,hasBudget}=this.codexWake.roomChoice(peer.id,scope,anchors,id=>{
      const delivery=this.store.rooms.deliveryFor(id,peer.id);
      if(delivery&&delivery.membershipId===room.membershipId&&delivery.eligibility!=='cancelled')
        return ['accepted','sending','runtimeQueued','held','unknown'].includes(delivery.state);
      const notice=this.deliveryHealth.noticeState(room.id,peer.id,id);
      return notice==='pending'||notice==='sending'||notice==='unknown';
    });
    if(!anchor)return hasBudget;
    const allowed=()=>guard(anchor)&&idle();
    if(!allowed())return true;
    const embedded=endpoint.mode==='embedded'&&!endpoint.daemon;
    if(embedded&&!this.wakeSignals.ready(peer.id,scope))return true;
    if(endpoint.daemon&&(!this.daemons.wakeMayAdvance(peer,endpoint)||!await this.daemons.wakeReady(peer,endpoint)))return true;
    await this.codexWake.signalRoom(peer.id,scope,anchor,async accepted=>{
      if(!allowed())return false;
      if(embedded)return await this.signalRoomEmbeddedQueue(peer,endpoint,scope,allowed,()=>this.submitCodexSignal(peer,'room_queue',allowed,
        authorize=>this.adapters.codex.queueWake(peer,endpoint,async()=>{
          if(!await authorize())throw new DeliveryError('room_wake_unneeded','原生收件范围已改变，未提交唤醒。');
        },()=>{},ROOM_WAKE_NOTICE),true))?undefined:false;
      try{
        const submitted=await this.submitCodexSignal(peer,endpoint.daemon?'room_daemon':'native_existing',allowed,async authorize=>{
          if(!endpoint.daemon)return this.adapters.codex.wake(peer,endpoint,this.runtimeHealth.abortSignal,authorize,ROOM_WAKE_NOTICE,accepted);
          const turn=await this.daemons.wake(peer,endpoint,authorize,ROOM_WAKE_NOTICE);
          if(turn)accepted(turn);
          return turn;
        });
        if(!submitted)return false;
      }catch(error){
        if(error instanceof DeliveryError&&!error.uncertain&&!allowed())return false;
        throw error;
      }
    });
    return true;
  }
  private async signalSubagentWake(peer:Peer,endpoint:Endpoint,scope:string,allowed:()=>boolean,room=false):Promise<void>{
    const batch=this.subagentCompletions.batch(peer);if(!batch||this.subagentCompletions.blocked(peer))return;
    const guard=()=>allowed()&&this.subagentCompletions.pending(peer)&&!this.subagentCompletions.blocked(peer);
    await this.codexWake.signal(peer.id,scope,batch,async accepted=>{
      if(!guard())return false;
      let reservation:string;
      const marker=room?()=>ownChildrenWakeMarker(reservation):undefined;
      const remember=room?(id:string)=>{reservation=id;}:undefined;
      const message=marker?()=>OWN_CHILDREN_WAKE_NOTICE+'\n'+marker():undefined;
      const queue=async(embedded:boolean)=>{
        const submit=()=>this.submitCodexSignal(peer,'queue',guard,authorize=>this.adapters.codex.queueWake(peer,endpoint,async()=>{
          if(!embedded&&!await this.codexDeliveryTransport(endpoint).queueWakeReady(peer,endpoint)||!await authorize())
            throw new DeliveryError(embedded?'room_wake_unneeded':'wake_unavailable','父会话已不再满足唤醒条件。');
        },()=>{},room?OWN_CHILDREN_WAKE_NOTICE:HEALTH_WAKE_NOTICE,marker),true,remember);
        if(!(await(embedded?this.signalRoomEmbeddedQueue(peer,endpoint,scope,guard,submit):submit())))return false;
      };
      if(room&&endpoint.mode==='embedded'&&!endpoint.daemon)return queue(true);
      try{
        return await this.submitCodexSignal(peer,'native',guard,async authorize=>{
          const turnId=await(endpoint.daemon?this.daemons.wake(peer,endpoint,authorize,message,'children'):this.adapters.codex.wakeSubagents(peer,endpoint,this.runtimeHealth.abortSignal,authorize,message));
          if(turnId)accepted(turnId);return turnId;
        },false,remember)?undefined:false;
      }catch(error){

        const safe=error instanceof DeliveryError&&!error.uncertain&&['attach_failed','disconnected','timeout','daemon_identity_changed','-32601','method_not_found','unsupported'].includes(error.code);
        if(!safe||!guard()||peer.owner==='nxbridge'&&!endpoint.daemon&&!this.adapters.codex.hasSubscription(peer,endpoint))throw error;
        this.store.event('subagent.wake.fallback',{peerId:peer.id,batchId:batch,reason:error.code});
        return queue(false);
      }
    });
  }
  private async signalEmbeddedWake(peer:Peer,endpoint:Endpoint):Promise<void>{
    try{await this.serialCodexWake(peer,()=>this.signalEmbeddedWakeInner(peer,endpoint));}finally{this.refreshSubagentHold(this.store.peer(peer.id));}
  }
  private wakeNotices(pair:Pair,peer:Peer):RuntimeNotice[]{return this.deliveryHealth.peek(pair.id,peer.id).filter(notice=>notice.wake===true&&(!notice.readyOnly||this.turnEnds.ready(pair)));}
  private async signalEmbeddedWakeInner(peer:Peer,endpoint:Endpoint):Promise<void>{
    this.requireEnabled(peer);
    const pair=this.store.pairFor(peer.id),current=this.store.peer(peer.id);
    if(!pair||endpoint.mode!=='embedded'||endpoint.daemon||!peer.sessionId||!this.codexWakeAllowed(peer,endpoint,pair.id)||this.subagentCompletions.blocked(peer))return;
    const config={...this.config,...(endpoint.configHome?{codexHome:endpoint.configHome}:{})},home=config.codexHome;
    if(!home)return;
    const needed=()=>this.store.pendingCount(peer.id)>0||this.wakeNotices(pair,peer).length>0||this.subagentCompletions.pending(peer);
    if(!needed())return;
    if(!this.store.pendingCount(peer.id)&&!this.subagentCompletions.pending(peer)&&this.wakeNotices(pair,peer).some(n=>n.source==='background_completed')){
      await this.signalCompletionNotice(peer,endpoint,pair,true);return;
    }
    const scope=this.wakeScope(peer,endpoint,pair);
    const error=await this.wakeSignals.signal(peer.id,scope,home,peer.sessionId,async()=>{
      if(!this.codexWakeAllowed(peer,endpoint,pair.id)||this.subagentCompletions.blocked(peer)||!needed())return;
      const message=this.store.pendingCount(peer.id)?WAKE_NOTICE:HEALTH_WAKE_NOTICE;
      await this.submitCodexSignal(peer,'embedded_queue',()=>this.codexWakeAllowed(peer,endpoint,pair.id)&&needed(),authorize=>this.adapters.codex.queueWake(peer,endpoint,async()=>{if(!await authorize())throw new DeliveryError('wake_unavailable','父会话已不再满足唤醒条件。');},()=>{},message),true);
    });
    this.pairAnomalies.integration(current,{wakeQueueError:error});
  }
  private async signalCodexWake(peer:Peer,endpoint:Endpoint):Promise<void|typeof SKIPPED>{
    return this.serialCodexWake(peer,async()=>{
      if(!this.incidents.canAttempt(peer,endpoint))return SKIPPED;
      try{return await this.signalCodexWakeInner(peer,endpoint);}catch(error){this.incidents.failed(peer,endpoint,error,this.store.pendingFacts(peer.id).map(message=>message.id));throw error;}finally{this.refreshSubagentHold(this.store.peer(peer.id));}
    });
  }
  private async signalCodexWakeInner(peer:Peer,endpoint:Endpoint):Promise<void|typeof SKIPPED>{
    this.requireEnabled(peer);
    await this.codexForeground.sweep();
    if(hostingGate(this.store,peer))return SKIPPED;
    const pair=this.store.pairFor(peer.id),current=this.store.peer(peer.id);
    if(!pair||!peer.sessionId||!this.codexWakeAllowed(peer,endpoint,pair.id)||this.subagentCompletions.blocked(peer))return SKIPPED;
    if(await this.roomServices?.imageWakePaused(current,endpoint))return SKIPPED;
    if(endpoint.daemon&&!await this.daemons.wakeReady(peer,endpoint))return SKIPPED;
    if(this.subagentWakeAnchor(peer,endpoint,pair))return this.signalSubagentWake(peer,endpoint,this.wakeScope(peer,endpoint,pair),()=>this.codexWakeAllowed(peer,endpoint,pair.id));
    if(localCodexEndpoint(this.home,endpoint.address)){
      const actor:Actor={host:'codex',memberId:peer.id,sessionId:peer.sessionId,callId:randomUUID()};
      const notices=this.wakeNotices(pair,peer).map(notice=>({id:notice.id,pairId:pair.id,from:pair.claude,to:peer.id,body:notice.message,callId:notice.id,state:'accepted' as const,createdAt:Date.now(),updatedAt:Date.now(),attempts:0,inReplyTo:null,via:null,evidence:null,error:null,notice:true}));
      const guard=()=>this.codexWakeAllowed(peer,endpoint,pair.id);
      await this.codexDirect.deliver(current,endpoint,[...this.store.pending(peer.id),...notices],async message=>{
        if(message.notice){const notice=(await this.runtimeHealth.prepareNotices(actor,[message.id],true,true,true))[0];return notice?JSON.stringify({messages:[],notices:[receivedNotice(notice)]}):undefined;}
        const body=this.deliveryBody(message);if(body===undefined)return;
        const text=JSON.stringify({messages:[{...this.receivedMessage(message,body),...fileHintFields(body,peer.cwd)}],status:'received'}),original=this.store.rooms.message(message.id);
        return this.roomServices&&original?{...await this.roomServices.renderCodex(current,endpoint,text,[original]),noticeIds:[]}:text;
      },guard,receipt=>{this.observeCodexContext(peer,receipt,'原生持久历史',{kind:'history'});for(const notice of this.deliveryHealth.outcome(pair.id,peer.id,receipt.messageId,'submitted'))this.turnEnds.entered(peer,notice.id);},id=>this.deliveryHealth.recordedCanWake(pair.id,peer.id,id),(turnId,scopes)=>{
        this.turnEnds.started(peer,turnId);this.roomServices?.images.exposed(peer,endpoint,turnId,scopes);
        this.observeCodexImageFailure(peer,endpoint,turnId);
      },id=>this.store.transaction(()=>this.turnEnds.notSubmitted(peer,this.deliveryHealth.outcome(pair.id,peer.id,id,'pending'))));
      if(this.subagentWakeAnchor(peer,endpoint,pair)&&!this.subagentCompletions.blocked(peer))
        await this.signalSubagentWake(peer,endpoint,this.wakeScope(peer,endpoint,pair),()=>this.codexWakeAllowed(peer,endpoint,pair.id));
      return;
    }
    if(!this.store.pendingCount(peer.id)&&this.wakeNotices(pair,peer).some(n=>n.source==='background_completed')){
      await this.signalCompletionNotice(peer,endpoint,pair,false);return;
    }
    const anchor=this.store.firstPendingId(peer.id)??this.wakeNotices(pair,peer)[0]?.id;
    if(!anchor){this.codexWake.clear(peer.id);return;}
    const scope=this.wakeScope(peer,endpoint,pair);
    await this.codexWake.signal(peer.id,scope,anchor,async accepted=>{
      if(!await this.submitCodexSignal(peer,'native_existing',()=>this.codexWakeAllowed(peer,endpoint,pair.id)&&(this.store.pendingCount(peer.id)>0||this.wakeNotices(pair,peer).length>0),authorize=>this.adapters.codex.wake(peer,endpoint,this.runtimeHealth.abortSignal,authorize,WAKE_NOTICE,accepted)))return false;
    });
    const reservation=this.codexWake.status(peer.id);
    if(this.store.pendingCount(peer.id)||this.wakeNotices(pair,peer).length)this.pairAnomalies.integration(current,{pickup:reservation??null});
  }
  private async signalCompletionNotice(peer:Peer,endpoint:Endpoint,pair:Pair,queued:boolean):Promise<void>{
    const candidate=this.deliveryHealth.peek(pair.id,peer.id).find(notice=>notice.source==='background_completed');if(!candidate)return;
    const actor:Actor={host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId:randomUUID()};
    let prepared:RuntimeNotice|undefined,closed=false;
    const unsubmitted=(notice:RuntimeNotice)=>this.store.transaction(()=>this.turnEnds.notSubmitted(peer,this.deliveryHealth.outcome(pair.id,peer.id,notice.id,'pending')));
    const authorize=async()=>{
      if(await this.roomServices?.imageWakePaused(peer,endpoint)||!this.codexWakeAllowed(peer,endpoint,pair.id)||!this.turnEnds.ready(pair))return false;
      const fresh=(await this.runtimeHealth.prepareNotices(actor,[candidate.id],true,true,true))[0];
      if(fresh&&(closed||this.runtimeHealth.abortSignal.aborted||!this.codexWakeAllowed(peer,endpoint,pair.id)||!this.turnEnds.reservedReady(pair,candidate.id))){unsubmitted(fresh);return false;}
      prepared=fresh;return !!prepared;
    };
    const context=()=>`[nxbridge completion_notice=${prepared!.interventionIds?.[0]??prepared!.interventionId??prepared!.id}]\n${runtimeNoticeText(prepared!)}`;
    const started=(turnId:string)=>{const id=prepared?.interventionIds?.[0]??prepared?.interventionId;if(id){this.turnEnds.entered(peer,id);this.turnEnds.started(peer,turnId,id);}};
    try{
      if(queued)await this.adapters.codex.queueWake(peer,endpoint,async()=>{if(!await authorize())throw new DeliveryError('wake_unavailable','完成提醒条件已变化，未入队。');},()=>{},HEALTH_WAKE_NOTICE,context);
      else if(endpoint.daemon){const turnId=await this.daemons.wake(peer,endpoint,authorize,()=>HEALTH_WAKE_NOTICE+'\n'+context());if(turnId)started(turnId);}
      else await this.adapters.codex.wake(peer,endpoint,this.runtimeHealth.abortSignal,authorize,()=>HEALTH_WAKE_NOTICE+'\n'+context(),started);
      if(prepared)this.deliveryHealth.outcome(pair.id,peer.id,prepared.id,'submitted');
    }catch(error){
      if(prepared)this.store.transaction(()=>{
        const known=(error as {uncertain?:boolean}).uncertain===false;
        const notices=this.deliveryHealth.outcome(pair.id,peer.id,prepared!.id,known?'pending':'unknown');
        if(known)this.turnEnds.notSubmitted(peer,notices);
      });
      throw error;
    }finally{closed=true;}
  }
  private recoveredCodexInterrupt(peer:Peer,turnId:unknown,address?:string):boolean{
    const incident=this.managedRecovery.get(peer.id),stage=incident?.recycle,stop=stage?.phase==='stop_requested'?stage:
      stage?.phase==='held'&&stage.paused?.phase==='stop_requested'?stage.paused:undefined;
    const endpoint=this.store.endpoint(peer.id),native=endpoint?.native??endpoint;
    if(typeof turnId==='string'&&stop?.signal==='possibly_submitted'&&incident?.state!=='closed'&&incident?.sessionId===peer.sessionId&&
      address===stop.attempt.old.endpoint&&endpoint?.runtimeId===stop.attempt.old.runtimeId&&native?.pid===stop.attempt.old.pid&&native.procStart===stop.attempt.old.procStart&&
      stop.attempt.decision.work.activeTurnIds.includes(turnId))return true;
    const fence=this.store.setting<{sessionId:string;endpointEpoch:string;pairId:string;membershipId?:string|null;turnId:string}>('codexRecoveryFence:'+peer.id);
    const membership=this.store.cooperationFor(peer.id);
    return typeof turnId==='string'&&fence?.turnId===turnId&&fence.sessionId===peer.sessionId&&fence.endpointEpoch===this.store.endpoint(peer.id)?.epoch&&
      fence.pairId===membership?.id&&(fence.membershipId===undefined||fence.membershipId===membership.membershipId);
  }
  private turnRecoveryReceipt(request:TurnRecoveryNotice,observed:RuntimeNotice['state']|undefined,error?:string,uncertain=false){
    const {providerIssue,...facts}=request,failed=facts.action==='continue_failed';
    const state=observed==='submitted'?'submitted':observed==='unknown'||uncertain||!observed?'uncertain':observed==='denied'?'stopped':'pending';
    const prefix=failed?'没有中断或重放失败的那一轮；':'已中断卡住的这一轮；';
    const text=state==='submitted'
      ?(failed?'已在原会话中提交一次用户要求的“检查已有进度后继续”指令，没有中断或重放失败轮次；模型服务故障仍需按实际结果处理。':'已中断卡住的这一轮，并在原会话中发出一次“检查已有进度后继续”的指令。')+'文件、后台命令和消息记录都已保留；Codex 是否已经继续工作，请稍后用 nxbridge status 确认。'
      :prefix+(state==='pending'
        ?'“检查已有进度后继续”的指令已保留，但还没确认送进原会话，会按正常投递接着送。'+(failed?'不要重发指令；':'不要重发指令，也不要再中断；')+'Codex 是否已经继续工作，请稍后用 nxbridge status 确认。'
        :state==='uncertain'
          ?'“检查已有进度后继续”的指令有没有送进原会话暂时确认不了，不会自动重发。'+(failed?'不要重发指令；':'不要重发指令，也不要再中断；')+'请稍后用 nxbridge status 确认。'
          :'“检查已有进度后继续”的指令没有送出，也不会再发；请用 nxbridge status 查看原会话，再决定要不要重新恢复。')+'文件、后台命令和消息记录都已保留。';
    return {...facts,state,recovered:state==='submitted',text:text+(providerIssue?' 本次明确恢复只缩短原生重试等待，不会修复模型服务。':''),
      ...(state!=='submitted'&&error?{error}:{})};
  }
  private async recoverTurn(turnId?:string,preview=false,requestId?:string,selector:TargetSelector={},terminalOrigin?:TerminalOrigin):Promise<unknown>{
    const {pair,membership,peer}=this.restartTarget(selector),endpoint=this.store.endpoint(peer.id);
    this.requireEnabled(peer);
    if(!membership||membership.paused)throw new BridgeError('unowned_runtime','当前房间不可用或已暂停，未执行恢复；请先查看房间状态。');
    if(peer.owner!=='nxbridge')throw new BridgeError('unowned_runtime','目标由用户窗口管理，未执行自动恢复；请在原生窗口中断。');
    if(endpoint?.mode!=='app-server')throw new BridgeError('unowned_runtime','当前托管 Codex 尚未登记可核验的 App Server 端点，未执行恢复；请等待原宿主完成登记后查看状态。');
    const noTakeover=()=>{if(this.takeovers.get(peer.id))throw new BridgeError('foreground_active','接管窗口仍在使用该会话，未中断或发送恢复输入。');};
    if(!preview)noTakeover();
    const health=await this.runtimeHealth.probeTurnHealth(peer,endpoint);
    const failed=health?.state==='failed',failedKey='codexFailedRecovery:'+peer.id,previous=this.store.setting<{sessionId:string;turnId:string;noticeId:string}>(failedKey),alreadyRequested=failed&&previous?.sessionId===peer.sessionId&&previous.turnId===health.turnId;
    const guard=()=>{
      const current=this.store.peer(peer.id),active=this.store.endpoint(peer.id);
      this.requireEnabled(current);
      noTakeover();
      if(this.stopped||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||!this.store.membershipMatches(peer.id,membership)||!active?.active||active.epoch!==endpoint.epoch||active.address!==endpoint.address)throw new BridgeError('session_changed','目标会话、房间或原生端点已经变化，未执行恢复。');
      if(this.store.cooperationFor(peer.id)?.paused||current.state==='paused'||active.pendingContext||this.store.bindings.current(peer.id)?.transitioning)throw new BridgeError('turn_waiting','目标已暂停或正在切换上下文，未执行恢复。');
      if(current.state==='needsHuman'||this.store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))throw new BridgeError('turn_waiting','目标正在等待问题或审批，未执行恢复；请先处理等待。');
    };
    if(preview){
      const eligible=health&&health.progressEvidence!==false&&!health.tools.length&&!health.humanRequests?.length&&health.state!=='needsHuman'&&!this.memberLifecycle.isRestarting(peer.id)&&!alreadyRequested&&(failed||health.state!=='ready'&&health.state!=='networkRetrying'&&!providerBlocked(health)&&Date.now()-health.lastProgressAt>=RECENT_PROGRESS_MS);
      let available=!!eligible;try{guard();}catch{available=false;}
      return{session_id:peer.sessionId,peer_id:peer.id,pair_id:membership.id,runtime:endpoint.pid&&endpoint.procStart?{pid:endpoint.pid,procStart:endpoint.procStart}:undefined,health,...(this.takeovers.get(peer.id)?{recoveryBlocked:'foreground_active'}:alreadyRequested?{recoveryBlocked:'recovery_already_requested',notice_id:previous!.noticeId}:{}),recoveryCommand:available?`nxbridge recover codex --member ${peer.id} --turn ${health!.turnId}`:null};
    }
    if(health?.state==='networkRetrying')await requireExternalTerminal(terminalOrigin);
    if(!health||health.turnId!==turnId)throw new BridgeError('turn_changed','活动 turn 已改变，未中断；请重新查看 status。');
    if(health.progressEvidence===false)throw new BridgeError('progress_unverified','无法核验原生最新轮次，未执行恢复；请先查看 status。');
    if(alreadyRequested)throw new BridgeError('recovery_already_requested','已为这一失败轮次提交过继续指令，不会重复提交；请用 nxbridge status 核对原会话。');
    if(health.state==='ready'||!failed&&Date.now()-health.lastProgressAt<RECENT_PROGRESS_MS)throw new BridgeError('turn_recovered','Codex 最近 30 秒内仍有进展，或这一轮已经正常结束，未执行恢复。');
    if(health.state==='needsHuman'||health.tools.length||health.humanRequests?.length)throw new BridgeError('turn_waiting','目标正在运行工具、等待问题或审批，未执行恢复；请在原生窗口处理。');
    guard();
    if(this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','目标正在恢复，请勿重复提交。');
    const releaseRestart=this.memberLifecycle.beginRestart(peer.id);
    const response={request_id:requestId,pair_id:membership.id,peer_id:peer.id,session_id:peer.sessionId,turn_id:turnId},resultKey='codexRecovery:'+requestId;
    let queued:TurnRecoveryNotice|undefined;
    try{
      this.store.setSetting(resultKey,{...response,state:failed?'preparing':'interrupting'});
      const rpc=await this.adapters.codex.connect(endpoint.address);

      let fresh=this.runtimeHealth.modelRequestHealth(peer,endpoint,this.health.get(endpoint.address,peer.sessionId!));
      if(fresh?.state==='networkRetrying')await requireExternalTerminal(terminalOrigin);
      guard();
      if(failed){
        const thread=await readCodexThread(rpc,peer.sessionId!,{timeout:3000}),latest=thread.turns?.at(-1);
        fresh=this.runtimeHealth.modelRequestHealth(peer,endpoint,this.health.get(endpoint.address,peer.sessionId!));
        guard();
        if(latest?.id!==turnId||latest.status!=='failed'||!codexThreadIdle(thread)||fresh?.turnId!==turnId||fresh.state!=='failed')throw new BridgeError('turn_recovered','执行前复核发现最新失败轮次或原生空闲状态已改变，未追加继续指令。');
      }else{
        if(fresh?.turnId!==turnId||['ready','failed'].includes(fresh.state)||Date.now()-fresh.lastProgressAt<RECENT_PROGRESS_MS)throw new BridgeError('turn_recovered','执行前复核发现 Codex 已有新进展，或这一轮已经变化，未中断。');
        this.store.setSetting('codexRecoveryFence:'+peer.id,{sessionId:peer.sessionId,endpointEpoch:endpoint.epoch,pairId:membership.id,membershipId:membership.membershipId,turnId});
        try{await rpc.request('turn/interrupt',{threadId:peer.sessionId,turnId},{mutation:true,timeout:10000,beforeSend:guard});}
        catch(error){if((error as {uncertain?:boolean}).uncertain===false)this.store.setSetting('codexRecoveryFence:'+peer.id,null);throw error;}
        const deadline=Date.now()+10000;
        while(true){
          const result={thread:await readCodexThread(rpc,peer.sessionId!,{turnId,timeout:3000})},turn=result.thread?.turns?.find((t:any)=>t.id===turnId);
          if(turn?.status==='interrupted')break;
          if(turn?.status&&turn.status!=='inProgress')throw new BridgeError('turn_recovered','这一轮已自行结束，未追加继续指令。');
          if(Date.now()>=deadline)throw new DeliveryError('recovery_uncertain','没能确认这一轮已中断；不会重复中断，也不会重发任务，请用 nxbridge status 查看。',true);await delay(100);
        }
      }
      guard();
      const noticeId=randomUUID();
      const request:TurnRecoveryNotice={...response,notice_id:noticeId,action:failed?'continue_failed':'interrupt_stalled',providerIssue:!!providerBlocked(health)};
      this.store.transaction(()=>{
        if(failed)this.store.setSetting(failedKey,{sessionId:peer.sessionId,turnId,noticeId,requestId,requestedAt:Date.now()});
        this.deliveryHealth.enqueue(membership.id,peer.id,{id:noticeId,source:'turn_health',state:'pending',kind:pair?'explicit_recovery':'room:explicit_recovery',
          scope:pair?this.runtimeHealth.noticeScope(pair,peer):this.roomNoticeScope(peer),...(!pair?{wake:true}:{}),
          ...(failed?{factKey:'explicit_failed:'+peer.sessionId+':'+turnId}:{}),
          message:(failed?`The user explicitly requested recovery after failed native turn ${turnId}${health.modelRequest?' ('+modelRequestText(health.modelRequest)+')':''}. This does not repair the model provider. `:'Explicit recovery after a stalled turn. ')+'Continue the existing authorized task in this same session. First inspect partial file changes and existing command sessions; a command may still be running or may have completed. Do not rerun completed mutations/tests or resend prior messages. Report any uncertainty and continue from durable state.'});
        this.store.setSetting(resultKey,this.turnRecoveryReceipt(request,'pending'));
      });
      queued=request;
      const current=this.store.updatePeer(peer.id,{state:'ready'});

      if(pair)this.codexDirect.nativeReady(current,endpoint,pair.id);
      else this.roomServices?.runtime.nativeReady(current,endpoint);
      releaseRestart();
      if(pair)await this.signalCodexWake(current,endpoint);
      else await this.pump();
      const result=this.turnRecoveryReceipt(request,this.deliveryHealth.noticeState(membership.id,peer.id,noticeId));
      this.store.setSetting(resultKey,result);
      return result;
    }catch(error){
      const uncertain=error instanceof DeliveryError&&error.uncertain,detail=describeError(error);
      if(queued){
        const result=this.turnRecoveryReceipt(queued,this.deliveryHealth.noticeState(membership.id,peer.id,queued.notice_id),detail,uncertain);
        this.store.setSetting(resultKey,result);
        if(!uncertain)return result;
      }else this.store.setSetting(resultKey,{...response,state:uncertain?'uncertain':'stopped',error:detail});
      throw error;
    }
    finally{releaseRestart();queueMicrotask(()=>void this.pump());}
  }
  private restartTarget(selector:RestartSelector|string={}){
    const input=typeof selector==='string'?{session_id:selector}:selector,sessionId=input.session_id;
    let peer:Peer,caller:Peer|undefined;
    if(input.partner){
      if((input.native?.host??input.actor?.host)==='codex'&&!input.target_member_id||!input.native&&!input.actor)
        throw new BridgeError('partner_context_required','重启搭档需要当前原生房间身份；Codex 窗口还须明确指定另一个成员。');
      caller=input.actor?this.partnerActor(input.actor):nativeControlCaller(this.store,input.native!);
      if(!['root','fork'].includes(caller.kind)||input.actor?.via)throw new BridgeError('partner_context_required','仅独立主会话可重启当前房间成员。');
      peer=roomControlMember(this.store,caller,input,{host:'codex',otherOnly:true});
      if(input.peer_id&&input.peer_id!==peer.id)throw new BridgeError('session_changed','预检后的搭档已经变化，未执行重启。');
      if(peer.owner!=='nxbridge')throw new BridgeError('unowned_runtime','当前搭档由用户窗口管理，不能由 AI 自动重启；请告知用户在原窗口恢复原会话。');
    }else{
      const source=input.actor?this.partnerActor(input.actor):input.peer_id&&!input.target_member_id?this.store.peer(input.peer_id):undefined;
      try{
        peer=source&&(input.actor||source.host!=='codex')?
          roomControlMember(this.store,source,input,{host:'codex',includeSelf:true}):
          terminalControlMember(this.store,input,'codex',()=>true,member=>`nxbridge restart codex --member ${member.id}`);
      }catch(error){
        const code=(error as BridgeError).code;
        if(code==='unpaired')throw new BridgeError('session_missing','找不到有持久 ID 的 Codex 会话，请明确指定成员。');
        if(code==='target_mismatch'&&!input.target_member_id)throw new BridgeError('pair_selector_mismatch','指定的成员、配对或会话不一致。');
        throw error;
      }
    }
    const membership=this.store.cooperationFor(peer.id),pair=this.store.pairFor(peer.id);
    if(sessionId&&sessionId!==peer.sessionId||input.pair_id&&input.pair_id!==membership?.id||
      input.expected_membership_id&&input.expected_membership_id!==membership?.membershipId)
      throw new BridgeError('session_changed','预检后的会话或房间已经变化，未执行重启。');
    if(!peer.sessionId)throw new BridgeError('session_missing','目标需要有已登记的原会话 ID。');
    if(!['root','fork'].includes(peer.kind))throw new BridgeError('invalid_restart_target','只能重启独立的 Codex 主会话或 fork，不能重启子代理。');
    return{pair,membership,peer,caller};
  }
  private async refreshCodexSubagents(root?:Peer,runtime?:Endpoint):Promise<void>{
    const peers=this.store.peers(),endpoints=this.store.endpoints();
    const observations:Promise<unknown>[]=[];
    for(const peer of peers)if(peer.host==='codex'&&peer.kind==='subagent'&&this.enabled(peer.id))
      for(const endpoint of endpoints.filter(ep=>ep.peerId===peer.id&&ep.active&&ep.mode==='app-server'&&(!runtime||ep.address===runtime.address))){
        const current=()=>!this.stopped&&this.enabled(peer.id)&&this.store.getPeer(peer.id)?.sessionId===peer.sessionId
          &&this.store.endpoints(peer.id).some(ep=>ep.epoch===endpoint.epoch&&ep.active&&ep.address===endpoint.address&&ep.pid===endpoint.pid&&ep.procStart===endpoint.procStart&&ep.runtimeId===endpoint.runtimeId);
        observations.push(this.pumpStage('subagent_observe:'+peer.id,async()=>{

        if((!runtime||!codexRuntimeEndpoint(endpoint,runtime))&&endpoint.pid&&endpoint.procStart&&await ownedProcessState({pid:endpoint.pid,startedAt:endpoint.procStart})==='dead'){
          if(current()){this.store.deactivate(peer.id,endpoint.epoch);if(!this.store.endpoint(peer.id))this.store.updatePeer(peer.id,{state:'offline'});}
          return;
        }
        if(root&&(!runtime||!codexRuntimeEndpoint(endpoint,runtime)||!codexRuntimeChild(root,peer,runtime,peers,endpoints)))return;
        if(current())await this.adapters.codex.observe(peer,endpoint);
        }));
      }
    await Promise.all(observations);
  }
  private codexRestartChildren(peer:Peer,runtime:Endpoint):Peer[]{
    const peers=this.store.peers(),endpoints=this.store.endpoints(),children=peers.filter(child=>child.id!==peer.id&&codexRuntimeChild(peer,child,runtime,peers,endpoints)),ids=new Set(children.map(child=>child.id));
    if(endpoints.some(ep=>ep.active&&ep.mode==='app-server'&&ep.address===runtime.address&&ep.peerId!==peer.id&&(!codexRuntimeEndpoint(ep,runtime)||!ids.has(ep.peerId))))
      throw new BridgeError('shared_runtime','这个后台还运行着另一个 Codex 会话，未执行重启。');
    return children;
  }
  private async reconcileCodexRestartFamily(peer:Peer,endpoint:Endpoint):Promise<void>{
    await Promise.all([peer,...this.codexRestartChildren(peer,endpoint)].map(member=>this.reconcile(member.id)));
    await this.observeCodexRestartWakes(peer,endpoint);
  }
  private async observeCodexRestartWakes(peer:Peer,endpoint:Endpoint):Promise<void>{
    await Promise.all([this.observeCodexWake(peer,endpoint),...this.codexRestartChildren(peer,endpoint).map(child=>this.observeCodexWake(child))]);
  }
  private restartWakeCandidate(peer:Peer,endpoint:Endpoint){
    const room=this.store.cooperationFor(peer.id);
    if(!room||room.paused||endpoint.daemon||this.codexWakeWork.has(peer.id)||!endpoint.pid||!endpoint.procStart)return;
    const scope=this.codexWakeObservationScope(peer,endpoint),wake=scope&&this.codexWake.restartCandidate(peer.id,scope);
    if(!wake)return;
    const pending=room.kind==='room'?this.store.rooms.pendingGroupActivity(peer.id).length:this.store.pendingCount(peer.id);
    if(pending||this.store.restartUnsettled(peer.id)||this.subagentCompletions.pending(peer)||this.subagentCompletions.blocked(peer))return;
    const visible=room.kind==='room'?this.roomNoticeView(peer,false)?.visible:undefined;
    if(this.deliveryHealth.hasPending(room.id,peer.id,visible))return;
    return wake;
  }
  private codexHookConditions(peer:Peer):unknown[]{
    const pair=this.store.cooperationFor(peer.id),pending=this.store.restartUnsettled(peer.id),
      unsettled=pending?(pair?.kind==='room'&&pair.membershipId?this.store.rooms.delivery({messageId:pending.id,membershipId:pair.membershipId}):this.store.message(pending.id)):undefined,
      wake=this.codexWake.pending(peer.id);
    return[this.runtime?.generation,peer.state,peer.pauseReason,pair?.id,pair?.membershipId,pair?.paused,this.takeovers.get(peer.id)?.id,
      this.takeoverPermissions.blocksControl(peer.id),hostingRecord(this.store,peer)?.phase,this.profiles.blocks(peer),this.profiles.intent(peer)?.status,
      pending&&unsettled?[pending.id,unsettled.state,unsettled.attempts,unsettled.updatedAt]:null,
      wake?[wake.scope,wake.anchor,wake.at,wake.turnId]:null,
      this.store.questions(true).filter(question=>question.from===peer.id||question.to===peer.id).map(question=>[question.id,question.status])];
  }
  private requireRestartEndpoint(endpoint:Endpoint|undefined,expected?:CodexRuntimeRoute):asserts endpoint is Endpoint{
    if(!endpoint||endpoint.mode!=='app-server')throw new BridgeError('unowned_runtime','目标没有可核验的独立 App Server，未执行重启；请通过原生方式恢复原会话。');
    if(expected&&!codexRuntimeEndpoint(endpoint,expected,'route'))throw new BridgeError('session_changed','预检后的后台代次已经改变，未执行重启。');
  }
  private restartGuard(peer:Peer,endpoint:Endpoint,pair:Pair|undefined,checkDelivery=true,selector?:RestartSelector,options:{identityMigration?:boolean;beforeReconcile?:boolean;beforeWakeVerification?:boolean;absent?:ReadonlySet<string>;verifiedUnknown?:ReadonlyMap<string,{attempts:number;updatedAt:number}>;verifiedChildren?:ReadonlyMap<string,{sessionId:string|null;membership:CooperationMembership|undefined;copies:ReadonlyMap<string,{attempts:number;updatedAt:number}>}>;membership?:CooperationMembership;caller?:Peer}={}):void{
    const {identityMigration=false,beforeReconcile=false,beforeWakeVerification=false,absent,verifiedUnknown,membership,caller}=options;
    const checkChildDelivery=checkDelivery;
    this.requireEnabled(peer);
    if(selector?.hooks_refresh){
      if(!selector.expected_runtime)throw new BridgeError('runtime_unverified','自动刷新缺少原运行时代次，未停止会话。');
      this.codexHooks.guard(peer,endpoint);
    }
    if(this.takeovers.get(peer.id))throw new BridgeError('foreground_active','接管窗口仍在使用该后台，未重启。');
    if(this.takeoverPermissions.blocksControl(peer.id))throw new BridgeError('restore_unconfirmed','原生权限恢复结果尚待核验，未重启。');
    if(selector?.partner){
      const selected=this.restartTarget(selector);
      if(!selected.membership||selected.peer.id!==peer.id||!caller||selected.caller?.id!==caller.id||selected.caller?.sessionId!==caller.sessionId)
        throw new BridgeError('session_changed','当前搭档已经改变，未执行重启。');
      if(selected.membership.paused)throw new BridgeError('pair_paused','当前房间已暂停，未执行自动重启。');
      if(this.store.peer(peer.id).state!=='ready')throw new BridgeError('session_busy','搭档尚未就绪，未执行重启。');
      if([caller.id,peer.id].some(id=>!this.enabled(id)||this.store.bindings.current(id)?.transitioning||this.store.endpoint(id)?.pendingContext))throw new BridgeError('context_transition','房间窗口已停用或正在切换上下文，未执行重启。');

      const unsettled=beforeReconcile?undefined:this.store.partnerRestartUnsettled(selected.membership.id,peer.id,verifiedUnknown,checkDelivery);
      if(unsettled)throw new BridgeError('delivery_unsettled',`发往目标 Codex 的消息 ${unsettled.id} 仍为 ${unsettled.state}，未执行重启。`);
      checkDelivery=false;
    }
    if(!identityMigration){
      const direct=this.codexDirect.status(peer.id),wake=this.codexWake.pending(peer.id);
      if(direct?.attempts.length||direct?.continuation?.uncertain||this.codexWakeWork.has(peer.id)||this.codexWake.inFlight(peer.id)||wake?.attempts&&!(beforeWakeVerification&&this.restartWakeCandidate(peer,endpoint)))throw new BridgeError('delivery_unsettled','有消息或唤醒还在核对宿主接收状态，未执行重启；核对清楚前不会自动重发。');
    }
    const current=this.store.peer(peer.id);
    if(this.stopped||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId)throw new BridgeError('session_changed','会话归属或身份已经变化，未执行重启。');
    if(membership?!this.store.membershipMatches(peer.id,membership):pair&&this.store.pairFor(peer.id)?.id!==pair.id)
      throw new BridgeError('session_changed','目标房间已经切换或解除，未执行重启。');

    const currentEndpoint=this.store.endpoint(peer.id)??(identityMigration?this.store.endpoints(peer.id).filter(value=>value.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0]:undefined);
    if(!codexRuntimeEndpoint(currentEndpoint,endpoint,'route')||this.store.endpoints(peer.id).some(e=>e.active&&e.mode==='embedded'))throw new BridgeError('session_changed','目标端点已经变化或接入用户窗口，未执行重启。');

    if(identityMigration?['paused','needsHuman'].includes(current.state):!codexOpenRestartEligible(current,{allowPaused:!selector?.preserve_pause}))throw new BridgeError('session_busy','目标未处于空闲状态，未执行重启；不会中断任务、问题或审批。');
    if(this.store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))throw new BridgeError('question_pending','目标有挂起问题，未执行重启；请先回答或升级当前问题。');
    const unsettled=!selector?.partner&&(checkDelivery||!identityMigration&&!beforeReconcile)?this.store.restartUnsettled(peer.id,identityMigration?absent:undefined,{verifiedUnknown,checkUnknown:checkDelivery}):undefined;
    if(unsettled)throw new BridgeError('delivery_unsettled',`消息 ${unsettled.id} 仍为 ${unsettled.state}，未执行重启；先核对宿主接收状态，不会自动重发。`);
    for(const child of this.codexRestartChildren(peer,endpoint)){
      if(this.store.endpoints(child.id).some(ep=>ep.active&&codexRuntimeEndpoint(ep,endpoint))&&!['ready','paused','offline'].includes(child.state))
        throw new BridgeError('subagent_active','Codex 还有子代理在运行，未执行重启；等它们结束后再试一次。');
      if(this.store.questions(true).some(question=>question.from===child.id||question.to===child.id))throw new BridgeError('question_pending','子代理有挂起问题，未执行重启；请先处理当前问题。');
      const proof=options.verifiedChildren?.get(child.id);
      if(proof&&(proof.sessionId!==child.sessionId||!this.store.membershipMatches(child.id,proof.membership)))throw new BridgeError('session_changed','子代理会话或成员资格已改变，未执行重启。');
      const direct=this.codexDirect.status(child.id),wake=this.codexWake.pending(child.id),
        unsettled=beforeReconcile?undefined:this.store.subagentRestartUnsettled(child.id,{verifiedUnknown:proof?.copies,checkUnknown:checkChildDelivery});
      if(direct?.attempts.length||direct?.continuation?.uncertain||this.codexWake.inFlight(child.id)||wake?.attempts||unsettled)throw new BridgeError('delivery_unsettled','子代理仍有消息或唤醒在核对接收状态，未执行重启；核对清楚前不会自动重发。');
    }
  }
  private restartCodex(selector:RestartSelector={},transport?:{endpoint:Endpoint;options:CodexRestartOptions}):Promise<unknown>{
    const kind=transport?transport.options.lostSocketRecovery?'transport_recovery':'transport_migration':'command';
    return withCodexRestartTiming({kind,brokerGeneration:this.runtime?.generation},timing=>this.store.event('codex.restart.timing',timing),
      ()=>this.restartCodexInner(selector,transport));
  }
  private async restartCodexInner(selector:RestartRequest,transport?:{endpoint:Endpoint;options:CodexRestartOptions}):Promise<unknown>{

    let stopSubmitted=false;
    try{return await this.performCodexRestart(selector,transport,()=>{stopSubmitted=true;});}
    catch(error){
      if(!stopSubmitted&&error instanceof Error)Object.assign(error,{restartPhase:'before_stop'});
      throw error;
    }
  }
  private async performCodexRestart(selector:RestartRequest,transport:{endpoint:Endpoint;options:CodexRestartOptions}|undefined,onStopSubmitted:()=>void):Promise<unknown>{
    const {pair,membership,peer,caller}=timeCodexRestart('target',()=>this.restartTarget(selector));
    const endpoint=this.store.endpoint(peer.id);
    traceCodexRestartTarget(peer,endpoint??transport?.endpoint);
    if(transport&&peer.owner!=='nxbridge')throw new BridgeError('session_changed','原会话已由用户窗口管理，未自动停止。');
    if(peer.owner==='user'){traceCodexRestartHeld('user_window');return{restarted:false,session_id:peer.sessionId,text:manualCodexRestart(peer)};}
    if(this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isRestartChecking(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请勿重复提交。');
    this.requireRestartEndpoint(endpoint,selector.expected_runtime);
    if(transport&&!codexRuntimeEndpoint(endpoint,transport.endpoint,'route'))throw new BridgeError('session_changed','连接迁移前原端点已改变，未自动停止。');
    const verifiedUnknown=new Map<string,{attempts:number;updatedAt:number}>();
    const verifiedChildren=new Map<string,{sessionId:string|null;membership:CooperationMembership|undefined;copies:Map<string,{attempts:number;updatedAt:number}>}>();
    const roomGuard={membership,caller};
    const guard=(checkDelivery=true,beforeReconcile=false)=>timeCodexRestart('guard',()=>this.restartGuard(peer,endpoint,pair,checkDelivery,selector,{...roomGuard,verifiedUnknown,verifiedChildren,beforeReconcile,beforeWakeVerification:!checkDelivery}));
    let wake:ReturnType<Broker['restartWakeCandidate']>;
    const unknownCopies=(target:Peer,member:CooperationMembership|undefined)=>{
      const membershipId=member?.kind==='room'?member.membershipId:undefined;
      return membershipId?this.store.recycleDeliveryFacts(member!.id,target.id).flatMap(value=>{
        const copy=this.store.rooms.delivery({messageId:value.id,membershipId});
        return copy?.state==='unknown'&&!this.store.rooms.isRetiredUnknown(copy,target.sessionId)?[{id:value.id,attempts:copy.attempts,updatedAt:copy.updatedAt}]:[];
      }):this.store.reconcilable(target.id).map(value=>this.store.message(value.id)).filter(message=>message.state==='unknown');
    };
    const verifyCopies=async(target:Peer,member:CooperationMembership|undefined,thread:CodexThread,proof:Map<string,{attempts:number;updatedAt:number}>,confirmTailTurn?:ConfirmCodexTailTurn)=>{
      const current=()=>{
        guard(false);
        if(this.store.getPeer(target.id)?.sessionId!==target.sessionId||!this.store.membershipMatches(target.id,member))throw new BridgeError('session_changed','核验期间原会话或成员资格已经改变，未执行重启。');
      };
      const unknown=unknownCopies(target,member);
      if(unknown.length){
        const verified=await this.verifyCodexRestartHistory(target,thread,current,confirmTailTurn);
        for(const message of unknown)if(verified.has(message.id))proof.set(message.id,{attempts:message.attempts,updatedAt:message.updatedAt});
      }else if(thread.id!==target.sessionId)throw new BridgeError('delivery_unsettled','原生投递核验的会话不符，未停止运行时。');
      current();
    };
    const verifyDelivery:VerifyCodexRestartDeliveries=async(thread,childThreads=[],confirmTailTurn)=>{
      await this.reconcileCodexRestartFamily(peer,endpoint);guard(false);
      await verifyCopies(peer,membership,thread,verifiedUnknown,confirmTailTurn);
      for(const child of this.codexRestartChildren(peer,endpoint)){
        if(!unknownCopies(child,this.store.cooperationFor(child.id)).length)continue;
        const snapshot=childThreads.find(value=>value.id===child.sessionId);
        if(!snapshot)throw new BridgeError('delivery_unsettled','子代理缺少同一次原生空闲核验，未停止运行时。');
        const proof={sessionId:child.sessionId,membership:this.store.cooperationFor(child.id),copies:new Map<string,{attempts:number;updatedAt:number}>()};
        await verifyCopies(child,proof.membership,snapshot,proof.copies,confirmTailTurn);
        verifiedChildren.set(child.id,proof);
      }

      guard(false);
      if(wake&&thread.id===peer.sessionId&&this.restartWakeCandidate(peer,endpoint)&&this.codexWake.settleQuiesced(peer.id,wake))this.pairAnomalies.integration(peer,{pickup:null});
    };

    await timeCodexRestart('refresh_children',()=>this.refreshCodexSubagents(peer,endpoint));
    await timeCodexRestart('wake_history',()=>this.observeCodexRestartWakes(peer,endpoint));guard(false,true);
    if(this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isRestartChecking(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请勿重复提交。');
    const precheck=selector.hooks_refresh?this.memberLifecycle.prepareRestart(peer.id):undefined;
    const releaseRestart=precheck?.release??this.memberLifecycle.beginRestart(peer.id);
    const recordCleanup=(cleanup:McpCleanupReceipt[]|undefined)=>{
      if(cleanup&&this.store.getPeer(peer.id)?.sessionId===peer.sessionId)this.store.faults.sync('mcp_cleanup_record:'+peer.id,()=>recordMcpCleanup(this.store,peer,cleanup.flatMap(receipt=>receipt.survivors)));
    };
    try{

      await timeCodexRestart('wait_pump',()=>this.pumping);
      await timeCodexRestart('wait_preparation',()=>this.memberLifecycle.preparation(peer.id));guard(false,true);
      await timeCodexRestart('reconcile',()=>this.reconcileCodexRestartFamily(peer,endpoint));guard(false);wake=this.restartWakeCandidate(peer,endpoint);
      const custody=()=>{
        const current=this.store.peer(peer.id),currentRoom=this.store.cooperationFor(peer.id);
        if(this.stopped||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||!this.store.membershipMatches(peer.id,membership)||currentRoom?.paused&&!selector.preserve_pause||!this.enabled(peer.id)||pair&&!this.enabled(pair.claude)||this.takeovers.get(peer.id)||this.memberLifecycle.isRetiring(peer.id))throw new BridgeError('session_changed','原生进程退出后房间、会话或归属已改变，未继续自动启动。');
      };
      const stopGuard=(stage?:'prepare')=>timeCodexRestart('guard',()=>this.restartGuard(peer,endpoint,pair,stage!=='prepare',selector,{...roomGuard,verifiedUnknown,verifiedChildren,beforeWakeVerification:stage==='prepare'}));
      const result=await this.adapters.codex.restart(peer,endpoint,stopGuard,{...transport?.options,
        deliveryChildren:this.codexRestartChildren(peer,endpoint).filter(child=>unknownCopies(child,this.store.cooperationFor(child.id)).length>0).flatMap(child=>child.sessionId?[child.sessionId]:[]),
        profileReadGuard:()=>guard(false),
        onStopSubmitted:()=>{transport?.options.onStopSubmitted?.();if(selector.hooks_refresh&&selector.request_id)this.codexHooks.stopping(selector.request_id);onStopSubmitted();},
        requesterSession:codexRequester(this.store,peer),verifyDelivery,...(precheck?{
          beforeCommit:async()=>{
            precheck.hold();
            await timeCodexRestart('wait_commit_pump',()=>this.pumping);
            await timeCodexRestart('wait_commit_preparation',()=>this.memberLifecycle.preparation(peer.id));guard(false,true);
            if(selector.request_id)this.codexHooks.committing(selector.request_id);
          },
          beforeStop:()=>this.codexHooks.guard(peer,endpoint),beforeLaunch:custody,
        }:{}),...(transport?{beforeLaunch:async()=>{custody();await transport.options.beforeLaunch?.();custody();}}:membership?.kind==='room'?{beforeLaunch:custody}:{})});
      recordCleanup(result.mcpCleanup);
      traceCodexRestartReplacement(undefined,result.pid);
      if(transport)custody();
      return timeCodexRestart('broker_post_ack',()=>{
        if(!this.store.membershipMatches(peer.id,membership))throw new BridgeError('session_changed','新后台已返回，原成员资格已经改变，请核对会话状态。');
        this.store.recordLegacyCodexRetirement(peer,endpoint,verifiedUnknown);
        for(const [id,proof] of verifiedChildren){
          const child=this.store.getPeer(id);
          if(child?.sessionId===proof.sessionId&&this.store.membershipMatches(id,proof.membership))this.store.recordLegacyCodexRetirement(child,endpoint,proof.copies,peer);
        }
        if(!selector.preserve_pause&&this.store.peer(peer.id).state==='paused')this.store.updatePeer(peer.id,{state:'ready'});
        this.store.deactivate(peer.id,endpoint.epoch);
        this.pairAnomalies.restarted(this.store.peer(peer.id));if(pair)this.runtimeHealth.refreshNoticeConditions(pair,'codex_restarted');
        this.memberLifecycle.clearBackoff(peer.id);
        this.codexHooks.completed(peer);
        this.store.event('codex.restarted',{peerId:peer.id,sessionId:peer.sessionId,oldPid:result.oldPid,pid:result.pid});
        return{restarted:true,session_id:peer.sessionId,old_pid:result.oldPid,pid:result.pid,notes:result.notes??[],...(result.mcpCleanup?{mcp_cleanup:result.mcpCleanup}:{}),text:`Codex 已用新运行时恢复原会话 ${peer.sessionId}（进程 ${result.oldPid} → ${result.pid}）。历史、模型 ${result.resumed.model} 和推理强度 ${result.resumed.reasoningEffort??'默认'} 保持；后续调用加载当前 MCP、插件和技能。`+(result.notes?.length?'\n'+result.notes.join('\n'):'')};
      });
    }catch(error){
      recordCleanup((error as {mcpCleanup?:McpCleanupReceipt[]}|null)?.mcpCleanup);
      if(error instanceof BridgeError&&error.code==='restart_incomplete'){
        const current=this.store.peer(peer.id);
        if(current.owner==='nxbridge'&&current.sessionId===peer.sessionId&&this.store.membershipMatches(peer.id,membership)){
          if(!transport&&!(selector.preserve_pause&&current.state==='paused'))this.store.updatePeer(peer.id,{state:'paused',pauseReason:'restart_incomplete'});
          else if(current.state!=='paused')this.store.updatePeer(peer.id,{state:'offline',pauseReason:undefined});
        }
      }
      if(!(error instanceof BridgeError))throw new BridgeError('restart_verification_failed','重启过程中出错，没能确认结果（原会话是否已停止以 nxbridge status 为准）。原因：'+describeError(error));
      throw error;
    }finally{releaseRestart();queueMicrotask(()=>void this.pump());}
  }
  async dispatch(method:string,raw:unknown,context?:{connected?:()=>boolean}):Promise<unknown>{
    if(this.stopped)throw new BridgeError('stopping','协调器正在关闭，请等待新实例就绪。');
    const startup=this.startupActive&&this.startupServing&&STARTUP_SERVING_METHODS.has(method);
    if(this.startupActive&&!startup)throw new BridgeError('starting','协调器正在恢复，请稍后重试。');

    const receipt=this.handoff==='draining'&&method==='hook.client.ack'&&(raw as {receipt?:string}|null)?.receipt;
    if(this.producersPaused&&!startup&&!(receipt&&this.hookReceipts.has(receipt)))throw new BridgeError(this.stopped?'stopping':'handoff_retry','协调器暂不接受新请求，请重连后重试。');
    return this.dispatchAdmitted(method,raw,false,context);
  }
  private dispatchAdmitted(method:string,raw:unknown,deferRoomPickup=false,context?:{connected?:()=>boolean}):Promise<unknown>{
    return this.track(async()=>{
      try{const result=await this.dispatchRequest(method,raw,deferRoomPickup,context);this.recordModCall(method,raw);return result;}
      catch(error){
        if(error instanceof BridgeError){
          const detail=modelRoomError(error,()=>{

            try{
              const input=raw as {actor?:Actor;host?:Actor['host'];sessionId?:string}|null;
              const actor=input?.actor??(input?.host&&input.sessionId?input as Actor:undefined);
              const peers=actor?.memberId?[this.store.getPeer(actor.memberId)]:actor?this.store.peersForSession(actor.host,actor.sessionId):[];
              return peers.some(peer=>peer&&this.store.cooperationFor(peer.id)?.kind==='room');
            }catch{return false;}
          });
          Object.assign(error,{model_message:detail.message,...(detail.user_text?{user_text:detail.user_text}:{})});
        }
        this.recordModCall(method,raw,error);if(['hook','hook.client','hook.client.mcp','hook.client.claude',CLAUDE_SESSION_END_METHOD,CLAUDE_MOD_END_METHOD].includes(method))this.recordHookFailure(raw,error);throw error;
      }
    },method==='question.wait');
  }
  private recordHookFailure(raw:unknown,error:unknown):void{
    if(!raw||typeof raw!=='object')return;
    const input=raw as Record<string,unknown>,event=(input.input??input) as Record<string,unknown>,sessionId=event.session_id;
    if(typeof sessionId!=='string')return;
    const detail=describeError(error),code=String((error as {code?:unknown})?.code??'hook_failed');
    if(['hook_identity_unavailable','process_identity_unknown','native_identity_unavailable'].includes(code))return;
    const key=typeof event.context_key==='string'?event.context_key:undefined;
    if(!key){process.stderr.write(`nxbridge hook failed (${code}): ${detail}\n`);return;}
    const candidates=this.store.peers().filter(peer=>{
      const endpoint=this.store.endpoint(peer.id),native=endpoint?.native??endpoint;
      return peer.sessionId===sessionId&&endpoint?.active&&key.startsWith(`${native?.pid}:${native?.procStart}:`);
    });
    for(const peer of candidates){
      const key='hookCallFailure:'+peer.id,previous=this.store.setting<{at:number;error:string}>(key);
      if(!previous||previous.error!==detail||Date.now()-previous.at>=60000){
        this.store.setSetting(key,{at:Date.now(),error:detail});
        this.store.event('hook.broker.failed',{peerId:peer.id,sessionId,event:event.hook_event_name,code});
        process.stderr.write(`nxbridge hook failed (${peer.id}, ${code}): ${detail}\n`);
      }
      this.pairAnomalies.integration(peer,{hookError:detail});
    }
  }

  private recordModCall(method:string,raw:unknown,error?:unknown):void{
    if(!raw||typeof raw!=='object')return;
    const input=raw as Record<string,unknown>,reported=modDiagnosticsSchema.safeParse(input.mod_diagnostics),read=modReadDiagnosticsSchema.safeParse(input.mod_read_diagnostics),questions=method==='register'?questionDiagnosticsSchema.safeParse(input.question_diagnostics):undefined;
    let operation=method==='observe'?'observe':method==='peer.state'?'state':method==='register'&&['observe','state'].includes(String(input.mod_operation))?String(input.mod_operation):undefined;
    if(!operation&&!reported.success&&!read.success&&!questions?.success)return;
    let sessionId:string|undefined,peerId:string|undefined,binding:Actor['binding'],reportedBinding:Actor['binding'];
    if(method==='register'){
      const parsed=registerSchema.safeParse(raw);if(!parsed.success)return;
      sessionId=parsed.data.sessionId;const window=registrationWindow(parsed.data),current=window?this.store.bindings.get(windowKey(window)):undefined;
      peerId=current?.peerId;if(current)binding={key:current.key,epoch:current.epoch};
      const expected=actorSchema.shape.binding.safeParse(input.expectedBinding);if(expected.success)reportedBinding=expected.data;
    }else{
      const parsed=actorSchema.safeParse(input.actor);if(!parsed.success)return;
      sessionId=parsed.data.sessionId;reportedBinding=parsed.data.binding;
      const current=reportedBinding?this.store.bindings.get(reportedBinding.key):undefined;peerId=current?.peerId??parsed.data.memberId;
      if(current)binding={key:current.key,epoch:current.epoch};
    }
    const context={peerId,sessionId,binding,reportedBinding};
    if(read.success){
      const key=peerId?'modReadDiagnostic:'+peerId:undefined,previous=key?this.store.setting<{diagnostic:z.infer<typeof modReadDiagnosticsSchema>}>(key):undefined,last=previous?.diagnostic.last_error;
      if(!last||last.at!==read.data.last_error.at||last.op!==read.data.last_error.op||last.code!==read.data.last_error.code)this.store.event('mod.read.failure',{...context,diagnostic:read.data});
      if(key)this.store.setSetting(key,{...context,diagnostic:read.data,reportedAt:Date.now()});
    }
    if(questions?.success&&questions.data.length)this.store.event('mod.question_source',{...context,trace:questions.data});
    if(reported.success){
      const key=peerId?'modReceiptDiagnostic:'+peerId:undefined,old=key?this.store.setting<{diagnostic:z.infer<typeof modDiagnosticsSchema>}>(key):undefined,last=old?.diagnostic.last_error;
      if(!last||last.at!==reported.data.last_error.at||last.op!==reported.data.last_error.op||last.code!==reported.data.last_error.code){
        this.store.event('mod.receipt.failure',{...context,diagnostic:reported.data});
      }
      if(key)this.store.setSetting(key,{...context,diagnostic:reported.data,reportedAt:Date.now()});
    }
    if(error&&operation)this.store.event('mod.rpc.rejected',{...context,method,operation,code:error instanceof BridgeError?error.code:error instanceof Error?error.name:'unknown'});
  }
  private async dispatchRequest(method:string,raw:unknown,deferRoomPickup=false,context?:{connected?:()=>boolean}):Promise<unknown>{
    if(method===CLAUDE_SESSION_END_METHOD)return this.claudeSessionEnd(raw);
    if(method===CLAUDE_MOD_END_METHOD)return this.claudeSessionEnd(raw,CLAUDE_MOD_END_REQUEST_MS);

    if(method==='hook.client.claude'&&(raw as {input?:{hook_event_name?:unknown}}|undefined)?.input?.hook_event_name==='SessionEnd')return this.clientHook(raw,'claude');
    const actor=(raw as {actor?:Actor}|undefined)?.actor;
    if(actor&&!['status','member.switch','config.model','config.human','config.human.refused'].includes(method)){
      const peer=this.store.resolve(actor);if(peer&&!this.enabled(peer.id)){
        const input=raw as Record<string,unknown>;
        if(method==='hook'&&input.hook_event_name==='UserPromptSubmit'&&isEmbeddedWake(input.prompt))return{continue:false};
        if(!QUIET_OFF_METHODS.has(method))requireHostEnabled(this.config,peer.host);
        return{...this.offResult(peer),...(method==='receive'?{messages:[]}:{})};
      }
    }
    this.questions.sweep();
    this.syncLaunchPreferences();
    if(method.startsWith('room.formation.')){
      if(!this.roomFormation)throw new BridgeError('formation_unavailable','当前协调器未启用统一组队。');
      return this.roomFormation.dispatch(method,raw);
    }
    switch(method){
      case'claude.mcp.authorize':{
        const p=z.object({origin:z.object({sessionId:text,pid:z.number().int().positive(),procStart:text}),input:z.object({
          tool_use_id:z.string().max(256).optional(),tool_name:text,tool_input:z.unknown().optional(),
        }).strict()}).strict().parse(raw);
        const peer=this.store.find('claude',p.origin.sessionId),endpoint=peer&&this.store.endpoint(peer.id);
        if(!endpoint||endpoint.pid!==p.origin.pid||endpoint.procStart!==p.origin.procStart)throw new BridgeError('root_tool_unverified','原生主会话的进程代次已改变。');
        return{authorized:this.claudeMcpAuthority.issue(p.origin,p.input)};
      }
      case'claude.mcp.consume':{
        const p=z.object({origin:z.object({sessionId:text,pid:z.number().int().positive(),procStart:text}),tool_use_id:z.string().max(256).optional(),
          tool:z.enum(CLAUDE_ROOT_TOOLS),input:z.unknown()}).strict().parse(raw);
        this.claudeMcpAuthority.consume(p.origin,p.tool_use_id,p.tool,p.input);
        return{authorized:true};
      }
      case'agy.mcp.identity':{
        const p=z.object({token:text,bridge_pid:z.number().int().positive(),bridge_proc_start:text}).strict().parse(raw);
        if(!this.roomServices)throw new BridgeError('agy_mcp_unverified','当前协调器未启用 AGY 房间宿主。');
        return this.roomServices.agy.mcpIdentity(p.token,p.bridge_pid,p.bridge_proc_start);
      }
      case'agy.hook.event':{
        const p=z.object({
          token:text,
          event:z.literal('PreInvocation'),
          conversation_id:text,
          invocation_num:z.number().int().nonnegative().optional(),
          initial_num_steps:z.number().int().nonnegative().optional(),
          transcript_path:text.optional(),
          hook_pid:z.number().int().positive(),
          started_at:z.number().finite(),
        }).strict().parse(raw);
        if(!this.roomServices)throw new BridgeError('agy_mcp_unverified','当前协调器未启用 AGY 房间宿主。');
        return this.roomServices.agy.hookEvent(p,context?.connected);
      }
      case'room.status':{
        const p=z.object({actor:actorSchema}).strict().parse(raw);
        return redactDiagnosticView(this.roomStatus(p.actor));
      }
      case'room.send':{
        const input=roomSendSchema.parse(raw),sender=this.partnerActor(input.actor);
        const replay=this.store.selections.replayLineageDraft(sender,input,this.config,()=>roomRequestFingerprint(input));
        if(replay)return replay;
        const formationReplay=this.roomFormation?.formation.replayDraft(sender,input);if(formationReplay)return formationReplay;
        return this.sendRoom(input,sender);
      }
      case'image.capture':{
        const p=z.object({actor:actorSchema,credential:z.unknown(),input:imageCaptureSchema}).strict().parse(raw);
        const receipt=bindModReadReceipt(this.home,p.credential,p.actor.sessionId,p.actor.binding),{peer,endpoint}=this.modReadPeer(p.actor,receipt);
        if(p.actor.via||!this.roomServices)throw new BridgeError('image_capture_unavailable','当前入口不支持原生用户图片采集。');
        const result=await this.roomServices.images.captureClaude(peer,p.actor,p.input);
        this.modReadPeer(p.actor,receipt,endpoint.epoch);
        return result;
      }
      case'native-user.status':case'native-user.claim':case'native-user.answer':case'native-user.release':{
        const p=z.object({actor:actorSchema,request_id:text.optional(),lease:z.string().uuid().optional(),
          source:z.enum(['mod','mcp']).default('mcp'),credential:z.unknown().optional(),
          reason:z.literal('unrenderable').optional(),
          action:z.enum(['accept','decline','cancel']).optional(),content:z.record(z.string(),z.unknown()).optional(),
          annotations:z.record(z.string(),z.unknown()).optional()}).strict().parse(raw);
        const peer=this.actor(p.actor),native=this.roomServices?.nativeUser;
        if(!native)throw new BridgeError('native_request_unavailable','当前协调器未启用原生用户请求。');

        if(p.source==='mod'&&!this.composerVerified(p.actor,p.credential))throw new BridgeError('composer_unverified','原生用户请求只能由当前窗口的用户表单处理。');
        if(method==='native-user.status'){
          const requests=native.status(peer.id),origin=p.source==='mod'?this.localQuestionOrigin(peer):undefined;
          const claimed=new Set(requests.filter(request=>request.claimed).map(request=>request.request_id));
          const forwarded_forms=origin?this.questions.forwardedForms(origin).filter(form=>!form.form_id||!claimed.has(form.form_id)).map(form=>form.request_id):[];
          return{requests,...(forwarded_forms.length?{forwarded_forms}:{})};
        }
        const id=text.parse(p.request_id);
        if(method==='native-user.claim')return native.claim(p.actor,id);
        const lease=z.string().uuid().parse(p.lease);
        if(method==='native-user.release')return native.release(p.actor,id,lease,p.reason);
        return native.answer(p.actor,{request_id:id,lease,action:z.enum(['accept','decline','cancel']).parse(p.action),content:p.content,
          annotations:p.source==='mod'?p.annotations:undefined});
      }
      case'room.read':{
        const p=roomReadSchema.parse(raw);
        return this.requireRooms().read(p.actor,p);
      }
      case'room.topic.follow':{
        const p=z.object({actor:actorSchema,topic_id:text}).strict().parse(raw);
        return this.requireRooms().follow(p.actor,p.topic_id);
      }
      case'room.create':case'room.join':case'room.leave':case'room.pause':case'room.resume':case'room.archive':{
        const proof=z.object({actor:actorSchema.optional(),terminal_origin:terminalOriginSchema.optional(),composer_credential:z.unknown().optional()});
        const current=proof.extend({room_id:text,revision:z.number().int().positive()});
        const rooms=this.requireRooms();
        if(method==='room.create'){
          const p=proof.extend({peer_ids:z.array(text).min(2)}).strict().parse(raw);
          return rooms.roster({action:'create',peerIds:p.peer_ids},p.actor,p);
        }
        if(method==='room.join'||method==='room.leave'){
          const p=current.extend({peer_id:text}).strict().parse(raw);
          return rooms.roster({action:method==='room.join'?'join':'leave',roomId:p.room_id,peerId:p.peer_id,revision:p.revision},p.actor,p);
        }
        const p=current.strict().parse(raw);
        const action=method==='room.pause'?'pause':method==='room.resume'?'resume':'archive';
        return rooms.roster({action,roomId:p.room_id,revision:p.revision},p.actor,p);
      }
      case'hosting.status':{const p=memberControlTargetSchema.extend({home:text.optional(),cwd:text.optional()}).strict().parse(raw??{}),peer=await this.hostingTarget(p);return{hosting:this.hostingStatus(peer)};}
      case'hosting.adopt':case'hosting.release':{
        const p=memberControlTargetSchema.extend({home:text.optional(),cwd:text.optional(),terminal_origin:terminalOriginSchema.optional()}).strict().parse(raw??{});if(!p.terminal_origin)throw new BridgeError('user_terminal_required',HOSTING_TERMINAL_MESSAGE);await requireExternalTerminal(p.terminal_origin);
        const peer=await this.hostingTarget(p,method==='hosting.adopt');this.requireEnabled(peer);
        const result=method==='hosting.adopt'?await this.transfers.adopt(peer,p):await this.transfers.release(peer);queueMicrotask(()=>void this.pump());return result;
      }
      case'member.switch':{
        const p=z.object({actor:actorSchema,...memberControlFields,host:host.optional(),enabled:z.boolean(),user_requested:z.literal(true),origin:z.literal('composer').optional(),composer_credential:z.unknown().optional()}).strict().parse(raw),peer=this.actor(p.actor);
        if(p.actor.via||peer.sessionId!==p.actor.sessionId||!['root','fork'].includes(peer.kind))throw new BridgeError('subagent_denied','开关只接受用户明确要求的原生根窗口操作。');
        const target=roomControlMember(this.store,peer,p,{host:p.host});
        if(p.enabled&&p.origin!=='composer')throw new BridgeError('member_enable_human_required','开启必须由用户亲自输入：Claude /nxbridge on [claude|codex|agy|self]，Codex nxbridge on [claude|codex|agy|self]；或在独立终端运行 nxbridge on <claude|codex|agy> --member <成员 ID>。');
        if(p.enabled&&p.actor.host==='claude')this.requireComposer(p.actor,p.composer_credential,peer);
        return{...this.switchMember(target,p.enabled,target.id===peer.id),self:target.id===peer.id};
      }
      case'member.switch.terminal':{
        const p=memberControlTargetSchema.extend({host:host.optional(),enabled:z.boolean(),terminal_origin:terminalOriginSchema.optional()}).strict().parse(raw);
        await requireExternalTerminal(p.terminal_origin);
        return this.switchMember(terminalControlMember(this.store,p,p.host,undefined,member=>`nxbridge ${p.enabled?'on':'off'} ${member.host} --member ${member.id}`),p.enabled,false);
      }
      case'launch.status':return launchStatus(this.home,this.config);
      case'launch.capture':{
        const capture=z.object({host,sessionId:text,nativePid:z.number().int().positive(),nativeGeneration:text,sourcePid:z.number().int().positive(),sourceGeneration:text,env:z.record(z.string(),z.string()),force:z.boolean().optional()}).parse(raw);
        const matches=this.store.peers().filter(p=>p.host===capture.host&&p.sessionId===capture.sessionId&&this.store.endpoints(p.id).some(e=>{const native=e.native??e;return native.pid===capture.nativePid&&native.procStart===capture.nativeGeneration;})),peer=matches.length===1?matches[0]:undefined;if(!peer||!this.enabled(peer.id)||!['root','fork'].includes(peer.kind))return{captured:false};

        const owned=peer.owner==='nxbridge'||ownedProcesses(this.home).records.some(record=>ownedRecordMatchesGeneration(record,{pid:capture.nativePid,startedAt:capture.nativeGeneration}))||nativeOwnershipRecords(this.home).some(record=>record.native?.pid===capture.nativePid&&record.native.startedAt===capture.nativeGeneration);
        const endpoint=this.store.endpoint(peer.id);if(endpoint?.daemon){const observation=await captureDaemonLaunch(this.home,peer,endpoint);this.memberLifecycle.launchInputsChanged(peer.id);if(observation)queueMicrotask(()=>void this.pump());return{captured:!!observation,kind:'daemon'};}
        const result=await this.captureLaunch(this.home,capture,peer,endpoint?.pid,{owned});

        const current=this.store.endpoint(peer.id);
        if(this.enabled(peer.id)&&endpoint&&current?.epoch===endpoint.epoch&&current.bindingEpoch===endpoint.bindingEpoch&&this.store.peer(peer.id).sessionId===peer.sessionId)this.store.saveEndpoint({...current,configHome:result.configHome,...(result.profile?{launchProfileId:result.profile.id}:{})});
        if(!result.cached){this.memberLifecycle.launchInputsChanged(peer.id);this.store.event('launch.capture',{peerId:peer.id,owned:result.owned,profile:result.profile?profileMetadata(result.profile):null});queueMicrotask(()=>void this.pump());}
        return{captured:!!result.profile,owned:result.owned};
      }
      case'ping':{const routes=[...this.startupRoutes.status(),...this.turnEnds.startupStatus()];if(this.stopped)throw new BridgeError('stopping','协调器正在关闭，请等待新实例就绪。');return{...(routes.length?{routeRecovery:routes}:{}),version:VERSION,pid:process.pid,...(this.roomCoordinator?{capabilities:this.roomCoordinator.capabilities}:{}),...(this.store.faults.status().some(row=>row.degraded)?{degraded:this.store.faults.status().filter(row=>row.degraded)}:{}),...(this.origin?{origin:this.origin}:{}),...(this.runtime?{runtime:this.runtime}:{})};}
      case'config.model':{const p=z.object({actor:actorSchema,input:modelConfigurationSchema}).strict().parse(raw),session=this.configurationSession(p.actor);return this.configuration.model(session,p.input);}
      case'config.human.refused':{
        const p=z.object({actor:actorSchema,origin:z.string().max(64),surfaces:z.array(z.string().max(64)).max(8),command:z.enum(['config','pair','switch']).optional()}).strict().parse(raw),peer=this.actor(p.actor);
        this.store.event('config.human.refused',{peerId:peer.id,sessionId:peer.sessionId,origin:p.origin,surfaces:p.surfaces,command:p.command??'config'});return{recorded:true};
      }
      case'config.human':{
        const p=z.object({actor:actorSchema,origin:z.literal('composer'),args:z.array(z.string()),composer_credential:z.unknown().optional()}).strict().parse(raw);
        if(p.actor.host!=='claude')throw new BridgeError('config_human_origin_required','此入口仅接受 Claude 原生输入框命令。');
        this.requireComposer(p.actor,p.composer_credential);
        const session=this.configurationSession(p.actor);return this.configuration.human(session,p.args);
      }
      case'register':{
        const input=registerSchema.extend(profileSchema.shape).extend({ownedLaunch:z.object({peerId:z.string().uuid(),launchId:z.string().uuid()}).optional(),endpoint:registerSchema.shape.endpoint.extend({nativeHealth:nativeHealthSchema.optional(),modVersion:z.string().min(1).max(100).optional(),modRevision:z.string().regex(/^[a-f0-9]{16}$/).optional(),nativePermission:z.object({permission:z.enum(['prompting','bypass','unknown']),mode:z.string().max(64).optional(),modeObservedAt:z.number().finite().nonnegative().optional(),observedAt:z.number().finite().nonnegative()}).optional(),nativeDecision:nativeDecisionSchema.optional(),nativeAutoMode:nativeAutoModeSchema.optional(),nativeBackground:nativeBackgroundSchema.optional(),nativeInbound:nativeInboundSchema.extend({permission:z.enum(['prompting','bypass','unknown']).optional()}).optional(),nativeProfile:nativeProfileSchema.optional()}),expectedBinding:actorSchema.shape.binding,expectedContextRecovery:modContextRecoverySchema.optional(),boundaryStartedAt:z.number().finite().optional(),mcpInteraction:z.literal(true).optional()}).parse(raw);
        try{
          const peer=await this.register(input);if(input.mcpInteraction&&peer.host==='claude'&&this.enabled(peer.id)){this.pairAnomalies.integration(peer,{mcp:true});const pair=this.store.pairFor(peer.id);if(pair)this.pairAnomalies.observe(pair,peer,this.runtimeHealth.peerHealth(peer),this.communicationTips.syncReminder(peer,this.config.syncTipMinutes),'mcp_register');}return peer;
        }catch(error){
          if(error instanceof BridgeError&&error.code==='stale_context'&&input.host==='claude'&&input.contextStart&&typeof (raw as {mod_operation?:unknown}).mod_operation==='string')
            throw this.claudeContextFault(input,error,(raw as {contextRecoveryCredential?:unknown}).contextRecoveryCredential);
          throw error;
        }
      }
      case'mod.read.open':{
        const p=z.object({actor:actorSchema,credential:z.unknown()}).strict().parse(raw);
        const receipt=bindModReadReceipt(this.home,p.credential,p.actor.sessionId,p.actor.binding),{peer,endpoint}=this.modReadPeer(p.actor,receipt);
        const opened=this.modReads.open(receipt,{...p.actor,memberId:peer.id},endpoint.epoch);
        queueMicrotask(()=>void this.pump());return opened;
      }
      case'window.pending':{
        const p=z.object({window:z.object({host:z.literal('codex'),configHome:text,pid:z.number().int().positive(),procStart:text}),cwd:text,sessionId:z.string().uuid().optional(),bridge:processSchema,mcpForm:z.boolean().optional()}).strict().parse(raw);
        const disabled=disabledMember(this.home,{...p.window,sessionId:p.sessionId});if(disabled)return memberOffResultFor({host:disabled.host,id:disabled.peerId});
        if((await probeProcesses([p.window]))[0]!=='alive')throw new BridgeError('process_identity_unknown','启动窗口的进程代次尚未核验，未加入候选。');
        return registerPendingCodex(this.store,p);
      }
      case'mcp.register':{
        const {context_key,...registration}=mcpRegisterSchema.parse(raw),input:RegisterInput={...registration,...(context_key?{hookContextKey:context_key}:{})};

        if(input.host==='codex'){
          if(!context_key&&input.endpoint.mode==='embedded')input.memberRulesProducer=true;
          const child=this.store.peers().find(peer=>peer.host==='codex'&&peer.sessionId===input.sessionId&&peer.kind==='subagent');
          if(child){input.kind='subagent';input.parentId=child.parentId??undefined;}
        }
        const registered=<T extends Peer>(peer:T):T=>{
          if(context_key&&input.contextStart&&input.boundaryStartedAt!==undefined&&peer.sessionId===input.sessionId&&
            ['root','fork'].includes(peer.kind)&&this.enabled(peer.id))this.roomServices?.instructions.codexBoundary(peer,input.boundaryStartedAt);
          return peer;
        };
        const disabled=this.disabledRegistration(input);if(disabled)return disabled;
        const owned=await managedCodexRegistration(this.store,this.home,input,(runtime,id)=>this.adapters.codex.inspectThread(runtime,id));if(owned)return registered(owned);
        const managedCodexChecked=input.host==='codex';
        if(input.endpoint.daemon){
          const endpoint=input.endpoint;
          if(input.host!=='codex'||!endpoint.configHome||!endpoint.pid||!endpoint.procStart)throw new BridgeError('unverified_identity','daemon 登记缺少原生进程与配置目录。');
          const prior=this.store.bindings.get(windowKey({host:'codex',configHome:endpoint.configHome,pid:endpoint.pid,procStart:endpoint.procStart,threadId:input.sessionId}));
          const verified=await this.daemons.registration(endpoint.configHome,{pid:endpoint.pid,procStart:endpoint.procStart},input.sessionId,input.contextStart);
          return registered(await this.register({...verified,permission:input.permission,replyContract:input.replyContract,hookContextKey:context_key,
            memberRulesProducer:input.memberRulesProducer,...(prior?.active?{boundaryStartedAt:input.boundaryStartedAt}:{}),contextStart:input.contextStart,contextReason:input.contextReason,
            endpoint:{...verified.endpoint,roomCapability:endpoint.roomCapability,mcpForm:endpoint.mcpForm,
              neutralRulesCapability:endpoint.neutralRulesCapability,neutralRulesRevision:endpoint.neutralRulesRevision,
              neutralRulesGap:endpoint.neutralRulesGap,
              ...(endpoint.codexPermission?{codexPermission:endpoint.codexPermission}:{}),daemon:{...verified.endpoint.daemon!,...(endpoint.daemon!.sandbox?{sandbox:endpoint.daemon!.sandbox}:{}),...(endpoint.daemon!.approval?{approval:endpoint.daemon!.approval}:{}),...(endpoint.daemon!.autoReview===undefined?{}:{autoReview:endpoint.daemon!.autoReview})},...(endpoint.bridge?{bridge:endpoint.bridge}:{})}},
            {daemonForkParent:verified.endpoint.daemon?.forkedFromId}));
        }
        const sameSession=this.store.peers().filter(p=>p.host===input.host&&p.sessionId===input.sessionId);
        await this.restoreOwnedCodexIngress(input,sameSession);

        if(input.host==='codex'&&input.endpoint.mode==='embedded'&&input.endpoint.processKind===undefined&&sameSession.some(p=>!this.store.bindings.current(p.id)&&this.store.endpoints(p.id).some(e=>{const native=e.native??e;return e.active&&e.mode==='app-server'&&native.pid===input.endpoint.pid&&native.procStart===input.endpoint.procStart&&native.pid&&native.procStart;})))input.endpoint.processKind='app-server';
        const window=registrationWindow(input),bound=window?this.store.bindings.get(windowKey(window)):undefined;
        const matches=sameSession.filter(p=>input.endpoint.processKind!=='app-server'||!this.store.bindings.current(p.id)&&this.store.endpoints(p.id).some(e=>{const native=e.native??e;return native.pid===input.endpoint.pid&&native.procStart===input.endpoint.procStart;}));
        let existing=bound?.active?this.store.peer(bound.peerId):matches.length===1?matches[0]:undefined;
        if(!existing&&input.endpoint.processKind==='app-server'){

          const routes=sameSession.filter(p=>!this.store.bindings.current(p.id));
          if(routes.length===1&&this.store.endpoints(routes[0]!.id).some(e=>e.active&&e.mode==='app-server'&&!(e.native??e).pid))existing=routes[0];
          else if(routes.length)throw new BridgeError('ambiguous_context','无法将原生调用唯一关联到现有 App Server 路由，请重新加载插件并核对运行时。');
        }
        if(existing&&!window&&this.store.endpoints(existing.id).some(e=>e.mode==='app-server'&&e.active)){
          const endpoint=this.store.endpoint(existing.id)!;

          if(input.host==='codex'&&input.endpoint.mode==='embedded'&&input.endpoint.pid&&input.endpoint.procStart)this.configurationWindows.set(existing.id,{epoch:endpoint.epoch,pid:input.endpoint.pid,procStart:input.endpoint.procStart});
          if(input.host==='codex'&&input.endpoint.mode==='embedded'&&input.endpoint.pid&&input.endpoint.procStart){
            const native=endpoint.native??endpoint,sameNative=native.pid===input.endpoint.pid&&native.procStart===input.endpoint.procStart;
            const rules=registeredNeutralRules(input.endpoint,sameNative?endpoint:undefined,input.memberRulesProducer===true);
            this.store.saveEndpoint(observeCodexPermission({...endpoint,...rules,roomCapability:input.endpoint.roomCapability??(sameNative?endpoint.roomCapability:undefined),mcpForm:input.endpoint.mcpForm??(sameNative?endpoint.mcpForm:undefined),
              native:{pid:input.endpoint.pid,procStart:input.endpoint.procStart},...(input.endpoint.bridge?{bridge:input.endpoint.bridge}:{})},existing.sessionId,input.endpoint.codexPermission??{},'mcp'));
          }
          if(input.replyContract===1)this.store.adoptReplyContract(existing.id,'mcp');
          if(input.endpoint.codexPermission&&input.endpoint.pid&&input.endpoint.procStart){const permission=daemonPermission(this.store.endpoint(existing.id)!.codexPermission??{});if(permission!=='unknown')this.store.updatePeer(existing.id,{permission});}
          else if(input.permission&&input.permission!=='unknown')this.store.updatePeer(existing.id,{permission:input.permission});return registered(this.store.peer(existing.id));
        }
        return registered(await this.register(input,{managedCodexChecked}));
      }
      case'context.end':{const p=z.object({actor:actorSchema,reason:z.enum(['reset','switch','fork','unknown']).optional()}).parse(raw);const ended=this.store.endContext(p.actor,p.reason);if(ended&&p.actor.binding)this.modReads.revoke(p.actor.binding);return{ended};}
      case'context.lookup':{
        const p=z.object({host,configHome:text,pid:z.number().int().positive(),procStart:text,session_id:text,threadId:text.optional(),boundary_started_at:z.number().finite()}).parse(raw),binding=this.store.bindings.get(windowKey(p));
        if(!binding?.active||binding.transitioning||binding.sessionId!==p.session_id||!this.store.bindings.acceptsBoundary(binding,p.session_id,p.boundary_started_at))return{};
        return{binding:{key:binding.key,epoch:binding.epoch}};
      }
      case'peer.state':return this.peerState(z.object({actor:actorSchema,state:z.enum(['ready','busy','needsHuman','offline','paused'])}).extend(profileSchema.shape).parse(raw));
      case'peer.prompt':{
        const p=z.object({actor:actorSchema,composer_credential:z.unknown().optional()}).extend(claudeHumanPromptSchema.partial().shape).parse(raw),peer=this.actor(p.actor);
        if(p.actor.sessionId!==peer.sessionId)throw new BridgeError('subagent_denied','子代理不能恢复根会话。');
        const current=this.store.updatePeer(peer.id,{state:'busy',activityAt:Date.now()});
        if(p.human_origin&&p.human_turn_id&&p.human_input_at!==undefined&&peer.host==='claude'&&this.composerVerified(p.actor,p.composer_credential)){
          this.rememberQuestionHumanTurn(current,p.human_turn_id,p.human_input_at);
          this.turnEnds.human(peer,p.human_turn_id,p.human_input_at);
        }
        queueMicrotask(()=>void this.pump());return{resumed:true};
      }
      case'peer.turn.stop':{
        const p=claudeTurnStopSchema.extend({actor:actorSchema}).parse(raw),peer=this.actor(p.actor);
        if(peer.host!=='claude'||p.actor.sessionId!==peer.sessionId||p.actor.via)throw new BridgeError('subagent_denied','停止判断只接受当前 Claude 根轮次。');
        const health=this.store.endpoint(peer.id)?.nativeHealth;
        if(p.stop_hook_active){
          const confirmed=(!health||health.turnId===p.turn_id)&&this.turnEnds.confirmStop(peer,p.turn_id);
          return{confirmed,...(!confirmed?{stale:true}:{})};
        }
        if(!health||health.turnId!==p.turn_id||['ready','failed'].includes(health.state)||p.deadline_at===undefined)return{};
        const result=this.turnEnds.checkStop(peer,p);
        if(result.block){
          this.store.updatePeer(peer.id,{state:'busy'});
          const endpoint=this.store.endpoint(peer.id);if(endpoint)this.store.saveEndpoint({...endpoint,nativeBackground:{observedAt:Date.now()}});
        }
        return result;
      }
      case'peer.turn.completed':{
        const p=claudeTurnCompletedSchema.extend({actor:actorSchema}).parse(raw),peer=this.actor(p.actor);
        if(peer.host!=='claude'||p.actor.sessionId!==peer.sessionId||p.actor.via)throw new BridgeError('subagent_denied','完成事实只接受当前 Claude 根轮次。');
        const endpoint=this.store.endpoint(peer.id);
        const health=endpoint?.nativeHealth;
        if(health?.turnId!==p.turn_id||health.state!=='ready'||health.completion!=='completed'||p.background.tasks!==0||p.background.crons!==0)
          return{recorded:false,...(health&&health.lastEventAt>=p.completed_at&&(health.turnId!==p.turn_id||health.state==='failed'||['failed','interrupted'].includes(health.completion??''))?{stale:true}:{})};
        this.turnEnds.complete(peer,{turnId:p.turn_id,completedAt:p.completed_at,stats:p.stats,interventions:p.interventions});
        this.roomServices?.replyDuties.ended(peer);
        queueMicrotask(()=>void this.pump());return{recorded:true};
      }
      case'ref.expand':{const p=z.object({actor:actorSchema,text}).parse(raw);return{text:this.references.expand(this.actor(p.actor),p.text)};}
      case'tip.agent':{const p=z.object({actor:actorSchema,text}).parse(raw),peer=this.actor(p.actor);return{tip:this.runtimeHealth.communicationTip(peer,p.text,'agent',p.actor)};}
      case'tip.sync':{
        const p=z.object({actor:actorSchema,usage:z.object({tokens:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),observedAt:z.number().finite().nonnegative()}).optional(),compaction:z.object({id:z.string().min(1).max(256),at:z.number().finite().nonnegative()}).optional()}).parse(raw),peer=this.actor(p.actor);
        if(p.actor.sessionId!==peer.sessionId||p.actor.via)return{};
        if(p.compaction)this.communicationTips.cooperation.compacted(peer,p.compaction.id,p.compaction.at);
        if(p.usage)this.communicationTips.cooperation.usage(peer,{tokens:p.usage.tokens,at:p.usage.observedAt});
        return{tip:!providerBlocked(this.runtimeHealth.peerHealth(peer))?this.communicationTips.syncTip(peer,this.config.syncTipMinutes):undefined};
      }
      case'mod.reload.attempt':{
        const completed_at=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
        const blocker=z.enum(RELOAD_BLOCKERS);
        const update=z.union([z.object({kind:z.literal('waiting')}),z.object({kind:z.literal('reserve'),completed_at}),
          z.object({kind:z.literal('blocked'),completed_at,blocker}),
          z.object({kind:z.enum(RELOAD_RESULTS),completed_at,text:z.string().max(160).optional(),trigger:z.enum(RELOAD_TRIGGERS).optional(),blocker:blocker.optional()})]);
        const p=z.object({actor:actorSchema,attempt_id:z.string().uuid(),target_revision:z.string().regex(/^[a-f0-9]{16}$/),update:update.optional()}).parse(raw),peer=this.actor(p.actor);
        if(peer.host!=='claude'||peer.sessionId!==p.actor.sessionId||p.actor.via)throw new BridgeError('subagent_denied','自动重新加载只接受 Claude 根会话。');
        const evidence=p.actor.binding&&p.target_revision===MOD_REVISION&&this.enabled(peer.id)?this.pairAnomalies.modStale(peer)?.evidence:undefined;
        return recordReloadAttempt(this.store,peer.id,p.attempt_id,p.target_revision,evidence,Date.now(),p.update);
      }
      case'mod.context-recovery.check':return this.modContextRecovery(raw);
      case'ref.capture':{const p=z.object({actor:actorSchema,agent_id:text,text}).parse(raw),peer=this.actor(p.actor);if(peer.sessionId!==p.actor.sessionId)throw new BridgeError('subagent_denied','最终答案必须由根会话登记。');this.references.capture(peer,p.agent_id,p.text);return{recorded:true};}
      case'question.peer':case'question.create':{
        const p=z.object({actor:actorSchema,questions:z.unknown(),turn_id:z.string().optional(),tool_use_id:z.string().optional(),
          task_message_id:z.string().optional(),task_message_ids:z.array(text).max(128).optional(),to:text.optional()}).parse(raw),peer=this.partnerActor(p.actor);
        const explicit=method==='question.peer';
        if(explicit){
          this.requireEnabled(peer);
          if(p.actor.via||p.actor.sessionId!==peer.sessionId)throw new BridgeError('subagent_denied','成员提问只接受当前根窗口。');
          await this.catchUpCodexQuestionContext(peer,p.actor);
        }
        const membership=this.store.cooperationFor(peer.id);
        const provenance=explicit||peer.host==='agy'?this.questionProvenance(peer,p.actor,p.task_message_id,p.task_message_ids,explicit):undefined;
        const task=provenance?.giver;
        if(!membership){
          if(peer.host!=='agy')this.requireLegacyAdmission([peer]);
          throw new BridgeError(explicit?'room_respondent_required':'not_paired','当前成员不属于房间或配对。');
        }
        let value:Record<string,unknown>;
        if(membership?.kind==='room'){
          const rooms=this.requireRooms(),{room,member}=rooms.context(p.actor);
          let taskId=explicit?task?.id:p.task_message_id;
          if(!explicit&&peer.host==='claude'){
            if(!taskId)throw new BridgeError('unknown_turn_source','缺少可核验的任务来源。');
            taskId=this.questionOrigin(peer,taskId).message_id;
          }else if(!explicit&&taskId){
            const resolved=resolveRoomMessageId(this.store,room.id,taskId,candidate=>!!this.store.rooms.recoveryMessage(room.id,member.id,candidate.id));
            if(resolved.status==='ambiguous')throw ambiguousMessageError('ambiguous_reply',taskId,resolved.candidates);
            if(resolved.status==='missing')throw new BridgeError('unknown_turn_source','该消息不是当前房间里的任务来源。');
            taskId=resolved.message.id;
          }
          const to=p.to??task?.senderId??(taskId?this.store.rooms.message(taskId)?.senderId:undefined);
          const members=this.store.rooms.members(room.id);
          let respondent;
          if(to){
            respondent=rooms.resolveMember(members,to);
            if(respondent.peerId===peer.id)throw new BridgeError('room_respondent_required','请指定另一位成员回答。');
            this.requireEnabled(this.store.peer(respondent.peerId));
          }else{
            const available=members.filter(candidate=>candidate.peerId!==peer.id&&this.enabled(candidate.peerId));
            if(available.length!==1)throw new BridgeError('room_respondent_required','无法核验当前任务的交办成员。请用 to 指定负责这个工程问题的成员。');
            respondent=available[0]!;
          }
          value=this.questions.create({room,respondentId:respondent.peerId},peer,p.actor,{...p,task_message_id:taskId,task_user:provenance?.user});
        }else{
          const {sender,pair}=this.pairedSender(p.actor,true);
          if(p.to&&resolveRoomMember(this.store,this.store.rooms.members(pair.id),p.to).peerId!==partnerOf(pair,sender.id))
            throw new BridgeError('room_respondent_required','请指定当前配对中的另一位成员回答。');
          let taskId=explicit?task?.id:p.task_message_id;
          if(!explicit&&sender.host==='claude'){
            if(!taskId)throw new BridgeError('unknown_turn_source','缺少可核验的 Codex 任务来源。');
            taskId=this.questionOrigin(sender,taskId).message_id;
          }else if(!explicit&&taskId){
            const resolved=resolvePairMessageId(this.store,[pair.id],sender.id,taskId);
            if(resolved.status==='ambiguous')throw ambiguousMessageError('ambiguous_reply',taskId,resolved.candidates);
            if(resolved.status==='missing')throw new BridgeError('unknown_turn_source','该消息不是当前配对里的任务来源。');
            taskId=resolved.message.id;
          }
          value=this.questions.create(pair,sender,p.actor,{...p,task_message_id:taskId,task_user:provenance?.user});
        }
        queueMicrotask(()=>void this.pump());return value;
      }
      case'question.user':{
        const base=z.object({actor:actorSchema,request_id:text.optional(),questions:z.unknown().optional(),task_message_id:text.optional(),
          turn_id:text.optional(),tool_use_id:text.optional()});
        if((raw as {version?:unknown}|null)?.version!==undefined){
          const p=base.extend({version:z.literal(1),form_supported:z.boolean().optional(),local_only:z.literal(true).optional(),
            task_message_ids:z.array(text).max(128).optional()}).strict().parse(raw),peer=this.partnerActor(p.actor);
          if(p.request_id||p.questions===undefined)throw new BridgeError('invalid_question','请提交新的用户问题。');
          const membership=this.store.cooperationFor(peer.id);
          if(!membership)throw new BridgeError('not_paired','当前成员不属于房间或配对。');
          this.requireEnabled(peer);
          this.requireRooms();
          const actor={...p.actor,turnId:p.actor.turnId??p.turn_id};
          if(actor.via||actor.sessionId!==peer.sessionId)throw new BridgeError('subagent_denied','用户提问只接受当前根窗口。');
          await this.catchUpCodexQuestionContext(peer,actor);
          const provenance=this.questionProvenance(peer,actor,p.task_message_id,p.task_message_ids);
          const destination=this.questionDestination(peer,actor,membership.id,provenance.user,p.form_supported===true,p.local_only===true);
          const route=membership.kind==='room'?{room:this.store.rooms.room(membership.id)!,
            respondentId:destination.mode==='forward'?destination.origin.peerId:peer.id}:this.store.pairFor(peer.id)!;
          const value=this.questions.requestUser(route,peer,actor,{...p,questions:p.questions,turn_id:actor.turnId,task_message_id:provenance.giver?.id},destination);
          queueMicrotask(()=>void this.pump());return value;
        }

        const p=base.strict().parse(raw),peer=this.partnerActor(p.actor),actor={...p.actor,turnId:p.actor.turnId??p.turn_id};
        if(p.request_id){
          const previous=this.questions.view(peer,p.request_id);
          if(p.questions===undefined||!['pending','awaiting_user'].includes(String(previous.status))||previous.user_routed===true)return previous;
        }else{
          const origin=this.localQuestionOrigin(peer);
          if(origin&&peer.host==='claude'&&this.questionHumanTurn(peer,actor,origin))return{native_allowed:true};
        }
        const membership=this.store.cooperationFor(peer.id);
        if(!membership)throw new BridgeError('not_paired','当前成员不属于房间或配对。');
        this.requireEnabled(peer);
        if(actor.via||actor.sessionId!==peer.sessionId)throw new BridgeError('subagent_denied','用户提问只接受当前根窗口。');
        const route=membership.kind==='room'?{room:this.store.rooms.room(membership.id)!,respondentId:peer.id}:this.store.pairFor(peer.id)!;
        return this.questions.requestUser(route,peer,actor,{...p,questions:p.questions,turn_id:actor.turnId},{mode:'held',reason:'question_upgrade_required'});
      }
      case'question.user.submit':{
        const p=z.object({actor:actorSchema,request_id:text,lease:z.string().uuid(),action:z.enum(['accept','decline','cancel']),
          content:z.record(z.string(),z.unknown()).optional(),annotations:z.record(z.string(),z.unknown()).optional(),
          reason:z.enum(['form_shape_unsupported','window_form_unavailable']).optional()}).strict().parse(raw),peer=this.partnerActor(p.actor);
        const {actor,...input}=p;
        return this.questions.submitInline(peer,actor,input,origin=>this.questionHumanTurn(peer,actor,origin));
      }
      case'question.origin':{
        const p=z.object({actor:actorSchema,message_id:text.optional(),message_ids:z.array(text).min(1).max(128).optional()}).parse(raw),peer=this.actor(p.actor);
        return p.message_ids?{messages:p.message_ids.map(id=>this.questionOrigin(peer,id))}:this.questionOrigin(peer,text.parse(p.message_id));
      }
      case'question.get':case'question.wait':case'question.cancel':{const p=z.object({actor:actorSchema,request_id:text,form_lease:text.optional(),handoff:z.literal(1).optional(),stop_on_user_routing:z.literal(true).optional()}).parse(raw),peer=method==='question.cancel'?this.partnerActor(p.actor):this.actor(p.actor);return method==='question.wait'?this.questions.wait(peer,p.request_id,p.handoff===1,p.stop_on_user_routing):method==='question.cancel'?this.questions.cancel(peer,p.request_id,p.form_lease):this.questions.view(peer,p.request_id);}
      case'question.cancel_turn':{const p=z.object({actor:actorSchema,turn_id:text.optional(),form_lease:text.optional()}).parse(raw);this.questions.cancelTurn(this.partnerActor(p.actor),p.turn_id,p.form_lease);return{cancelled:true};}
      case'question.answer':case'question.answer_user':{
        const p=z.object({actor:actorSchema,input:z.unknown(),form_lease:text.optional(),tool_form:z.literal(true).optional()}).parse(raw);
        const peer=this.partnerActor(p.actor),endpoint=p.tool_form&&peer.host==='claude'?currentMemberEndpoint(this.store,peer):undefined;
        const health=endpoint?.nativeHealth,localForm=!!endpoint&&!!health&&!!p.actor.turnId&&health.turnId===p.actor.turnId&&
          !p.actor.via&&peer.sessionId===p.actor.sessionId&&p.actor.binding?.epoch===endpoint.bindingEpoch&&peer.owner==='user'&&
          !['ready','failed'].includes(health.state)&&this.modReads.composer(peer.id,endpoint.epoch);
        const origin=localForm?this.localQuestionOrigin(peer):undefined;
        const value=this.questions.answer(peer,p.actor,p.input,method==='question.answer_user',p.form_lease,localForm,
          !!origin&&this.questionHumanTurn(peer,p.actor,origin));
        queueMicrotask(()=>void this.pump());return value;
      }
      case'send':return this.runtimeHealth.trackHealth(this.sendWithHealth(roomSendSchema.extend({auto_reply_to:z.string().optional(),auto_reply_text:z.string().optional()}).parse(raw)));
      case'pair.selection.get':case'pair.selection.refresh':{const p=z.object({actor:actorSchema,selection_id:text}).parse(raw),peer=this.actor(p.actor);await this.syncPendingWindows();if(method==='pair.selection.refresh'){await this.refreshDeletedHistory(peer);refreshRestoreObservations(this.store);await this.store.selections.verifyCandidateHistories(this.actor(p.actor));}return method==='pair.selection.refresh'?this.store.selections.refresh(p.actor,p.selection_id,this.config):this.store.selections.view(p.actor,p.selection_id,this.config);}
      case'pair.selection.commit':return this.selectionResolver.commitSelection(raw);
      case'partner.profile':return this.partnerProfile(raw);
      case'pair.selection.resolve':return this.selectionResolver.resolveSelection(raw);
      case'pair.code':{
        const {actor}=z.object({actor:actorSchema}).parse(raw),peer=this.actor(actor);
        if(!['root','fork'].includes(peer.kind)||actor.via)throw new BridgeError('subagent_denied','只有当前原生主窗口可以打开搭档选择。');
        await this.syncPendingWindows();
        await this.refreshDeletedHistory(peer);refreshRestoreObservations(this.store);
        await this.store.selections.verifyCandidateHistories(this.actor(actor));
        const current=this.actor(actor);
        this.requireLegacyAdmission([current],undefined,undefined,{kind:'inspect'});
        const choice=actor.binding&&this.windowRecovery.recoveryChoice(current);
        if(choice)return this.store.selections.create(current,actor,this.config,undefined,undefined,undefined,undefined,undefined,choice);
        return this.windowRecovery.blocksAutomaticRelationship(current)?this.store.selections.inspectForAttach(current,actor,this.config):this.store.selections.create(current,actor,this.config);
      }
      case'pair.code.commit':{const p=z.object({actor:actorSchema,code:z.string().regex(/^\d{4}$/),origin:z.literal('composer'),composer_credential:z.unknown().optional()}).parse(raw);if(p.actor.host!=='claude')throw new BridgeError('pairing_human_origin_required','此入口只接受 Claude 原生输入框。');this.requireComposer(p.actor,p.composer_credential);return this.pairCode(p.actor,p.code);}
      case'pair.inventory':{await this.syncPendingWindows();const previous_partners=await this.store.selections.previousPartners();return{pairs:this.store.pairs().map(pair=>({...pair,claude:this.store.peer(pair.claude),codex:this.store.peer(pair.codex)})),members:this.store.selections.inventory(),previous_partners};}
      case'pair.restore':{const p=z.object({pair_id:text}).strict().parse(raw);return this.restoreLostPair(p.pair_id);}
      case'health.monitor':return this.runtimeHealth.trackHealth(this.monitorSession(raw).catch(error=>{throw preSubmitError(error,'health.monitor','prepare');}));
      case'status':{
        const p=z.object({actor:actorSchema.optional(),model_view:z.boolean().optional(),heartbeat:z.literal(true).optional()}).parse(raw??{});
        const actor=p.actor;
        const rulePeer=()=>p.model_view&&actor?.host==='codex'&&!actor.via?this.store.resolve(actor):undefined;
        const before=rulePeer();
        if(before)await this.store.faults.run('codex_rule_pull:'+before.id,()=>this.reconcileCodexRulePull(before));
        const status=this.status(actor,{heartbeat:p.heartbeat&&actor?.host==='claude'&&!p.model_view}) as Record<string,unknown>;
        if(!actor&&!this.startupActive&&!this.startupRoutes.status().length){
          const [retirements,launches,processes]=await Promise.all([retirementViews(this.home,this.memberLifecycle.retirements()),verifiedLaunchStatus(this.home,this.config),processOwnershipSummary(this.home)]);
          (status.capabilities as Record<string,unknown>).retirements=retirements;return{...status,launches,processes};
        }
        if(!p.model_view||!actor)return status;
        const peer=rulePeer(),view=modelStatus(status);
        return peer&&this.enabled(peer.id)&&this.roomServices?this.roomServices.instructions.codexStatus(peer,view):view;
      }
      case'receive':{
        const {result_format,...actor}=actorSchema.extend({result_format:z.enum(['mcp','claude-mod']).optional()}).parse(raw),result=this.receive(actor) as Record<string,unknown>;
        const receiver=this.actor(actor);
        if(this.store.cooperationFor(receiver.id)?.kind==='room')return result_format&&this.roomServices?this.roomServices.result(actor,result,result_format):result;
        if(result.status==='paused'||result.status==='automatic'||result.status==='held'&&result.partner_profile)return result;
        const notices=await this.runtimeHealth.prepareNotices(actor);
        if(!this.store.pendingCount(receiver.id)){this.codexWake.clear(receiver.id);this.pairAnomalies.integration(receiver,{pickup:null});}
        const value={...result,...(notices.length?{notices:notices.map(receivedNotice)}:{})};
        return result_format&&this.roomServices?this.roomServices.result(actor,value,result_format):value;
      }
      case'checkpoint':{const p=z.object({actor:actorSchema,input:z.unknown()}).strict().parse(raw);return this.recovery.checkpoint(p.actor,p.input);}
      case'messages.pending-hint':{
        const {hint_deadline,...actor}=actorSchema.extend({hint_deadline:z.number().finite().optional()}).parse(raw),peer=this.store.resolve(actor);
        if(!peer||!['root','fork'].includes(peer.kind)||actor.via||!this.enabled(peer.id))return{};
        if(hostingGate(this.store,peer)||this.takeoverPermissions.holdsDelivery(peer.id)||['paused','needsHuman'].includes(peer.state)||hint_deadline!==undefined&&Date.now()>=hint_deadline)return{};
        if(this.store.cooperationFor(peer.id)?.kind==='room'){
          const unread=roomPendingProjection(this.store,peer);
          if(unread)return{unread_pending:unread};
          return this.staleDeliveryPending(peer)?{pending_inbound:DELIVERY_NOTICE_PICKUP}:{};
        }
        const hint=this.store.pendingCount(peer.id)?WAKE_NOTICE:this.staleDeliveryPending(peer)?DELIVERY_NOTICE_PICKUP:undefined;
        return hint?{pending_inbound:hint}:{};
      }
      case'recovery.facts':{const p=z.object({actor:actorSchema,include_messages:z.boolean().optional(),message_ids:z.array(z.string().min(1).max(128)).optional()}).strict().parse(raw);return this.recovery.facts(p.actor,{includeMessages:p.include_messages,messageIds:p.message_ids});}
      case'messages.read':{
        const p=readMessagesSchema.extend({actor:actorSchema,image_refs:z.array(text).max(8).optional(),result_format:z.enum(['mcp','claude-mod']).optional()}).parse(raw),peer=this.store.resolve(p.actor);
        if(!peer)throw new BridgeError('unregistered','当前会话尚未登记。');
        if(peer.kind==='unknown')throw new BridgeError('unverified_identity','尚未核验独立主会话身份，不能读取历史消息。');
        if(!['root','fork'].includes(peer.kind)||p.actor.via)throw new BridgeError('subagent_denied','历史消息入口只接受当前根窗口。');
        const result=this.store.cooperationFor(peer.id)?.kind==='room'?this.requireRooms().read(p.actor,{message_ids:p.message_ids}):readMessages(this.store,peer,{message_ids:p.message_ids});
        return p.result_format&&this.roomServices?this.roomServices.result(p.actor,result,p.result_format,p.image_refs):result;
      }
      case'events':{const p=z.object({after:z.number().int().nonnegative().default(0)}).parse(raw??{});return redactDiagnosticView(this.store.events(p.after));}
      case'message':{const p=z.object({message_id:text}).parse(raw);return this.store.message(p.message_id);}
      case'pair':{const p=z.object({claude:text,codex:text,replace:z.boolean().default(false)}).parse(raw),scope=this.store.pairFor(p.claude)?.id??this.store.pairFor(p.codex)?.id??'admin';return this.changePair(async()=>{
        const repairForRequest=()=>{
          const repair=this.windowRecovery.continuationRepair(p.claude);
          return p.replace&&repair?.current_member===p.claude&&repair.original_partner===p.codex?repair:undefined;
        };
        const repair=repairForRequest();
        if(!repair)for(const id of [p.claude,p.codex])this.windowRecovery.assertCurrentRelationship(this.store.peer(id));
        const selected=[p.claude,p.codex].map(id=>this.store.peer(id));
        const source=selected.map(peer=>({peer,binding:this.store.bindings.current(peer.id),membership:this.store.cooperationFor(peer.id),endpoint:this.store.endpoint(peer.id)}));
        const alreadyPaired=this.store.pairFor(p.claude)?.codex===p.codex;
        const replacing=new Map(source.flatMap(({peer,membership})=>p.replace&&membership?.kind==='pair'?[[peer.id,membership] as const]:[]));
        if(!alreadyPaired&&!p.replace&&source.some(({membership})=>membership))
          throw new BridgeError('pair_exists','所选窗口已有搭档；替换必须由人显式指定 --replace。');
        const restoring=selected.filter(peer=>!alreadyPaired&&peer.owner==='nxbridge'&&!!peer.sessionId&&
          (!this.store.cooperationFor(peer.id)||replacing.has(peer.id))&&(peer.state==='offline'||!this.store.endpoint(peer.id)));
        const operation:RelationshipOperation=repair?{kind:'repair',repair}:await this.windowRecovery.explicitPair(selected);
        const validateSelection=(members:Peer[])=>{
          for(const peer of members){
            this.requireEnabled(peer);
            if(operation.kind!=='explicit-pair'||peer.owner!=='nxbridge')continue;
            if(!peer.sessionId||this.memberLifecycle.isPreparing(peer.id)||this.memberLifecycle.isRestarting(peer.id)||this.deletedSessions.pendingCreation(peer.id))
              throw new BridgeError('formation_launch_pending','所选成员仍在等待原生启动确认，配对没有改变。');
            if(this.takeovers.get(peer.id)||hostingGate(this.store,peer)||this.store.bindings.current(peer.id)?.transitioning||this.store.setting('managedSessionConflict:'+peer.id))
              throw new BridgeError('foreground_active','所选后台的会话归属仍在核验，配对没有改变。');
          }
          if(operation.kind==='explicit-pair'&&!sameDirectory(members[0]!.cwd,members[1]!.cwd))
            throw new BridgeError('cwd_mismatch','所选成员属于不同项目，配对没有改变。');
        };
        validateSelection(selected);
        await verifyOwnedPartnerHistories(this.store,restoring,undefined,replacing);
        for(const peer of restoring)await this.memberLifecycle.assertNoLiveSessionHolder(peer);
        const result=this.store.transaction(()=>{
          if(selected.some(peer=>this.memberLifecycle.isRetiring(peer.id)))
            throw new BridgeError('peer_releasing','所选旧成员仍在回收，配对没有改变。');
          const currentRepair=repairForRequest();
          if(repair&&!currentRepair)throw new BridgeError('context_changed','恢复核验期间原成员、配对或原生端点已经改变。');
          const current=selected.map(peer=>this.store.peer(peer.id));
          validateSelection(current);
          if(source.some(({peer,binding,membership,endpoint},index)=>{
            const member=current[index]!,active=this.store.bindings.current(member.id);
            const activeEndpoint=this.store.endpoint(member.id);
            return member.sessionId!==peer.sessionId||member.owner!==peer.owner||active?.key!==binding?.key||active?.epoch!==binding?.epoch||
              active?.transitioning!==binding?.transitioning||!this.store.membershipMatches(member.id,membership)||
              operation.kind==='explicit-pair'&&(activeEndpoint?.epoch!==endpoint?.epoch||activeEndpoint?.pid!==endpoint?.pid||activeEndpoint?.procStart!==endpoint?.procStart);
          }))throw new BridgeError('context_changed','恢复核验期间原成员、配对或原生端点已经改变。');
          if(!currentRepair)for(const peer of current)this.windowRecovery.assertCurrentRelationship(peer);
          for(const peer of restoring)if(!restorableOwnedPartner(this.store,this.store.peer(peer.id),undefined,true,undefined,replacing.get(peer.id)))throw new BridgeError('pair_restore_unavailable','无法核验原后台会话，配对没有改变；请检查原配置目录与会话历史。');
          if(this.store.pairFor(p.claude)?.codex!==p.codex)this.requireLegacyAdmission(current,undefined,undefined,currentRepair?{kind:'repair',repair:currentRepair}:operation);
          const old=[this.store.pairFor(p.claude),this.store.pairFor(p.codex)].filter((v):v is Pair=>!!v),pair=this.store.pair(p.claude,p.codex,p.replace);
          this.store.setSetting(explicitPairChoiceKey(pair.id),true);
          const changes=old.filter((value,index)=>value.id!==pair.id&&old.findIndex(other=>other.id===value.id)===index).map(value=>settleChangedPair(this.store,value));
          authorizeDaemonWake(this.store,pair,'terminal');
          for(const previous of old)if(previous.id!==pair.id)for(const id of pairMemberIds(previous))this.questions.cancelPeer(id);
          const retained=pairMemberIds(pair);
          const release=this.memberLifecycle.queueRetirements([...new Set(old.flatMap(pairMemberIds))].filter(id=>!retained.includes(id)));
          return{pair,release,cancelled_message_ids:changes.flatMap(value=>value.cancelled_message_ids),uncertain_message_ids:changes.flatMap(value=>value.uncertain_message_ids)};
        });
        this.background('retirements',()=>this.memberLifecycle.releaseOwned(result.release));
        if(restoring.length)await this.resumeRestoredPair(result.pair);
        let delivery:unknown={...result.pair,...(restoring.length?{restored_members:restoring.map(peer=>({member_id:peer.id,host:peer.host,name:peer.name,session_id:peer.sessionId}))}:{}),cancelled_message_ids:result.cancelled_message_ids,uncertain_message_ids:result.uncertain_message_ids,...(result.release.length?{releasePending:result.release}:{})};
        for(const id of pairMemberIds(result.pair)){const peer=this.store.peer(id);if(peer.owner==='nxbridge')delivery=await this.selectionDelivery(delivery,peer);}return delivery;
      },scope,[p.claude,p.codex]);}
      case'pause':{const pair=this.targetPair(raw);this.store.setPaused(true,pair.id);this.questions.sweep();return{paused:true,pair_id:pair.id};}
      case'reload':{this.configurationReload.apply(()=>this.applyConfiguration());return{reloaded:true};}
      case'runtime.repair':{
        const {peer_id,apply}=z.object({peer_id:z.string().uuid(),apply:z.boolean().default(false)}).strict().parse(raw),peer=this.store.peer(peer_id);
        const membership=this.store.cooperationFor(peer.id);
        if(peer.host!=='codex'||peer.owner!=='nxbridge'||!membership)throw new BridgeError('runtime_repair_target','请选择仍在协作中的托管 Codex 成员。');
        const validate=()=>{
          if(this.producersPaused)throw new BridgeError('handoff_retry','协调器正在交接，请重连后重试。');
          const current=this.store.peer(peer.id);
          this.requireEnabled(current);
          if(current.owner!==peer.owner||current.sessionId!==peer.sessionId||!this.store.membershipMatches(peer.id,membership))
            throw new BridgeError('session_changed','成员归属或原会话已改变，请重新查看状态。');
        };
        validate();
        const {records,states,exits}=await reconcileManagedRuntimeConflicts(this.home,{peerId:peer.id},{dryRun:!apply,validate});
        const bound=boundCodexRuntime(peer,this.store.endpoints(peer.id),records);
        return{peer_id:peer.id,session_id:peer.sessionId,preview:!apply,confirmed_exits:exits,retained_runtime_id:bound?.keeper.id??null,runtimes:records.map(({value})=>({id:value.id,state:value.state,
          pid:value.pid??null,proc_start:value.procStart??null,native_state:states.get(value.id)??'unchecked',exit_recorded:value.nativeExited===true,
          retained:value.id===bound?.keeper.id,...(!value.nativeExited&&value.id!==bound?.keeper.id&&(!supportsDuplicateCodexStop(value)||bound&&!supportsDuplicateCodexKeeper(bound.keeper))
            ?{retirement_hold:'runtime_duplicate_endpoint_unverified'}:{})}))};
      }
      case'runtime.retire':{
        const {peer_id}=z.object({peer_id:z.string().uuid()}).strict().parse(raw),peer=this.store.peer(peer_id);
        const inUse=this.store.cooperationFor(peer.id);

        if(peer.owner!=='nxbridge'||inUse)throw Object.assign(new BridgeError('runtime_in_use','只允许回收已离开房间、由 nxbridge 启动的成员；协作中的成员或用户窗口保持运行。'),
          peer.owner==='nxbridge'&&inUse?.kind==='room'?{room_params:{room_id:inUse.id,member_id:peer.id}}:{});
        if(!['codex','claude'].includes(peer.host))throw new BridgeError('runtime_room_managed','该宿主的回收由房间生命周期管理。');
        this.requireEnabled(peer);this.memberLifecycle.resetRetirement(peer.id);
        const notes=await this.memberLifecycle.releaseOwned([peer.id]);
        if(this.memberLifecycle.submittedLaunchPending(peer.id))return{released:false,notes:notes.length?notes:[implicitPartnerPending().message]};
        const pending=this.memberLifecycle.retirements()[peer.id];
        if(peer.host==='claude'&&pending&&(pending.claudeNative||pending.code==='claude_native_retirement_waiting'))
          return{released:false,notes:notes.length?notes:['Claude 原生退役仍待核验。']};
        if(!notes.length)return{released:true,notes};
        const protectedMembers=()=>this.store.peers().filter(value=>value.owner==='user'||!!this.store.cooperationFor(value.id));
        const protectedPeers=protectedMembers();
        const retired=await retireUnconfirmedContainers(this.home,{peerId:peer.id,protectedPeers:protectedPeers.map(value=>value.id),protectedEndpoints:protectedPeers.flatMap(value=>this.store.endpoints(value.id)),guard:(ids,endpoints)=>{if(protectedMembers().some(value=>ids.includes(value.id)||this.store.endpoints(value.id).some(endpoint=>endpoint.active&&endpoints.includes(endpoint.address))))throw new BridgeError('runtime_in_use','成员已经重新配对或交给用户窗口，未撤销容器归属。');}});
        if(retired.peerIds.includes(peer.id)){
          this.memberLifecycle.cancelRetirements([peer.id]);this.store.deactivate(peer.id);this.store.updatePeer(peer.id,{state:'offline'});this.store.event('release.unconfirmed_retired',{peerId:peer.id});return{released:true,unconfirmedContainersRetired:true,notes:retired.notes};
        }
        return{released:false,notes:[...notes,...retired.notes]};
      }
      case'resume':{const pair=this.targetPair(raw);this.store.setPaused(false,pair.id);for(const id of pairMemberIds(pair)){const p=this.store.peer(id);if(p.state==='paused'||(!p.sessionId&&p.host==='claude'&&p.owner==='nxbridge'))this.store.updatePeer(id,{state:p.sessionId?'ready':'starting'});}void this.pump();return{paused:false,pair_id:pair.id};}
      case'unpair':{if(this.dismissLostPair(raw))return{unpaired:true,dismissed:true};const selected=this.targetPair(raw);return this.changePair(async()=>{const result=this.store.transaction(()=>{const changes=settleChangedPair(this.store,selected),pair=this.store.unpair(selected.id);if(pair)for(const id of pairMemberIds(pair))this.questions.cancelPeer(id);return{...changes,release:this.memberLifecycle.queueRetirements(pair?pairMemberIds(pair):[])};});this.background('retirements',()=>this.memberLifecycle.releaseOwned(result.release));return{unpaired:true,cancelled_message_ids:result.cancelled_message_ids,uncertain_message_ids:result.uncertain_message_ids,...(result.release.length?{releasePending:result.release}:{})};},selected.id,pairMemberIds(selected));}
      case'retry':{const p=z.object({message_id:text}).parse(raw),m=this.store.message(p.message_id);if(m.state!=='unknown')throw new BridgeError('not_uncertain','仅允许人工重试 unknown 消息。');this.store.transition(m.id,'accepted','用户显式要求重试，目标可能已经收到原消息');return{queued:true};}
      case'doctor.current':return this.diagnosticContext(raw);
      case'hosting.resolve':{
        const p=z.object({session_id:text,home:text,loaded_only:z.boolean().optional()}).strict().parse(raw),runtime=p.loaded_only?await this.adapters.codex.loadedRuntime(p.session_id,p.home):undefined;
        if(p.loaded_only&&!runtime)return{};
        if(runtime?.peerId&&(!this.store.cooperationFor(runtime.peerId)||this.memberLifecycle.isRetiring(runtime.peerId)||this.memberLifecycle.retirements()[runtime.peerId]))return{unavailable:'此会话刚离开房间或仍在后台收尾，尚不能打开。请稍等几秒再运行 codex resume '+p.session_id+'，或用 nxbridge status 查看状态。'};
        const matches=this.store.peers().filter(peer=>peer.host==='codex'&&peer.sessionId===p.session_id&&this.store.cooperationFor(peer.id)&&this.store.endpoints(peer.id).some(ep=>ep.configHome&&sameDirectory(ep.configHome,p.home)&&(!runtime||ep.address===runtime.endpoint)));
        if(matches.length>1)throw new BridgeError('ambiguous_context','同一会话有多个活动成员，请用 nxbridge open/release --member 指定。');const peer=matches[0];return{...(runtime?{endpoint:runtime.endpoint}:{}),...(peer?{member_id:peer.id,owner:peer.owner,cwd:peer.cwd,hosting:this.hostingStatus(peer)}:{})};
      }
      case'codex.endpoint':{const p=z.object({cwd:text.optional(),session_id:text.optional(),home:text.optional()}).parse(raw??{});return{endpoint:await this.adapters.codex.ensureEndpoint(p.cwd,undefined,undefined,p.session_id,p.home)};}
      case'codex.foreground.started':{
        const p=z.object({endpoint:text,session_id:text.optional(),foreground:processSchema}).strict().parse(raw);
        const runtimeId=runtimeFor(this.home,{endpoint:p.endpoint})?.value.id;
        this.codexForeground.register({endpoint:p.endpoint,sessionId:p.session_id,runtimeId,foreground:p.foreground});
        if(p.session_id)this.store.setSetting(codexForegroundEndKey(p.endpoint,p.session_id),null);
        return{registered:true};
      }
      case'codex.foreground.prepare':{const p=z.object({endpoint:text,session_id:text,cwd:text,home:text}).strict().parse(raw);this.store.setSetting(codexForegroundEndKey(p.endpoint,p.session_id),null);await this.adapters.codex.resumeForeground(p.endpoint,p.home);return{ready:true};}
      case'codex.foreground.end':{
        const p=z.object({endpoint:text,session_id:text.optional(),foreground:processSchema}).strict().parse(raw);

        await this.codexForeground.end({endpoint:p.endpoint,sessionId:p.session_id,foreground:p.foreground});await Promise.all(this.codexSubscriptionChecks.values());
        return{closed:true};
      }
      case'codex.connect':{const p=z.object({endpoint:text,bearerToken:z.string().optional()}).parse(raw);await this.adapters.codex.connect(p.endpoint,p.bearerToken);return{connected:true};}
      case'codex.restart':{
        const p=restartSchema.extend({request_id:text.optional(),broker_pid:z.number().int().positive().optional(),broker_generation:text.optional()}).strict().parse(raw??{});
        const requestId=p.request_id;
        if(requestId&&(this.restartRequests.has(requestId)||this.store.restartRequest(requestId)))throw new BridgeError('restart_request_exists','原请求已登记，请按请求 ID 查询结果。');
        return withCodexRestartTiming({kind:'command',requestId,brokerGeneration:this.runtime?.generation},timing=>this.store.event('codex.restart.timing',timing),async()=>{
          if(requestId)timeCodexRestart('request_admission',()=>{
            this.store.event('codex.restart.requested',{requestId,brokerPid:process.pid,brokerGeneration:this.runtime?.generation,peerId:p.peer_id,sessionId:p.session_id,expectedRuntime:p.expected_runtime,hooksRefresh:p.hooks_refresh===true});
            this.codexHooks.requested(requestId);
            this.restartRequests.add(requestId);
          });
          try{
            let response:unknown;
            try{
              if((p.broker_pid!==undefined||p.broker_generation!==undefined)&&(p.broker_pid!==process.pid||p.broker_generation!==this.runtime?.generation))throw Object.assign(new BridgeError('broker_changed','协调器在核验后发生变化，未停止 Codex；请在外部终端重试。'),{restartPhase:'before_stop'});
              response=await this.restartCodexInner(p);
            }catch(error){
              const restartBlocker=(error as {restartBlocker?:{pid:number;procStart:string;image?:string}}|null)?.restartBlocker;
              const mcpCleanup=(error as {mcpCleanup?:McpCleanupReceipt[]}|null)?.mcpCleanup;
              const nativeWorkBlocker=(error as {nativeWorkBlocker?:unknown}|null)?.nativeWorkBlocker;
              if(requestId)try{timeCodexRestart('request_result',()=>this.store.event('codex.restart.result',{requestId,error:{code:error instanceof BridgeError?error.code:'internal',message:describeError(error),...(error instanceof DeliveryError?{uncertain:error.uncertain}:{}),...((error as {restartPhase?:string})?.restartPhase==='before_stop'?{restartPhase:'before_stop'}:{}),...((error as {restartMaintenanceResumeSubmitted?:boolean}|null)?.restartMaintenanceResumeSubmitted===true?{restartMaintenanceResumeSubmitted:true}:{}),...(restartBlocker?{restartBlocker}:{}),...(nativeWorkBlocker?{nativeWorkBlocker}:{}),...(mcpCleanup?{mcp_cleanup:mcpCleanup}:{})}}));}
              catch{                        }
              throw error;
            }

            if(requestId)try{timeCodexRestart('request_result',()=>this.store.event('codex.restart.result',{requestId,response}));}
            catch{throw new DeliveryError('restart_result_unknown','重启已返回，但完成回执未能保存。',true);}
            return response;
          }finally{if(requestId)this.restartRequests.delete(requestId);}
        });
      }
      case'codex.restart.target':{
        const p=restartSchema.strict().parse(raw??{}),{pair,membership,peer,caller}=this.restartTarget(p);
        if(peer.owner==='nxbridge'){
          if(this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请勿重复提交。');
          const endpoint=this.store.endpoint(peer.id);this.requireRestartEndpoint(endpoint,p.expected_runtime);

          await this.refreshCodexSubagents(peer,endpoint);
          await this.reconcileCodexRestartFamily(peer,endpoint);
          this.restartGuard(peer,endpoint,pair,false,p,{beforeWakeVerification:true,membership,caller});
        }
        const endpoint=this.store.endpoint(peer.id);
        return{owner:peer.owner,session_id:peer.sessionId,peer_id:peer.id,pair_id:membership?.id,
          ...(membership?.membershipId?{membership_id:membership.membershipId}:{}),
          runtime:endpoint?.pid&&endpoint.procStart?{pid:endpoint.pid,procStart:endpoint.procStart}:undefined,broker:{pid:process.pid,generation:this.runtime?.generation,windowsIndependent:this.runtime?.windowsIndependent},...(peer.owner==='user'?{text:manualCodexRestart(peer)}:{})};
      }
      case'codex.restart.result':{
        const p=z.object({request_id:text}).strict().parse(raw),outcome=this.store.restartRequest(p.request_id);
        if(outcome?.type==='codex.restart.result'&&outcome.error)
          throw Object.assign(new DeliveryError(outcome.error.code,outcome.error.message,outcome.error.uncertain),{operation:'codex.restart',...(outcome.error.restartPhase?{restartPhase:outcome.error.restartPhase}:{}),...(outcome.error.restartMaintenanceResumeSubmitted?{restartMaintenanceResumeSubmitted:true}:{}),...(outcome.error.restartBlocker?{restartBlocker:outcome.error.restartBlocker}:{}),...(outcome.error.nativeWorkBlocker?{nativeWorkBlocker:outcome.error.nativeWorkBlocker}:{})});
        if(outcome?.type==='codex.restart.result'&&Object.hasOwn(outcome,'response'))return outcome.response;
        if(this.restartRequests.has(p.request_id))return{request_id:p.request_id,state:'pending'};
        if(outcome)throw new DeliveryError('restart_result_unknown','请求已登记，但当前协调器没有其完成回执。',true);
        throw new BridgeError('restart_result_missing','没有此请求的完成记录；未自动重复重启，请先检查 status。');
      }
      case'codex.recover':{
        const p=memberControlTargetSchema.extend({turn_id:text.optional(),preview:z.boolean().default(false),request_id:text.optional(),terminal_origin:terminalOriginSchema.optional(),
          recycle:z.literal(true).optional(),incident_id:text.optional(),evidence_revision:text.optional(),reason:z.string().trim().min(1).max(800).optional()}).strict().parse(raw??{});
        if(!p.recycle){
          const result=await this.recoverTurn(p.turn_id,p.preview,p.request_id,p,p.terminal_origin);
          if(p.preview&&result&&typeof result==='object'&&'peer_id' in result&&typeof result.peer_id==='string'){
            const peer=this.store.getPeer(result.peer_id);
            if(peer)return {...result,...(this.memberLifecycle.recoveryStatus(peer)?{recovery:this.memberLifecycle.recoveryStatus(peer)}:{})};
          }
          return result;
        }
        if(p.turn_id)throw new BridgeError('invalid_arguments','专用后台回收与轮次恢复须分别指定。');
        const {peer}=this.restartTarget(p);
        let message:string|undefined;
        if(!p.preview){
          await requireExternalTerminal(p.terminal_origin);
          if(!p.incident_id||!p.evidence_revision||!p.reason)throw new BridgeError('invalid_arguments','回收需要当前事件、证据版本及原因。');
          if(this.managedRecovery.get(peer.id)?.id!==p.incident_id)throw new BridgeError('incident_changed','恢复事件已改变，请重新查看状态。');
          message=await this.memberLifecycle.acceptCodexRecycle(peer,{incidentId:p.incident_id,evidenceRevision:p.evidence_revision,reason:p.reason,by:'user'});
          queueMicrotask(()=>void this.pump());
        }
        return{peer_id:peer.id,incident:this.managedRecovery.get(peer.id),recovery:this.memberLifecycle.recoveryStatus(this.store.peer(peer.id)),...(message?{message}:{})};
      }
      case'partner.recover':{
        const p=recoverPartnerSchema.extend({actor:actorSchema}).parse(raw),caller=this.partnerActor(p.actor),room=this.store.cooperationFor(caller.id);
        if(p.actor.via)throw new BridgeError('subagent_denied','仅当前房间的主会话可申请成员恢复。');
        if(!room)throw new BridgeError('unpaired','当前窗口没有可恢复的活动成员。');
        if(room.paused){
          const resumeCmd=room.kind==='room'?`nxbridge room resume --room ${room.id}`:`nxbridge resume --member ${caller.id}`;

          throw Object.assign(new BridgeError('paused',`${room.kind==='room'?'房间':'配对'}已暂停：先在独立终端运行 ${resumeCmd}，再重试恢复这个成员。`),room.kind==='room'?{room_params:{room_id:room.id}}:{});
        }
        const peer=roomControlMember(this.store,caller,p,{otherOnly:true});this.requireEnabled(caller);this.requireEnabled(peer);
        if(peer.host==='agy'){
          if(p.action==='retry'||p.action==='recycle')throw new BridgeError('recovery_unsupported','Gemini 不支持手动重试或回收；它的连接一般由 nxbridge 自动恢复，需要你处理时状态里会写明怎么做（可用 preview 查看）。');
          return{member_id:peer.id,incident:null,recovery:this.roomServices?.agy.status(room.id)};
        }
        const incident=this.managedRecovery.get(peer.id);
        if(!incident)return{member_id:peer.id,incident:null,...(peer.owner==='user'?{user_step:'nxbridge status'}:{})};
        const membership=this.store.cooperationFor(peer.id);
        if(incident.pairId!==room.id||incident.sessionId!==peer.sessionId||
          incident.membershipId!==undefined&&incident.membershipId!==membership?.membershipId||
          p.incident_id&&p.incident_id!==incident.id)throw new BridgeError('incident_changed','房间或恢复事件已经改变，请重新查看状态。');
        let message:string|undefined;
        if(p.action==='retry'){
          if(claudeAutoHolds(this.store,peer))throw new BridgeError('claude_start_pending','权限恢复尚未结算，未用托管恢复覆盖原生副本启动记录。');
          if(!p.incident_id||!p.reason)throw new BridgeError('invalid_arguments','额外恢复需要原事件 ID 和记录原因。');
          if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','用户窗口只能由用户恢复。');
          if(!incident.attempts.some(row=>row.extra))await this.memberLifecycle.recover(peer,p.reason);
        }else if(p.action==='recycle'){
          if(!p.incident_id||!p.evidence_revision||!p.reason)throw new BridgeError('invalid_arguments','回收需要当前事件、证据版本及原因。');
          if(peer.host!=='codex'||peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','只有 nxbridge 专用的 Codex 后台支持回收。');
          message=await this.memberLifecycle.acceptCodexRecycle(peer,{incidentId:p.incident_id,evidenceRevision:p.evidence_revision,reason:p.reason,by:'partner',
            ...(room.kind==='room'?{requester:{memberId:caller.id,sessionId:caller.sessionId!,membershipId:room.membershipId}}:{})});
          queueMicrotask(()=>void this.pump());
        }
        const stored=this.managedRecovery.get(peer.id),current=stored&&this.memberLifecycle.publicRecoveryIncident(peer,stored);
        const facts=current&&room.kind==='room'?{id:current.id,peerId:current.peerId,state:current.state,sessionId:current.sessionId,
          openedAt:current.openedAt,updatedAt:current.updatedAt,nextAt:current.nextAt,attempts:current.attempts}:current;
        return{member_id:peer.id,incident:facts,recovery:this.memberLifecycle.recoveryStatus(this.store.peer(peer.id)),...(message?{message}:{})};
      }
      case'codex.recover.result':{

        const p=z.object({request_id:text}).strict().parse(raw),saved=this.store.setting<{request_id:string}>('codexRecovery:'+p.request_id);
        if(saved?.request_id!==p.request_id)throw new BridgeError('recovery_result_missing','找不到这次恢复请求的记录；没有重复中断，请用 nxbridge status 核对 Codex 状态。');
        return saved;
      }
      case'open.candidates':{
        const p=z.object({cwd:text,host:z.enum(['codex','claude']).optional(),include_all:z.boolean().optional()}).strict().parse(raw);
        const targetHost=p.host??'codex';
        const partnerTag=(member:Peer)=>`${hostLabel(member.host)}「${member.name}」`;
        const collect=(predicate:(peer:Peer,endpoint:Endpoint|undefined)=>boolean,requireEnabledPartner:boolean)=>{
          const pairRows=this.store.pairs().flatMap(pair=>{
            const peer=this.store.peer(targetHost==='codex'?pair.codex:pair.claude);
            const partner=this.store.peer(targetHost==='codex'?pair.claude:pair.codex);
            const endpoint=this.store.endpoint(peer.id);
            const partnerOn=this.enabled(partner.id);
            if(requireEnabledPartner&&!partnerOn)return[];
            const matchesDir=sameDirectory(partner.cwd,p.cwd)||sameDirectory(peer.cwd,p.cwd);
            return matchesDir&&predicate(peer,endpoint)?[{peer,partnerName:partnerOn?partnerTag(partner):'',endpoint}]:[];
          });
          const seen=new Set(pairRows.map(row=>row.peer.id));
          const roomRows=this.store.rooms.activeGroups().flatMap(room=>{
            const members=this.store.rooms.members(room.id).map(member=>this.store.peer(member.peerId));
            return members.flatMap(peer=>{
              if(peer.host!==targetHost||seen.has(peer.id))return[];
              const endpoint=this.store.endpoint(peer.id);
              const others=members.filter(other=>other.id!==peer.id&&this.enabled(other.id));
              if(requireEnabledPartner&&!others.length)return[];
              const matchesDir=sameDirectory(peer.cwd,p.cwd)||others.some(other=>sameDirectory(other.cwd,p.cwd));
              if(!matchesDir||!predicate(peer,endpoint))return[];
              seen.add(peer.id);
              return[{peer,partnerName:others.map(partnerTag).join('、'),endpoint}];
            });
          });
          return[...pairRows,...roomRows];
        };
        const needsHumanPredicate=(peer:Peer,endpoint:Endpoint|undefined)=>{
          if(!this.isOperableBackgroundOpen(peer)||peer.state!=='needsHuman'||!peer.sessionId)return false;
          if(peer.host==='codex')return Boolean(endpoint?.active&&endpoint.mode==='app-server'&&!endpoint.daemon&&endpoint.pid&&endpoint.procStart);
          return true;
        };
        const needsHumanRaw=collect(needsHumanPredicate,true);
        const needsHuman=targetHost==='codex'
          ?(await probeProcesses(needsHumanRaw.map(row=>({pid:row.endpoint!.pid!,procStart:row.endpoint!.procStart!})))).flatMap((state,index)=>state==='alive'?[needsHumanRaw[index]!]:[])
          :needsHumanRaw;
        const toRow=({peer,partnerName}:{peer:Peer;partnerName:string})=>({member_id:peer.id,name:peer.name,partner_name:partnerName,session_id:peer.sessionId,cwd:peer.cwd});
        if(needsHuman.length||!p.include_all)return{candidates:needsHuman.map(toRow),reason:'needs_human' as const};
        const allRows=collect(peer=>this.isOperableBackgroundOpen(peer),false);
        return{candidates:allRows.map(toRow),reason:'background' as const};
      }
      case'open':{
        const p=memberControlTargetSchema.extend({host:host.optional(),interrupt:z.boolean().default(false),request_id:text.optional(),expected_membership_id:text.optional(),terminal_origin:terminalOriginSchema.optional(),controller:processSchema.optional(),
          hook_restart_refused:runtimeRouteSchema.optional()}).parse(raw);
        if(p.host==='agy')throw new BridgeError('room_host_required','AGY 使用房间 ACP 连接，原生授权请求会送到发起请求的窗口。');
        const openCommand=(member:Peer)=>member.host==='agy'?`--member ${member.id}`:`nxbridge open ${member.host} --member ${member.id}${member.host==='claude'&&p.interrupt?' --interrupt':''}`;
        const openFormat={command:openCommand,ambiguousHeader:'有多个可切到前台的后台成员，请运行下面其中一条命令：'};
        const hasExplicitMember=Boolean(p.target_member_id||p.peer_id||p.session_id||p.actor);
        let peer:Peer;
        if(!hasExplicitMember){
          if(p.target)throw new BridgeError('invalid_target','终端成员选择互相冲突。');
          let roomId=p.pair_id;
          if(p.native){
            const room=this.store.cooperationFor(nativeControlCaller(this.store,p.native).id);
            if(!room||roomId&&roomId!==room.id)throw new BridgeError('pair_selector_mismatch','所选房间与当前窗口不一致。');
            roomId=room.id;
          }
          const scope=roomId?this.store.cooperationMembers(roomId).map(id=>this.store.peer(id)).filter(member=>this.store.cooperationFor(member.id)?.id===roomId):
            this.store.peers().filter(member=>this.store.cooperationFor(member.id));
          const hostMatches=scope.filter(member=>member.kind!=='subagent'&&(!p.host||member.host===p.host)&&member.host!=='agy');
          const operable=hostMatches.filter(member=>this.isOperableBackgroundOpen(member));
          if(operable.length===1){
            peer=operable[0]!;
          }else if(operable.length>1){
            peer=terminalControlMember(this.store,p,p.host,member=>this.isOperableBackgroundOpen(member),openFormat);
          }else{
            const bgOwned=hostMatches.filter(member=>member.owner==='nxbridge'&&!(member.host==='codex'&&this.store.endpoint(member.id)?.daemon));
            const inForeground=bgOwned.filter(member=>this.enabled(member.id)&&this.isForegroundOpen(member));
            const disabledBg=bgOwned.filter(member=>!this.enabled(member.id));
            const bgHost=p.host?`后台 ${hostLabel(p.host)}`:'后台成员';
            const bgHostSpaced=p.host?`后台 ${hostLabel(p.host)} `:'后台成员';
            const fgLabel=(member:Peer)=>`ID ${member.id}`;
            const onCommand=(member:Peer)=>`nxbridge on ${member.host} --member ${member.id}`;
            if(inForeground.length>0&&disabledBg.length>0){
              throw new BridgeError('foreground_active',
                `以下${bgHostSpaced}已在前台窗口，请返回对应窗口：\n${formatMemberCandidates(inForeground,fgLabel)}\n`
                +`以下${bgHostSpaced}的 nxbridge 已关闭，如需启用请运行：\n${formatMemberCandidates(disabledBg,onCommand)}`);
            }
            if(inForeground.length===1){
              const fg=inForeground[0]!;
              if(this.takeovers.get(fg.id)||fg.host==='claude'&&claudeChild(this.home,fg.id)?.phase==='user')peer=fg;
              else throw new BridgeError('foreground_active',`已有前台窗口连着这个${bgHost}，请返回该窗口：\n${formatMemberCandidates([fg],fgLabel)}`);
            }else if(inForeground.length>1){
              throw new BridgeError('foreground_active',`所有${bgHostSpaced}都已切到前台窗口，请返回对应窗口：\n${formatMemberCandidates(inForeground,fgLabel)}`);
            }else if(disabledBg.length===1){
              peer=disabledBg[0]!;
            }else if(disabledBg.length>1){
              throw new BridgeError('member_disabled',`所有${bgHostSpaced}的 nxbridge 都已关闭，请先运行下面其中一条命令启用：\n${formatMemberCandidates(disabledBg,onCommand)}`);
            }else{
              throw new BridgeError('unpaired',`找不到可切到前台的${bgHost}；请运行 nxbridge status 查看当前配对与房间成员。`);
            }
          }
        }else if(p.target_member_id||p.actor||p.native||p.pair_id&&!this.store.pairById(p.pair_id)||!p.peer_id&&!p.session_id){
          peer=p.actor?roomControlMember(this.store,this.partnerActor(p.actor),{...p,target_member_id:p.target_member_id??p.peer_id},{host:p.host,includeSelf:true,...openFormat}):
            terminalControlMember(this.store,p,p.host,undefined,openFormat);
        }else{
          const selected=p.peer_id?this.store.getPeer(p.peer_id):undefined;
          if(selected&&p.host&&selected.host!==p.host)peer=roomControlMember(this.store,selected,p,{host:p.host,...openFormat});
          else peer=terminalControlMember(this.store,p,p.host,undefined,openFormat);
        }
        if(peer.host==='agy')throw new BridgeError('room_host_required','AGY 使用房间 ACP 连接，原生授权请求会送到发起请求的窗口。');
        const pair=this.store.cooperationFor(peer.id);
        if(p.expected_membership_id&&pair?.membershipId!==p.expected_membership_id)
          throw new BridgeError('session_changed','预检后的房间成员资格已经改变。');
        if(!pair||p.pair_id&&p.pair_id!==pair.id||p.session_id&&peer.sessionId!==p.session_id)throw new BridgeError('unpaired','目标需要属于所选活动房间。');
        const openHost=peer.host;
        this.requireEnabled(peer);
        if(p.hook_restart_refused&&!codexRuntimeEndpoint(this.store.endpoint(peer.id),p.hook_restart_refused,'route'))throw new BridgeError('session_changed','原接管后台已经改变，未接入其他代次。');
        if(openHost==='codex')await this.memberLifecycle.requireOpenAllowed(peer);
        if(openHost!=='claude'&&this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请稍后打开。');
        const releaseRestart=openHost==='claude'?await this.memberLifecycle.beginClaudeOpen(peer,pair):undefined;
        try{
        const old=this.takeovers.get(peer.id);if(old&&!await this.memberLifecycle.returnTakeover(peer.id,old.id))throw new BridgeError('foreground_active','已有接管窗口，请返回该窗口。');
        const auto=claudeAutoStatus(this.store,peer);
        if(auto?.phase==='ready'&&!auto.mode_checked)this.store.setSetting(claudeAutoKey(peer.id),{...this.store.setting<ClaudeAutoFallback>(claudeAutoKey(peer.id))!,mode_checked:true});
        if(auto&&auto.phase!=='ready'&&auto.phase!=='resolved'){
          const value=this.store.setting<ClaudeAutoFallback>(claudeAutoKey(peer.id))!,proof=nativeOwnership(this.home,peer.id);
          if(value.session_id===peer.sessionId)this.store.setSetting(claudeAutoKey(peer.id),{...value,phase:'resolved',error:undefined});
          else if(value.source&&!proof){
            const native=value.source.native;
            if(!native||ownedProcesses(this.home).records.some(record=>record.peerId===peer.id&&record.role==='claude-native')||(await probeProcesses([{pid:native.pid,procStart:native.startedAt}]))[0]!=='dead'){
              const {zh,en}=CLAUDE_LAUNCH_DIAGNOSTICS.manualReplacementUnverified;
              throw Object.assign(new BridgeError('process_identity_unknown',zh),{model_message:en,user_text:zh});
            }
            saveNativeOwnership(value.source);this.store.setSetting(claudeAutoKey(peer.id),{...value,phase:'resolved',error:undefined});
          }else if(value.source&&proof?.id!==value.source.id){
            const discovered=await this.adapters.claude.manualCopyRegistration(peer);
            if(!discovered){
              const {zh,en}=CLAUDE_LAUNCH_DIAGNOSTICS.manualCopyPending;
              throw Object.assign(new BridgeError('claude_start_pending',zh),{model_message:en,user_text:zh});
            }
            this.memberLifecycle.completeClaudeAuto(peer,discovered,value);peer=this.store.peer(peer.id);
          }else this.store.setSetting(claudeAutoKey(peer.id),{...value,phase:'resolved',error:undefined});
        }
        peer=this.store.peer(peer.id);
        if(!this.store.membershipMatches(peer.id,pair))throw new BridgeError('session_changed','打开期间房间已改变，未接管。');
        const priorRoute=this.store.endpoint(peer.id);
        if(p.hook_restart_refused&&!codexRuntimeEndpoint(priorRoute,p.hook_restart_refused,'route'))throw new BridgeError('session_changed','原接管后台已经改变，未接入其他代次。');
        if(openHost==='codex'&&peer.owner==='nxbridge'&&peer.sessionId&&codexOpenRestartEligible(peer)&&priorRoute?.mode==='app-server'&&!priorRoute.daemon){
          const sessionId=peer.sessionId,original=codexRuntimeRoute(priorRoute);
          this.refreshHookTrust(peer);const checking=this.hookChecks.get(peer.id);
          if(checking){
            await checking;peer=this.store.peer(peer.id);
            if(peer.owner!=='nxbridge'||peer.sessionId!==sessionId||!this.store.membershipMatches(peer.id,pair)||!codexRuntimeEndpoint(this.store.endpoint(peer.id),original,'route'))
              throw new BridgeError('session_changed','打开期间原会话或后台已改变。');
          }
          const route=this.store.endpoint(peer.id)!;
          const evidence=this.pairAnomalies.evidence(peer);
          if(codexOpenRestartEligible(peer)&&evidence.hookTrustIssue==='hooks_restart_required'&&evidence.hookRuntime&&codexRuntimeEndpoint(route,evidence.hookRuntime,'route')&&!p.hook_restart_refused)
            return{hookRestart:{peer_id:peer.id,pair_id:pair.id,session_id:peer.sessionId,runtime:codexRuntimeRoute(route),
              ...(pair.kind==='room'?{membership_id:pair.membershipId}:{})},notice:hookOpenRestartNotice(true)};
        }
        const child=openHost==='claude'?claudeChild(this.home,peer.id):undefined;
        if(child?.phase==='user')throw new BridgeError('claude_foreground_active','Claude 已由前台窗口接管，请返回该窗口。');
        if(!p.hook_restart_refused&&child?.phase!=='handoff'&&(!this.store.endpoint(peer.id)||peer.state==='offline'||!peer.sessionId)){
          const authorization=p.terminal_origin&&await isExternalTerminal(p.terminal_origin)?this.managedRecovery.authorize(peer.id,p.request_id??randomUUID()):undefined;
          await this.memberLifecycle.prepare(peer,{authorization,...(releaseRestart?{openingClaude:true as const}:{})},pair.kind==='room'?pair:undefined);
        }
        peer=this.store.peer(peer.id);
        if(!this.store.membershipMatches(peer.id,pair))throw new BridgeError('session_changed','打开期间房间已改变，未接管。');
        if(p.hook_restart_refused&&!codexRuntimeEndpoint(this.store.endpoint(peer.id),p.hook_restart_refused,'route'))throw new BridgeError('session_changed','原接管后台已经改变，未接入其他代次。');
        const result=openHost==='claude'&&claudeChild(this.home,peer.id)?await this.openClaudeChild(peer,p.interrupt,pair) as any:{peer,endpoint:this.store.endpoint(peer.id),...(openHost==='claude'&&peer.sessionId?{handle:await this.adapters.claude.handle(peer.sessionId)}:{})};
        if(openHost==='codex')this.memberLifecycle.assertOpenAllowed(peer);
        let permission:TakeoverPermissionEvidence|undefined;
        if(peer.owner==='nxbridge'&&openHost==='codex'&&result.endpoint?.mode==='app-server'&&!result.endpoint.daemon){
          if(this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请稍后打开。');
          const release=this.memberLifecycle.beginRestart(peer.id);
          try{
            const endpoint:Endpoint=result.endpoint;
            await this.takeoverPermissions.prepareOpen(peer.id);
            try{permission=await this.adapters.codex.captureTakeoverPermission(peer,endpoint);}
            catch(error){this.store.event('takeover.permission.unverified',{peerId:peer.id,sessionId:peer.sessionId,error:describeError(error)});}
            const current=this.store.peer(peer.id),route=this.store.endpoint(peer.id);
            if(current.sessionId!==peer.sessionId||current.owner!==peer.owner||!this.store.membershipMatches(peer.id,pair)
              ||!codexRuntimeEndpoint(route,endpoint,'route'))
              throw new BridgeError('session_changed','打开期间原会话或后台已改变。');
          }finally{release();}
        }
        const current=this.store.peer(peer.id);
        if(!this.store.membershipMatches(peer.id,pair)||current.sessionId!==peer.sessionId||current.owner!==peer.owner)
          throw new BridgeError('session_changed','打开期间原会话已改变。');
        const lease=peer.owner==='nxbridge'?this.takeovers.begin(peer,result.endpoint,result.handoffId,p.controller,result.handle,permission):undefined;
        return{...result,...(lease?{leaseId:lease.id}:{})};
        }finally{releaseRestart?.();}
      }
      case'open.claim':{
        const p=z.object({peer_id:text,session_id:text,handoff_id:text.optional(),lease_id:text.optional(),foreground:processSchema.optional()}).parse(raw),peer=this.store.peer(p.peer_id);
        if(peer.sessionId!==p.session_id)throw new BridgeError('session_changed','接管会话已经改变。');
        if(p.lease_id&&p.foreground){if((await probeProcesses([p.foreground]))[0]!=='alive')throw new BridgeError('process_identity_unknown','接管窗口代次无法核验。');this.takeovers.claim(peer.id,p.lease_id,p.foreground);}
        else if(peer.owner==='nxbridge')throw new BridgeError('takeover_required','接管需要本次临时控制记录，未永久转交后台归属。');
        if(p.handoff_id)childHandoff(this.home,peer.id,'user',p.handoff_id);return this.store.peer(peer.id);
      }
      case'open.return':{
        const p=z.object({peer_id:text,session_id:text,handoff_id:text.optional(),lease_id:text,foreground_ended:z.boolean().optional(),
          foreground_outcome:z.enum(['ended','not_started']).optional()}).parse(raw);
        return{returned:await this.memberLifecycle.returnTakeover(p.peer_id,p.lease_id,p.foreground_outcome??(p.foreground_ended?'ended':undefined))};
      }
      case'hook.client':return this.clientHook(raw,'codex',false,context?.connected);
      case'hook.client.mcp':return this.clientHook(raw,'codex',true,context?.connected);
      case'hook.client.claude':return this.clientHook(raw,'claude',false,context?.connected);
      case'hook.client.ack':{
        const {receipt}=z.object({receipt:z.string().uuid()}).strict().parse(raw),pending=this.hookReceipts.get(receipt);
        if(pending){this.hookReceipts.delete(receipt);clearTimeout(pending.timer);await pending.ack();}return{};
      }
      case'hook':return this.hook(z.record(z.string(),z.unknown()).parse(raw),deferRoomPickup);
      case'observe':{
        const p=z.object({actor:actorSchema,message_id:text,message_ids:z.array(text).min(1).max(16).optional(),room_receipt:roomReceiptSchema.optional(),
          credential:z.unknown().optional(),turn_id:text.optional(),item_id:text.optional(),receipt_token:text.optional(),state:z.enum(['observed','runtimeQueued','contextObserved','held','refused']),admission:z.literal('approval_required').optional()}).parse(raw),peer=this.actor(p.actor);
        const cooperation=this.store.cooperationFor(peer.id);
        if(cooperation?.kind==='room'){
          const ids=p.message_ids??[p.message_id];
          if(peer.host!=='claude'||p.actor.via||ids.at(-1)!==p.message_id||!cooperation.membershipId)return{recorded:false};
          const receipt=bindModReadReceipt(this.home,p.credential,p.actor.sessionId,p.actor.binding),{endpoint}=this.modReadPeer(p.actor,receipt);
          const runtime=this.roomServices?.runtime;
          const deferred=runtime&&endpoint.nativeSession?.transcriptPath&&endpoint.configHome?runtime:undefined;
          const contextObserved=p.state==='contextObserved';
          if(contextObserved&&!z.string().uuid().safeParse(p.item_id).success)return{recorded:false};
          let token=p.room_receipt,outOfBand=false;
          if(!token){
            if(contextObserved){

              const directId=z.string().uuid().safeParse(p.receipt_token).success?p.receipt_token!:p.item_id!;
              token=resolveRoomReceiptByToken(this.store,directId,cooperation.membershipId);
              if(!token&&directId!==p.item_id)token=resolveRoomReceiptByToken(this.store,p.item_id!,cooperation.membershipId);
              if(!token&&deferred){
                void deferred.reconcile(peer);
                return{recorded:false,pending:true};
              }
              outOfBand=true;
            }else if(p.state==='observed'&&p.admission==='approval_required'){

              this.store.event('room.inbound.approval_required',{roomId:cooperation.id,peerId:peer.id,messageIds:ids});
              return{recorded:false};
            }
          }
          const firstMatches=!!token&&(ids[0]===token.anchor||!!ids[0]&&ids[0].length>=SHORT_MESSAGE_ID_MIN&&token.anchor.startsWith(ids[0]));
          if(!token||!firstMatches)return{recorded:false};

          if(contextObserved&&endpoint.modRevision!==MOD_REVISION&&
            !runtime?.claudePickupReceipt(peer,endpoint,cooperation.membershipId,token)){
            if(!deferred)return{recorded:false};
            void deferred.reconcile(peer);
            return{recorded:false,pending:true};
          }
          const state=p.state==='observed'?(p.admission==='approval_required'?'held':'runtimeQueued'):p.state;
          return{recorded:runtime?.observed(peer,{messageId:token.anchor,roomReceipt:token,turnId:p.turn_id,itemId:p.item_id},
            {sessionId:p.actor.sessionId,epoch:endpoint.epoch,wholeBatch:true,messageIds:ids,...(outOfBand?{strictBatch:true as const}:{}),...(state!=='contextObserved'?{stage:state}:{nativeAppend:true})})??false};
        }
        const m=this.store.message(p.message_id);
        if(m.to!==peer.id)throw new BridgeError('receipt_target','观察回执不属于当前会话。');
        if(p.state==='observed'){this.store.event('message.observed',{messageId:m.id,peerId:peer.id});this.claudeInbound.received(peer,m,p.admission);}
        else this.store.transition(m.id,p.state,'目标宿主插件报告');
        if(['contextObserved','runtimeQueued','refused'].includes(p.state))this.claudeInbound.resolved(m);
        if(p.state==='contextObserved')this.communicationTips.partnerReceived(peer,m);
        return{recorded:true};
      }
      default:throw new BridgeError('unknown_method',`不支持的操作：${method}`);
    }
  }
  private questionOrigin(peer:Peer,id:string):{message_id:string;body:string}{
    const cooperation=this.store.cooperationFor(peer.id);
    if(cooperation?.kind==='room'){
      const resolved=resolveRoomMessageId(this.store,cooperation.id,id,candidate=>{
        const copy=this.store.rooms.deliveryFor(candidate.id,peer.id);
        return !!copy?.addressed&&copy.eligibility==='ready';
      });
      if(resolved.status==='ambiguous')throw ambiguousMessageError('ambiguous_reply',id,resolved.candidates);
      if(resolved.status!=='ok')throw new BridgeError('unknown_turn_source','该消息不是交给当前会话的房间任务。');
      const message=resolved.message;
      return{message_id:message.id,body:this.references.roomMessage(message)};
    }
    const pair=this.store.pairFor(peer.id);
    if(!pair)throw new BridgeError('unknown_turn_source','消息不是当前配对中交给本会话的任务。');
    const partner=partnerOf(pair,peer.id);
    const resolved=resolvePairMessageId(this.store,[pair.id],peer.id,id,m=>m.to===peer.id&&m.from===partner);
    if(resolved.status==='ambiguous')throw ambiguousMessageError('ambiguous_reply',id,resolved.candidates);
    if(resolved.status!=='ok')throw new BridgeError('unknown_turn_source','消息不是当前配对中交给本会话的任务。');
    return{message_id:resolved.message.id,body:this.references.message(resolved.message)};
  }
  private questionUserOrigin(peer:Peer,id?:string):UserWindowOrigin|undefined{
    if(peer.host==='agy'){
      const user=this.roomServices?.agy.activeTaskProvenance(peer.id)?.user;
      return user?.kind==='unique'?user.origin:undefined;
    }
    if(id)return this.store.setting<UserWindowOrigin>('agyOrigin:'+id)??undefined;
  }
  private questionProvenance(peer:Peer,actor:Actor,hint?:string,claudeIds?:string[],peerQuestion=false):{giver?:{id?:string;senderId:string};user:TaskUserProvenance}{
    const membership=this.store.cooperationFor(peer.id),endpoint=currentMemberEndpoint(this.store,peer);
    if(!membership||actor.via||actor.sessionId!==peer.sessionId)return{user:{kind:'unverified'}};
    const agy=peer.host==='agy'?this.roomServices?.agy.activeTaskProvenance(peer.id):undefined;
    let ids:readonly string[]=agy?.messageIds??[];
    if(peer.host==='codex'&&endpoint&&actor.turnId)
      ids=this.turnEndEvidence.currentTaskMessages(peer,endpoint,actor.turnId);

    if(peer.host==='claude'&&claudeIds&&actor.turnId&&endpoint?.nativeHealth?.turnId===actor.turnId&&
      !['ready','failed'].includes(endpoint.nativeHealth.state)){
      ids=[...new Set(claudeIds.map(id=>this.questionOrigin(peer,id).message_id))];
    }
    const tasks=ids.flatMap(id=>{
      if(!membership.membershipId){
        const message=this.store.message(id);
        return message.pairId===membership.id&&message.to===peer.id?[{id,senderId:message.from,replyRequired:message.replyExpected}]:[];
      }
      const message=this.store.rooms.message(id),copy=message&&this.store.rooms.deliveryFor(id,peer.id);
      return message?.roomId===membership.id&&copy?.addressed&&copy.eligibility==='ready'&&
        this.store.rooms.membership(membership.id,message.senderId)?.id===message.senderMembershipId?
        [{id,senderId:message.senderId,replyRequired:copy.replyRequired&&!['progress','close'].includes(message.intent)}]:[];
    });
    const selected=hint?tasks.filter(({id})=>id===hint||hint.length>=SHORT_MESSAGE_ID_MIN&&id.startsWith(hint)):tasks;
    const requests=selected.filter(task=>task.replyRequired);
    const giver=requests.length===1?requests[0]:!hint&&requests.length>1&&requests.every(task=>task.senderId===requests[0]!.senderId)?
      {senderId:requests[0]!.senderId}:undefined;

    const originTasks=peerQuestion?tasks.filter(task=>task.replyRequired):tasks;
    if(agy){
      const user=agy.user;
      if(user.kind!=='unique')return{giver,user:{kind:user.kind}};
      const fromTask=!peerQuestion||originTasks.some(({id})=>{
        const origin=this.store.setting<UserWindowOrigin>('agyOrigin:'+id);
        return !!origin&&sameUserOrigin(origin,user.origin);
      });
      return{giver,user:fromTask?user:{kind:'none'}};
    }
    if(peer.host==='agy'||hint&&!selected.length||claudeIds&&(!claudeIds.length||tasks.length!==ids.length||!ids.length))return{giver,user:{kind:'unverified'}};
    let user:TaskUserProvenance={kind:'none'};
    for(const {id} of originTasks){
      const origin=this.store.setting<UserWindowOrigin>('agyOrigin:'+id);
      if(!origin)continue;
      if(!currentUserMembership(this.store,origin,membership.id))return{giver,user:{kind:'stale'}};
      if(user.kind==='unique'&&!sameUserOrigin(user.origin,origin))return{giver,user:{kind:'ambiguous'}};
      user={kind:'unique',origin};
    }
    return{giver,user};
  }
  private localQuestionOrigin(peer:Peer,requireVisible=true):UserWindowOrigin|undefined{
    const membership=this.store.cooperationFor(peer.id);
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(peer.owner!=='user'||peer.host==='agy'||!peer.sessionId||!endpoint?.bindingEpoch||
      requireVisible&&observedMemberFacts(this.store,peer).user_window!=='here')return;
    const origin={peerId:peer.id,sessionId:peer.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch,
      membershipId:membership?.membershipId??undefined};
    return !membership||currentUserMembership(this.store,origin,membership.id)?origin:undefined;
  }
  private rememberQuestionHumanTurn(peer:Peer,turnId:string,at:number):void{

    const origin=this.localQuestionOrigin(peer,false);
    if(!origin)return;
    const key='questionHumanTurn:'+peer.id,previous=this.store.setting<{origin:UserWindowOrigin;turnId:string;at:number}>(key);
    if(previous&&sameUserOrigin(previous.origin,origin)&&(previous.turnId===turnId||previous.at>=at))return;
    this.store.setSetting(key,{origin,turnId,at});
    this.questions.freshUserBoundary(origin,at);
  }
  private questionHumanTurn(peer:Peer,actor:Actor,origin:UserWindowOrigin):boolean{
    const endpoint=currentMemberEndpoint(this.store,peer),current=this.localQuestionOrigin(peer);
    const proof=this.store.setting<{origin:UserWindowOrigin;turnId:string}>('questionHumanTurn:'+peer.id);
    const health=peer.host==='claude'?endpoint?.nativeHealth:this.runtimeHealth.peerHealth(peer);

    const typedOrigin=proof&&{...proof.origin,membershipId:proof.origin.membershipId??origin.membershipId};
    return !!current&&sameUserOrigin(current,origin)&&!actor.via&&actor.sessionId===peer.sessionId&&
      origin.peerId===peer.id&&actor.binding?.epoch===origin.bindingEpoch&&!!actor.turnId&&
      proof?.turnId===actor.turnId&&!!typedOrigin&&sameUserOrigin(typedOrigin,origin)&&!!health&&health.turnId===actor.turnId&&
      !['ready','failed'].includes(health.state)&&['busy','needsHuman'].includes(peer.state);
  }
  private questionDestination(peer:Peer,actor:Actor,roomId:string,user:TaskUserProvenance,formSupported:boolean,localOnly:boolean):UserQuestionDestination{
    const hold=(reason:Extract<UserQuestionDestination,{mode:'held'}>['reason']):UserQuestionDestination=>({mode:'held',reason});
    if(user.kind!=='none'&&user.kind!=='unique')return hold('user_window_unavailable');
    const preferred=user.kind==='unique'?user.origin:undefined;
    if(peer.owner==='user'&&(!preferred||preferred.peerId===peer.id)){
      const origin=observedUserOrigin(this.store,peer.id,roomId);
      if(!origin||preferred&&!sameUserOrigin(preferred,origin)||
        !this.questionHumanTurn(peer,actor,origin))return hold('user_turn_unverified');
      return formSupported?{mode:'inline',origin}:{mode:'held',reason:'window_form_unavailable',origin};
    }
    if(localOnly)return hold('user_turn_unverified');
    const origins=preferred?[preferred]:this.store.cooperationMembers(roomId).flatMap(id=>observedUserOrigin(this.store,id,roomId)??[]);
    const origin=origins.length===1?origins[0]:undefined;
    if(!origin||!currentUserMembership(this.store,origin,roomId))return hold('user_window_unavailable');
    if(!observedUserOrigin(this.store,origin.peerId,roomId))return{mode:'forward',origin,waitForHuman:true};
    return{mode:'forward',origin};
  }
  private async openClaudeChild(peer:Peer,interrupt:boolean,membership:CooperationMembership):Promise<unknown>{
    const home=this.home;let child=claudeChild(home,peer.id)!;
    const releaseRestart=this.memberLifecycle.beginRestart(peer.id);
    try{
      if(this.pumping)await this.pumping;
      if(child.phase==='active')child=await childCall(home,child,'status');
      if(child.phase==='user')throw new BridgeError('claude_foreground_active','Claude 已由前台窗口接管。');
      const current=this.store.peer(peer.id),health=this.runtimeHealth.claudeHealth(current,child);
      const guard=()=>{
        const fresh=this.store.peer(peer.id);
        this.requireEnabled(fresh);
        if(!this.store.membershipMatches(peer.id,membership)||fresh.sessionId!==peer.sessionId||fresh.owner!==peer.owner)
          throw new BridgeError('session_changed','接管期间原会话或房间已经改变。');
      };
      guard();
      if(child.phase!=='handoff'&&!interrupt&&!child.human&&current.state!=='needsHuman'&&(current.state==='busy'||health&&!['ready','failed','needsHuman'].includes(health.state)))throw new BridgeError('claude_turn_busy','Claude 仍在工作；运行 nxbridge open claude --interrupt 先中断再接管。');
      const handoffId=child.phase==='handoff'&&child.handoffId?child.handoffId:randomUUID(),stopped=await stopClaudeChild(home,child,handoffId);
      guard();
      this.store.deactivate(peer.id);this.questions.cancelPeer(peer.id);this.store.updatePeer(peer.id,{state:'needsHuman'});this.store.event('claude.handoff',{peerId:peer.id,sessionId:peer.sessionId});
      return{peer:this.store.peer(peer.id),mode:'child',handoffId,resume:stopped.hasSession,modelProfile:stopped.modelProfile,notice:'正在接管原会话。尚未完成的审批或问题已由原生中断拒绝，请在前台重新提出需要执行的操作。'};
    }finally{releaseRestart();}
  }
  private peerState(p:{actor:Actor;state:PeerState;model?:string|null;effort?:string|number|null}):Peer{
    const peer=this.actor(p.actor);
    if(p.actor.sessionId!==peer.sessionId)throw new BridgeError('subagent_denied','子代理不能改写根会话状态。');
    if(peer.host==='claude'){
      const endpoint=this.store.endpoint(peer.id);
      this.turnEnds.native(peer,endpoint?.nativeHealth);
      if(endpoint)this.roomServices?.rejectImage(peer,endpoint,endpoint.nativeHealth);
    }
    if(peer.host==='claude'&&p.state==='busy'&&(!['busy','needsHuman'].includes(peer.state)||!this.store.setting('claudeTurnStart:'+peer.id)))this.store.setSetting('claudeTurnStart:'+peer.id,Date.now());
    if(p.state==='offline'||p.state==='paused')this.questions.cancelPeer(peer.id);
    if(p.state==='offline'){
      this.configuration.cancel(peer.id);this.store.deactivate(peer.id);

    }
    const profile=runtimeProfile(peer,p),updated=this.store.updatePeer(peer.id,{state:peer.state==='paused'&&p.state!=='offline'?'paused':p.state,model:profile.model,effort:profile.effort});
    if(updated.host==='claude'&&p.state==='ready'&&this.store.cooperationFor(peer.id)?.kind==='room')
      void this.roomServices?.runtime.reconcile(updated);
    this.profiles.observed(updated,p);this.store.observeRuntimeModel(updated,p.model);return updated;
  }
  private changePair<T>(work:()=>Promise<T>,scope='admin',members:string[]=[]):Promise<T>{
    if(this.stopped)return Promise.reject(new BridgeError('stopping','协调器正在关闭，未切换配对。'));
    if(members.some(id=>this.memberLifecycle.isRetiring(id)))return Promise.reject(new BridgeError('peer_releasing','所选旧成员仍在回收，请稍后重新配对。'));
    const scopes=[...new Set(members.flatMap(id=>this.changingMembers.get(id)?.scope??[]))];
    if(scopes.length>1)return Promise.reject(new BridgeError('pair_changing','所选窗口分别正在切换配对，请等待完成后重试。'));
    scope=scopes[0]??scope;
    for(const id of members)this.changingMembers.set(id,{scope,count:(this.changingMembers.get(id)?.count??0)+1});
    this.pairChanges++;
    const next=(this.lifecycle.get(scope)??Promise.resolve()).catch(()=>{}).then(()=>{if(members.some(id=>this.memberLifecycle.isRetiring(id)))throw new BridgeError('peer_releasing','所选旧成员仍在回收，配对没有改变。');return work();}).finally(()=>{this.pairChanges--;for(const id of members){const current=this.changingMembers.get(id)!;if(--current.count===0)this.changingMembers.delete(id);}if(this.lifecycle.get(scope)===next)this.lifecycle.delete(scope);});
    this.lifecycle.set(scope,next);return next;
  }
  private async claudeSessionEnd(raw:unknown,limit=hookBudget('claude','SessionEnd').request):Promise<{ended:boolean}>{
    const p=claudeSessionEndSchema.parse(raw);
    if(!path.isAbsolute(p.config_home)||process.platform==='win32'&&/^(?:\\\\|\/\/)/.test(p.config_home))
      throw new BridgeError('hook_identity_unavailable','此配置目录的 Claude 结束身份无法核验。');
    const deadline=hookDeadline(p.started_at,limit),timeout=remainingTime(deadline,limit);
    const native=process.platform==='win32'?await (async()=>{
      if(!this.hookIdentity)throw new BridgeError('hook_identity_unavailable','Claude 会话结束时，原生身份查询助手尚未就绪。');
      const found=await this.hookIdentity.readClaudeEnd(p.hook_pid,timeout);
      return{pid:found.pid,startedAt:found.procStart,procStart:found.procStartTicks,procStartFt:found.procStart};
    })():await claudePosixHookHost(p.hook_pid,timeout);
    if(!native)return{ended:false};
    const reason=p.reason==='clear'||p.reason==='reset'?'reset':p.reason==='resume'||p.reason==='switch'?'switch':p.reason==='fork'?'fork':'unknown';
    let configHome=p.config_home;
    try{

      const bindings=[...new Set([native.startedAt,native.procStart,native.procStartFt])].flatMap(procStart=>{
        const binding=procStart?this.store.bindings.get(windowKey({host:'claude',configHome:p.config_home,pid:native.pid,procStart})):undefined;
        return binding?.active?[binding]:[];
      });
      const matches=bindings.filter(binding=>binding.sessionId===p.session_id&&
        (!p.binding||binding.key===p.binding.key&&binding.epoch===p.binding.epoch));
      if(matches.length>1)throw new BridgeError('ambiguous_context','Claude 结束通知匹配多个窗口代次。');
      const binding=matches[0];
      if(!binding||!this.enabled(binding.peerId))return{ended:false};
      configHome=binding.configHome;
      remainingTime(deadline,limit);
      const ended=this.store.endBoundContext(binding,reason,p.boundary_started_at??p.started_at,reason==='unknown'?{preserveQuestions:true}:{});
      if(ended)this.modReads.revoke({key:binding.key,epoch:binding.epoch});
      return{ended};
    }catch(error){

      if(reason==='unknown'&&claudeSessionRecordAbsent(configHome,native.pid))return{ended:false};
      throw error;
    }
  }

  private async observeCodexAppServerStart(input:Record<string,unknown>,sessionId:string,configHome:string,native:Awaited<ReturnType<typeof codexProcessIdentity>>,deadline:number):Promise<void>{
    const address=native.appServerListener,transcript=input.transcript_path;
    if(input.hook_event_name!=='SessionStart'||input.agent_id||input.agent_transcript_path||native.managedDaemon||!address||typeof transcript!=='string')return;
    const route=()=>{
      const peers=this.store.peersForSession('codex',sessionId);
      if(peers.length!==1)return;
      const peer=peers[0]!;
      if(!['root','fork'].includes(peer.kind)||!this.enabled(peer.id)||this.store.bindings.current(peer.id))return;
      const endpoints=this.store.activeEndpoints(peer.id);
      const endpoint=endpoints.length===1?endpoints[0]:undefined;
      if(endpoint?.mode==='app-server'&&endpoint.address===address&&!endpoint.daemon&&!endpoint.runtimeId&&!endpoint.pendingContext&&!endpoint.pid&&!endpoint.procStart)return endpoint;
    };
    const endpoint=route(),previous=endpoint?.native;
    if(!endpoint||previous?.pid===native.pid&&previous.procStart===native.procStart)return;

    try{
      if(previous&&(await probeProcesses([previous],remainingTime(deadline,1000)))[0]!=='dead')return;
      const verified=await this.adapters.codex.verifyHookThread(address,sessionId,configHome,transcript,native,deadline);
      const current=verified?.()&&route();
      if(!current||current.peerId!==endpoint.peerId||current.epoch!==endpoint.epoch||current.native?.pid!==previous?.pid||current.native?.procStart!==previous?.procStart)return;
      const {bridge,...stable}=current;
      this.configurationWindows.delete(current.peerId);
      this.store.saveEndpoint({...stable,native:{pid:native.pid,procStart:native.procStart},nativeSession:{...stable.nativeSession,transcriptPath:transcript}});
    }catch(error){if((error as {code?:string}).code!=='timeout')throw error;}
  }

  private codexRootHookScopes(sessionId:string,configHome:string,startedAt:number){
    return this.store.peersForSession('codex',sessionId).flatMap(peer=>{
      if(!['root','fork'].includes(peer.kind))return[];
      const endpoint=this.roomHookEndpoint(peer.id),binding=this.store.bindings.current(peer.id);
      if(!endpoint?.active||endpoint.pendingContext||!endpoint.configHome||!sameDirectory(endpoint.configHome,configHome)||
        binding&&(!binding.active||binding.transitioning||binding.epoch!==endpoint.bindingEpoch||
          !this.store.bindings.acceptsBoundary(binding,sessionId,startedAt)))return[];
      return[{peer,endpoint,binding}];
    });
  }

  private roomHookScope(scope:ReturnType<Broker['codexRootHookScopes']>[number],startedAt:number){
    const member=this.store.cooperationFor(scope.peer.id);
    if(member?.kind!=='room'||member.paused||!member.membershipId)return;
    const joined=this.store.rooms.membership(member.id,scope.peer.id);
    if(joined&&joined.joinedAt<=startedAt)return{...scope,member};
  }

  private roomHookEndpoint(peerId:string):Endpoint|undefined{
    try{return this.store.endpoint(peerId);}
    catch(error){if(!(error instanceof BridgeError&&error.code==='ambiguous_endpoint'))throw error;}
  }

  private codexHookBoundaryCurrent(scope:ReturnType<Broker['codexRootHookScopes']>[number],turnId:string,startedAt:number,deadline:number,
    connected?:()=>boolean,contextKey?:string):()=>boolean{
    const {peer,endpoint,binding}=scope,sessionId=peer.sessionId!;
    return()=>{
      if(this.producersPaused||connected?.()===false||performance.now()>=deadline||!this.enabled(peer.id)||
        this.store.getPeer(peer.id)?.sessionId!==sessionId)return false;
      const active=this.roomHookEndpoint(peer.id),lease=this.store.bindings.current(peer.id);
      if(!active?.active||active.pendingContext||!codexRuntimeEndpoint(active,endpoint,'route')||active.configHome!==endpoint.configHome||
        active.bindingEpoch!==endpoint.bindingEpoch||
        (active.native??active).pid!==(endpoint.native??endpoint).pid||(active.native??active).procStart!==(endpoint.native??endpoint).procStart||
        lease?.transitioning||lease?.key!==binding?.key||lease?.epoch!==binding?.epoch||
        contextKey!==undefined&&this.store.setting('hookContext:'+contextKey)!==sessionId)return false;
      const health=active.mode==='app-server'?this.health.get(active.address,sessionId):this.foregroundHealth.get(peer,active);
      return !health||health.lastEventAt<startedAt||
        health.turnId===turnId&&!['ready','failed','needsHuman'].includes(health.state)&&!health.completion;
    };
  }

  private codexRoomBoundaryCurrent(scope:NonNullable<ReturnType<Broker['roomHookScope']>>,turnId:string,startedAt:number,deadline:number,
    connected?:()=>boolean,contextKey?:string):()=>boolean{
    const current=this.codexHookBoundaryCurrent(scope,turnId,startedAt,deadline,connected,contextKey);
    return()=>current()&&this.store.membershipMatches(scope.peer.id,scope.member);
  }


  private async catchUpCodexQuestionContext(peer:Peer,actor:Actor):Promise<void>{
    if(peer.host!=='codex'||!actor.turnId||actor.via||actor.sessionId!==peer.sessionId||!this.roomServices)return;
    const endpoint=this.roomHookEndpoint(peer.id),startedAt=Date.now();
    if(!endpoint?.configHome)return;
    const root=this.codexRootHookScopes(peer.sessionId!,endpoint.configHome,startedAt).find(candidate=>candidate.peer.id===peer.id);
    const scope=root&&this.roomHookScope(root,startedAt);
    if(!scope)return;
    const current=this.codexRoomBoundaryCurrent(scope,actor.turnId,startedAt,performance.now()+1500);
    if(!current())return;
    const evidence=await catchUpCodexTurnEvidence(this.codexTranscript(peer),peer.sessionId!,current);
    if(evidence.caughtUp&&evidence.openTurnId===actor.turnId&&current())
      this.roomServices.runtime.observedCurrentCodexHooks(peer,endpoint,actor.turnId,evidence.roomHooks??[]);
  }

  private async reconcileCodexRulePull(peer:Peer):Promise<void>{
    const instructions=this.roomServices?.instructions,sessionId=peer.sessionId;
    if(!instructions||!sessionId||!instructions.hasCodexPull(peer))return;
    const current=()=>!this.producersPaused&&this.enabled(peer.id)&&this.store.getPeer(peer.id)?.sessionId===sessionId;
    if(!current())return;
    const evidence=await catchUpCodexTurnEvidence(this.codexTranscript(peer),sessionId,current);
    if(evidence.caughtUp&&evidence.memberRules?.length&&current())instructions.confirmCodexPull(this.store.peer(peer.id),evidence.memberRules);
  }


  private async clientHook(raw:unknown,host:Host='codex',mcp=false,connected?:()=>boolean):Promise<unknown>{
    if(this.stopped)throw new BridgeError('stopping','协调器正在关闭。');
    const claude=host==='claude'?claudeHookClientSchema.parse(raw):undefined,mcpInput=mcp?mcpHookClientSchema.parse(raw):undefined,p=claude??mcpInput??hookClientSchema.parse(raw);
    const event=z.string().parse(p.input.hook_event_name),sessionId=z.string().min(1).parse(p.input.session_id),home=this.home;
    if(host==='claude'&&event==='SessionEnd')return{output:await this.claudeSessionEnd({hook_pid:p.hook_pid,config_home:p.config_home,
      started_at:p.started_at,session_id:sessionId,reason:p.input.reason})};

    if(!path.isAbsolute(p.config_home)||process.platform==='win32'&&/^(?:\\\\|\/\/)/.test(p.config_home))throw new BridgeError('hook_identity_unavailable','此配置目录须由 hook 进程直接核验。');

    let input:any={...p.input,session_id:sessionId,cwd:p.input.cwd??p.cwd};delete input.actor;delete input.context_key;delete input.nxbridge_timing;
    const deadline=Math.max(performance.now()+1,hookDeadline(p.started_at,hookBudget(host,event).request));
    const began=performance.now();
    const boundary=host==='codex'&&event==='PostToolUse'&&typeof input.turn_id==='string'&&input.turn_id&&
      typeof input.tool_use_id==='string'&&input.tool_use_id&&p.started_at<=Date.now()&&
      {turnId:input.turn_id as string,toolUseId:input.tool_use_id as string,carrier:mcp?'mcp' as const:'command' as const};

    const scopes=boundary&&this.roomServices?this.codexRootHookScopes(sessionId,p.config_home,p.started_at)
      .map(root=>({root,room:this.roomHookScope(root,p.started_at)})):[];
    let postTool:typeof scopes[number]|undefined;
    const execution:HookExecution={home,configHome:p.config_home,startedAt:p.started_at,deadline,elapsedMs:p.elapsed_ms,call:async<T>(method:string,params:unknown)=>{remainingTime(deadline,2000);return await this.dispatchAdmitted(method,params,method==='hook'&&!!postTool?.room) as T;}};
    const nativeIdentity=async(pid:number,timeout=2000)=>{
      if(host==='agy')throw new BridgeError('invalid_hook_host','AGY 不使用插件 hook 身份。');
      this.hookIdentity??=new WindowsIdentitySession(home);return this.hookIdentity.read(pid,timeout,true,host);
    };
    if(host==='codex'){
      execution.runtime=await codexProcessIdentity(remainingTime(deadline,2000),p.hook_pid,process.platform==='win32'?async(pid,_home,_host,timeout)=>nativeIdentity(pid,timeout):undefined,true);
      if(!mcpInput)await this.observeCodexAppServerStart(input,sessionId,p.config_home,execution.runtime,deadline);
    }
    else execution.claude={identity:await claudeIdentity(sessionId,{pid:p.hook_pid,home:p.config_home,skipOrigin:true,timeout:remainingTime(deadline,2000),readNative:()=>nativeIdentity(p.hook_pid,remainingTime(deadline,2000))}),address:claude?.messaging_socket,configHome:p.config_home,ownedLaunch:claude?.owned_launch};
    if(mcpInput){
      execution.mcpForm=mcpInput.mcp_form;
      const native=execution.runtime!;
      const known=this.store.peersForSession('codex',sessionId).filter(peer=>['root','fork'].includes(peer.kind)&&this.store.activeEndpoints(peer.id).some(endpoint=>{const identity=endpoint.native??endpoint;return identity.pid===native.pid&&identity.procStart===native.procStart&&endpoint.configHome&&sameDirectory(endpoint.configHome,p.config_home);}));
      input=await codexHookContext(input,mcpInput.thread_id,known.length===1,deadline);

      if(input.agent_id)return{output:{}};
    }
    if(boundary&&scopes.length&&!input.agent_id&&!input.agent_transcript_path&&(!mcpInput||mcpInput.thread_id===sessionId)){
      const matches=scopes.filter(({root:{endpoint}})=>{
        const original=endpoint.native??endpoint;
        return original.pid===execution.runtime?.pid&&original.procStart===execution.runtime?.procStart;
      });
      if(matches.length===1){
        if(mcpInput)postTool=matches[0];
        else if(typeof input.transcript_path==='string'&&input.transcript_path){

          try{if(!(await codexHookContext(input,sessionId,false,deadline)).agent_id)postTool=matches[0];}
          catch(error){if(!(error instanceof BridgeError&&error.code==='unverified_identity'))throw error;}
        }
      }
    }
    execution.identityMs=performance.now()-began;
    let acknowledge:(()=>Promise<void>)|undefined;
    let output:unknown;
    try{output=await executeHook(host,input,ack=>{acknowledge=ack;},execution);}
    catch(error){throw new DeliveryError('hook_execution_failed',describeError(error),(error as {uncertain?:boolean}).uncertain===true);}
    if(boundary&&postTool&&!input.nxbridge_disabled&&typeof input.context_key==='string'){
      const {root,room}=postTool,{peer,endpoint}=root;
      const current=this.codexHookBoundaryCurrent(root,boundary.turnId,p.started_at,deadline,connected,input.context_key);
      const currentRoom=room?()=>current()&&this.store.membershipMatches(peer.id,room.member):undefined;
      const instructions=this.roomServices?.instructions;
      if(current()&&(currentRoom?.()||instructions?.needsCodexSampling(peer))){
        const file=typeof input.transcript_path==='string'&&input.transcript_path||this.codexTranscript(peer);
        const evidence=await catchUpCodexTurnEvidence(file,sessionId,current);
        if(currentRoom?.())this.roomServices?.runtime.reconcileCodexHooks(peer);
        if(evidence.caughtUp&&evidence.openTurnId===boundary.turnId&&current()){
          if(evidence.modelSampling)instructions?.observeCodexSampling(peer,endpoint,evidence.modelSampling);
          if(currentRoom&&currentRoom()){
            this.roomServices?.runtime.observedCurrentCodexHooks(peer,endpoint,boundary.turnId,evidence.roomHooks??[]);
            if(codexMessageReadTool(input.tool_name,input.tool_namespace))for(const receipt of codexToolOutputReceipts(input.tool_response))
              this.roomServices?.runtime.observed(peer,{...receipt,turnId:boundary.turnId,itemId:boundary.toolUseId},
                {sessionId,epoch:endpoint.epoch,currentTask:true});
            const result=output as {hookSpecificOutput?:{additionalContext?:string}}|undefined;
            const context=result?.hookSpecificOutput?.additionalContext??'';
            const extra=this.roomServices?.runtime.codexHookOriginals(peer,boundary,
              codexHookContextBudget(event)-Buffer.byteLength(context)-(context?2:0),currentRoom,evidence.modelSampling==='present');
            if(extra)output={...result,hookSpecificOutput:{...result?.hookSpecificOutput,hookEventName:event,additionalContext:context?context+'\n\n'+extra:extra}};
          }
        }
      }
    }
    const receipt=acknowledge&&this.reserveHookReceipt(acknowledge);
    return{output,...(input.nxbridge_disabled?{disabled:true}:{}),...(receipt?{receipt}:{})};
  }
  private reserveHookReceipt(ack:()=>Promise<void>):string{
    const receipt=randomUUID(),timer=setTimeout(()=>this.hookReceipts.delete(receipt),10000);
    timer.unref();this.hookReceipts.set(receipt,{ack,timer});return receipt;
  }
  private async hook(p:Record<string,unknown>,deferRoomPickup=false):Promise<unknown>{
    const id=z.string().parse(p.session_id),event=z.string().parse(p.hook_event_name),actor:Actor=p.actor?actorSchema.parse(p.actor):{host:'codex',sessionId:id,callId:randomUUID()};
    const ruleStartedAt=typeof p.context_key==='string'&&actor.host==='codex'&&!actor.via?
      z.number().finite().optional().parse(p.nxbridge_rule_output_started_at):undefined;

    if(!actor.memberId&&!actor.binding&&typeof p.context_key==='string'){
      const key=p.context_key,candidates=this.store.peersForSession(actor.host,id).filter(peer=>this.store.activeEndpoints(peer.id).some(endpoint=>{
        const native=endpoint.native??endpoint;return !!native.pid&&!!native.procStart&&hookContextMatches(key,id,{pid:native.pid,procStart:native.procStart});
      }));
      if(candidates.length>1)throw new BridgeError('ambiguous_context','同一原生代次对应多个活动会话，hook 未执行。');
      if(candidates.length===1)actor.memberId=candidates[0]!.id;
    }
    const peer=this.store.resolve(actor);

    if(peer&&this.enabled(peer.id)&&typeof p.context_key==='string'&&!p.agent_id&&!p.agent_transcript_path&&!actor.via&&['root','fork'].includes(peer.kind)&&actor.host==='codex'&&actor.sessionId===id){
      const key='hookContext:'+p.context_key;
      if(this.store.setting(key)===undefined){
      const binding=this.store.bindings.validate(actor);let native:{pid:number|null;procStart:string|null}|undefined=binding;
      if(!native&&!this.store.bindings.current(peer.id))try{const endpoint=this.store.endpoint(peer.id);if(endpoint?.active)native=endpoint.native??endpoint;}catch(error){if((error as {code?:string}).code!=='ambiguous_endpoint')throw error;this.store.warnHookContext(p.context_key,id,event,'ambiguous_endpoint',peer.id);}
      if(native?.pid&&native.procStart&&hookContextMatches(p.context_key,id,{pid:native.pid,procStart:native.procStart})){
        this.store.transaction(()=>{this.store.setSetting(key,id);this.store.event('hook.context.recovered',{peerId:peer.id,sessionId:id,event});});
      }
      }
    }
    if(peer&&!this.enabled(peer.id))return event==='UserPromptSubmit'&&isEmbeddedWake(p.prompt)?{continue:false}:{};
    if(peer&&this.store.bindings.current(peer.id)&&!actor.binding){this.store.warnHookContext(typeof p.context_key==='string'?p.context_key:undefined,id,event,'missing_binding',peer.id);return{};}
    if(event==='UserPromptSubmit'&&!p.agent_id&&!p.agent_transcript_path&&typeof p.prompt==='string'&&/^\s*nxbridge\s+pair(?:\s|$)/.test(p.prompt)){
      let reason:string;
      try{
        const binding=this.store.bindings.validate(actor);
        if(!binding||typeof p.context_key!=='string'||!p.context_key.startsWith(binding.pid+':'+binding.procStart+':')||this.store.setting('hookContext:'+p.context_key)!==id)throw new BridgeError('unverified_identity','配对码必须由当前已登记的原生主窗口输入。');
        if(/^\s*nxbridge\s+pair\s*$/.test(p.prompt)){
          if(!peer||!['root','fork'].includes(peer.kind)||actor.via)throw new BridgeError('subagent_denied','只有原生主窗口可以选择搭档。');
          this.store.updatePeer(peer.id,{state:'busy',activityAt:Date.now()});
          return{hookSpecificOutput:{hookEventName:event,additionalContext:'User requested the native partner picker. Call claude.choose_partner now; user selects in the native form. Do not send partner messages or perform other task work. Current pairing stays unless user explicitly changes it. After the tool returns, briefly report the result; pick_in_chat -> discuss candidates with user and use select_partner only after their explicit choice.'}};
        }
        const match=/^\s*nxbridge\s+pair\s+(\d{4})\s*$/.exec(p.prompt);
        if(!match)throw new BridgeError('pairing_code_invalid','输入 nxbridge pair 打开搭档选择，或输入 nxbridge pair 和四位配对码。');
        const result=await this.pairCode(actor,match[1]!) as {requester_name:string;message_id?:string};
        reason='已与 Claude 窗口「'+result.requester_name+'」配对。'+(result.message_id?'对方的消息已送出。':'');
      }catch(error){reason=describeError(error);}
      return{decision:'block',reason};
    }
    if(event==='UserPromptSubmit'&&!p.agent_id&&!p.agent_transcript_path&&typeof p.prompt==='string'&&/^\s*nxbridge\s+config\s+(?:pending|confirm)(?:\s|$)/.test(p.prompt)){
      let reason:string;
      try{
        const match=/^\s*nxbridge config (pending|confirm(?: ([a-f0-9]{16})))\s*$/.exec(p.prompt);
        if(!match)throw new BridgeError('invalid_arguments','请完整输入提案给出的 nxbridge config confirm 确认行。');
        const session=this.configurationSession(actor);
        if(!peer||typeof p.context_key!=='string'||!p.context_key.startsWith(session.window+':')||this.store.setting('hookContext:'+p.context_key)!==id)throw new BridgeError('config_context_unverified','确认不是当前已登记的原生根窗口输入，请重新加载并信任 nxbridge hooks 后再提出变更。');
        if(match[1]==='pending'){const pending=this.configuration.pending(session);reason=configurationText(pending)??JSON.stringify(pending,null,2);}
        else{const result=this.configuration.confirm(session,match[2]!) as {notice:string};reason=result.notice;}
      }catch(error){reason=describeError(error);}

      return{decision:'block',reason};
    }
    const tool=p.tool_input as Record<string,unknown>|undefined;
    const expand=event==='PreToolUse'&&typeof p.tool_name==='string'&&/(?:^|[._]|^collaboration)spawn_agent$/.test(p.tool_name)&&typeof tool?.message==='string'&&tool.message.includes('nxref:');
    const deny=(reason:string)=>({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'deny',permissionDecisionReason:referenceDeny(reason)}});
    if(!peer){this.store.warnHookContext(typeof p.context_key==='string'?p.context_key:undefined,id,event,'unregistered');return expand?deny('root session not registered'):{};}
    if(typeof p.context_key==='string'){
      const key='hookContext:'+p.context_key;
      if(this.store.setting(key)!==id){this.store.warnHookContext(p.context_key,id,event,this.store.setting(key)===undefined?'missing':'mismatch',peer.id);return expand?deny('root context unverified'):{};}
    }
    if(event==='SubagentStop'&&typeof p.agent_id==='string'){
      if(typeof p.last_assistant_message==='string'&&p.last_assistant_message.trim()){
        this.references.capture(peer,p.agent_id,p.last_assistant_message);
        if(typeof p.agent_path==='string')this.references.capture(peer,p.agent_path,p.last_assistant_message);
      }
      const parent=p.transcript_path;
      this.subagentCompletions.record(peer,p.agent_id,p.turn_id,p.agent_path,parent,()=>{
        if(typeof parent!=='string'||actor.host!=='codex'||actor.via||actor.sessionId!==id||peer.sessionId!==id)return;

        const endpoint=this.store.endpoint(peer.id),known=this.store.setting<{sessionId:string;file:string}>('codexTranscript:'+peer.id);
        if(!endpoint?.nativeSession?.transcriptPath&&known?.sessionId!==id)
          this.store.setSetting('codexTranscript:'+peer.id,{sessionId:id,file:parent});
      });
      queueMicrotask(()=>void this.pump());
      return{};
    }
    if(expand){
      try{return{hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'allow',updatedInput:{...tool,message:this.references.expand(peer,tool!.message as string)}}};}
      catch(error){return deny(modelError(error).message);}
    }
    if(p.agent_id||p.agent_transcript_path)return{};
    const rootRuleStartedAt=['root','fork'].includes(peer.kind)?ruleStartedAt:undefined;
    if(event==='SessionStart'&&rootRuleStartedAt!==undefined)this.roomServices?.instructions.codexBoundary(peer,rootRuleStartedAt);
    const synthetic=event==='UserPromptSubmit'&&isEmbeddedWake(p.prompt);
    if(!synthetic&&rootRuleStartedAt!==undefined&&['SessionStart','PostToolUse','UserPromptSubmit'].includes(event)&&typeof p.context_key==='string')
      this.roomServices?.instructions.observeCodexCarrier(peer,p.context_key);
    const completionContext=event==='UserPromptSubmit'?this.subagentCompletions.context(peer):undefined;
    if(event==='SessionStart'&&p.source!=='compact'||event==='UserPromptSubmit'&&typeof p.prompt==='string'&&p.prompt.trim()&&!synthetic)this.daemons.nativeInteraction(peer);
    const wakeContexts:string[]=[];
    const completionNotice=event==='UserPromptSubmit'?completionWakeId(p.prompt):undefined;
    const childWakeId=event==='UserPromptSubmit'?ownChildrenWakeId(p.prompt):undefined;
    const member=this.store.cooperationFor(peer.id);
    const nativeTurnId=typeof p.turn_id==='string'&&p.turn_id?p.turn_id:undefined,toolId=typeof p.tool_use_id==='string'?p.tool_use_id:undefined;
    const hookBoundary=rootRuleStartedAt??null;
    if(synthetic){
      const endpoint=this.store.endpoint(peer.id),roomWake=member?.kind==='room';
      const current=()=>{
        const membership=this.store.cooperationFor(peer.id);
        return !!completionContext&&membership?.kind===member?.kind&&membership?.membershipId===member?.membershipId
          &&this.subagentCompletions.context(peer)===completionContext&&!!endpoint&&codexRuntimeEndpoint(this.store.endpoint(peer.id),endpoint,'route');
      };
      const allowed=()=>this.subagentContextAllowed(peer,true)&&
        (!roomWake||!this.takeovers.get(peer.id)&&!this.takeoverPermissions.holdsDelivery(peer.id));

      const currentTurn=()=>endpoint?.mode!=='embedded'||!nativeTurnId||hookBoundary===null||
        this.foregroundHealth.canStart(peer,nativeTurnId,hookBoundary);
      const child=()=>this.subagentCompletions.available(peer)&&(childWakeId?
        this.subagentCompletions.wakeMatches(peer,childWakeId):!!member?.legacyMember&&this.subagentCompletions.hasOwnWake(peer));
      const roomWork=(inbox:boolean|undefined)=>childWakeId?child():inbox||child()||!!completionNotice;
      if(!completionContext||!current()||!currentTurn()||childWakeId&&!roomWake)return{continue:false};
      if(roomWake&&(!allowed()||!roomWork(this.roomServices?.runtime.acceptsWake(peer))))return{continue:false};

      const release=this.subagentCompletions.holdWakeHook(peer,completionContext,
        hookDeadline(hookBoundary??Date.now(),hookBudget(actor.host,event).request));
      if(!release)return{continue:false};
      try{
        await this.runtimeHealth.refreshCodexPermission(peer,p.transcript_path);
        if(!release.current()||!current()||!currentTurn())return{continue:false};

        if(!roomWake&&completionNotice&&!this.turnEnds.consumeQueued(peer,completionNotice,nativeTurnId))return{continue:false};
        if(!allowed())return{continue:false};
        if(roomWake){
          const inbox=this.roomServices?.runtime.acceptsWake(peer);
          if(!roomWork(inbox))return{continue:false};
          if(inbox)wakeContexts.push(ROOM_WAKE_NOTICE);
        }else if(!completionNotice&&!this.store.pendingCount(peer.id)){
          const discard=()=>{this.store.event('wake.discarded',{peerId:peer.id,sessionId:id});return{continue:false};};
          const pair=this.store.pairFor(peer.id);
          if(!pair)return discard();
          const scope=this.runtimeHealth.noticeScope(pair,peer),offered=await this.runtimeHealth.prepareNotices(actor,undefined,false);
          const currentPair=this.store.pairFor(peer.id);
          if(!release.current()||!current()||!currentTurn()||!allowed()||!currentPair||this.runtimeHealth.noticeScope(currentPair,peer)!==scope)return discard();
          const notices=this.runtimeHealth.admitNotices(currentPair,peer,offered,scope,true,true);
          if(!notices.length&&!this.subagentCompletions.available(peer)&&!this.store.pendingCount(peer.id))return discard();
          if(notices.length){
            for(const notice of notices)for(const id of notice.interventionIds??(notice.interventionId?[notice.interventionId]:[])){this.turnEnds.entered(peer,id);if(nativeTurnId)this.turnEnds.started(peer,nativeTurnId,id);}
            wakeContexts.push('nxbridge: runtime health facts only; no partner message pickup required',...notices.map(runtimeNoticeText));
          }
        }
        if(roomWake&&completionNotice&&!this.turnEnds.consumeQueued(peer,completionNotice,nativeTurnId))return{continue:false};
        if(endpoint&&nativeTurnId){
          const originals=roomWake?this.roomServices?.runtime.wakeOriginalIds(peer)??[]:this.store.pendingFacts(peer.id).map(message=>message.id);
          if(originals.length)this.turnEndEvidence.partner(peer,endpoint,nativeTurnId,originals);
        }
        this.wakeSignals.consumed(peer.id,roomWake?completionContext:undefined);
        this.subagentCompletions.started(peer,true);
      }finally{release();}
    }
    const timing=z.object({identityMs:z.number().nonnegative(),registrationMs:z.number().nonnegative(),elapsedBeforeBrokerMs:z.number().nonnegative()}).safeParse(p.nxbridge_timing);
    this.store.setSetting('lastHook',{peerId:peer.id,event,at:Date.now(),...(typeof p.turn_id==='string'?{turnId:p.turn_id}:{}),...(timing.success?{timing:timing.data}:{})});
    this.store.setSetting('hookCallFailure:'+peer.id,null);
    this.pairAnomalies.integration(peer,{hookSeen:true,...(event==='SessionStart'?{sessionStart:true as const}:{}),...(event==='UserPromptSubmit'?{nativeInput:true as const}:{})});
    const recoveredInterrupt=event==='Interrupt'&&this.recoveredCodexInterrupt(peer,p.turn_id);
    if(event==='Interrupt'&&!recoveredInterrupt){this.questions.cancelPeer(peer.id);this.store.updatePeer(peer.id,{state:'paused',pauseReason:'interrupted'});}
    if(event==='SessionEnd'){this.store.endContext(actor);return{};}
    if(event==='UserPromptSubmit'){
      if(this.store.endpoint(peer.id)?.mode==='embedded'){
        const observed=this.foregroundHealth.observe(peer,'start',nativeTurnId,undefined,!synthetic,undefined,undefined,hookBoundary);
        if(!observed&&!synthetic)return{};
      }
      this.store.setSetting('communicationTurn:'+peer.id,randomUUID());
      if(typeof p.turn_id==='string')this.turnEnds.begin(peer,p.turn_id);
      const endpoint=this.store.endpoint(peer.id);
      if(endpoint?.mode==='embedded'&&nativeTurnId)this.turnEndEvidence.startedFromHook(peer,endpoint,nativeTurnId);
      this.store.updatePeer(peer.id,{state:'busy',...(!synthetic&&typeof p.prompt==='string'&&p.prompt.trim()?{activityAt:Date.now()}:{})});
      if(!synthetic&&nativeTurnId&&rootRuleStartedAt!==undefined&&actor.binding&&typeof p.context_key==='string'&&
        this.store.setting('hookContext:'+p.context_key)===peer.sessionId&&typeof p.prompt==='string'&&p.prompt.trim())
        this.rememberQuestionHumanTurn(peer,nativeTurnId,rootRuleStartedAt);
    }
    if(typeof p.transcript_path==='string'){
      const endpoint=this.runtimeEndpoint(peer.id);if(endpoint)this.deletedSessions.observe(peer,endpoint,p.transcript_path);
      const known=this.store.setting<{sessionId:string;file:string}>('codexTranscript:'+peer.id);
      if(known?.sessionId!==peer.sessionId||known.file!==p.transcript_path)this.store.setSetting('codexTranscript:'+peer.id,{sessionId:peer.sessionId,file:p.transcript_path});
    }
    if(event==='PreToolUse')this.foregroundHealth.observe(peer,'tool_start',nativeTurnId,toolId,!String(p.tool_name).endsWith('receive_messages'),undefined,undefined,hookBoundary);
    if(event==='PostToolUse')this.foregroundHealth.observe(peer,'tool_end',nativeTurnId,toolId,!String(p.tool_name).endsWith('receive_messages'),p.tool_response,typeof p.tool_name==='string'?p.tool_name:undefined,hookBoundary);
    if(event==='PermissionRequest')this.foregroundHealth.observe(peer,'human',nativeTurnId,toolId,true,undefined,undefined,hookBoundary);
    if(event==='Interrupt'&&!recoveredInterrupt)this.foregroundHealth.observe(peer,'paused',nativeTurnId,undefined,true,undefined,undefined,hookBoundary);
    if(event==='Stop'){
      const health=this.runtimeHealth.peerHealth(peer);
      const endpoint=this.store.endpoint(peer.id);
      if(endpoint&&nativeTurnId&&(!health||health.turnId===nativeTurnId)){
        if(p.stop_hook_active===true)this.turnEnds.confirmStop(peer,nativeTurnId);
        const stats=this.turnEndEvidence.get(peer,endpoint,nativeTurnId)??{startedAt:Date.now(),covered:false,actions:0,workTools:0};
        const result=this.turnEnds.checkStop(peer,{turn_id:nativeTurnId,stop_hook_active:p.stop_hook_active===true,stats});
        if(result.block){this.store.updatePeer(peer.id,{state:'busy'});return{decision:'block',reason:result.block};}
        this.turnEnds.stopped(peer,nativeTurnId);
      }
      await this.subagentCompletions.settle(peer,p.transcript_path??(this.subagentCompletions.status(peer)?this.codexTranscript(peer,true):undefined),nativeTurnId);
      this.roomServices?.runtime.reconcileCodexHooks(peer);
      if(nativeTurnId)this.roomServices?.replyDuties.ended(peer);
      this.foregroundHealth.observe(peer,'ready',nativeTurnId,undefined,true,undefined,undefined,hookBoundary);
      queueMicrotask(()=>void this.pump());
    }
    const permission=p.permission_mode;
    if(typeof p.model==='string'&&(this.store.observeRuntimeModel(peer,p.model,rootRuleStartedAt)||rootRuleStartedAt===undefined)){
      const profile=runtimeProfile(peer,{model:p.model});
      if(profile.model!==peer.model||profile.effort!==peer.effort)this.store.updatePeer(peer.id,{model:profile.model,effort:profile.effort});
    }
    if(typeof permission==='string'&&codexHookApproval(permission)!=='unknown'){
      const endpoint=this.store.endpoint(peer.id);
      if(endpoint){const observed=observeCodexPermission(endpoint,peer.sessionId,{approval:codexHookApproval(permission)},'native-hook');this.store.saveEndpoint(observed);this.store.updatePeer(peer.id,{permission:daemonPermission(observed.codexPermission??{})});}
    }
    if(!synthetic)await this.runtimeHealth.refreshCodexPermission(peer,p.transcript_path);

    if(event==='PostToolUse'&&typeof p.tool_name==='string'&&(p.tool_name.endsWith('receive_messages')||/^(?:mcp__(?:claude|plugin_nxbridge_(?:claude|codex))__|claude\.)?read_messages$/.test(p.tool_name))){
      for(const id of receivedIds(p.tool_response))try{const m=this.store.message(id);if(m.to===peer.id&&['unknown','runtimeQueued'].includes(m.state)){this.store.transition(m.id,'contextObserved','宿主 PostToolUse 确认取件输出进入上下文');this.communicationTips.partnerReceived(peer,m);}this.store.faults.recovered('tool_receipt:'+peer.id);}catch(error){if(!(error instanceof BridgeError&&error.code==='message_missing'))this.store.faults.failed('tool_receipt:'+peer.id,error);}
    }
    const contexts:string[]=[...wakeContexts];
    if(event==='UserPromptSubmit'){
      if(this.subagentContextAllowed(peer,synthetic)){const completion=this.subagentCompletions.consume(peer,completionContext);if(completion)contexts.push(completion);}
    }
    if(event==='UserPromptSubmit'&&typeof p.prompt==='string'&&/^\s*nxbridge\s+(?:pickup|收信)\s*$/i.test(p.prompt)){
      contexts.push('nxbridge pickup trigger: collect pending partner messages with receive_messages. This trigger grants no approvals and supplies no selection or task answer. If the inbox is empty, report that fact without starting another task.');
      this.store.event('message.pickup.requested',{peerId:peer.id,sessionId:peer.sessionId});
    }
    if(event==='SessionStart'&&['compact','resume'].includes(String(p.source))&&this.store.cooperationFor(peer.id)){
      const messageIds=z.array(z.string().min(1).max(128)).optional().parse(p.nxbridge_compacted_message_ids);
      const recovery=this.recovery.facts(actor,{includeMessages:p.source==='compact',messageIds});if(recovery)contexts.push(recovery.text);
    }
    if(['PostToolUse','UserPromptSubmit'].includes(event)){
      if(this.store.cooperationFor(peer.id)?.kind==='room'){
        if(!deferRoomPickup&&(event==='PostToolUse'||!synthetic)&&this.roomServices?.runtime.hasPickup(peer)&&!contexts.includes(ROOM_WAKE_NOTICE)){
          const unread=this.pendingRoomProjection(peer);
          contexts.push(unread?`${ROOM_WAKE_NOTICE} (${formatPendingHintLine(unread)})`:ROOM_WAKE_NOTICE);
        }
      }else if(!hostingGate(this.store,this.store.peer(peer.id))&&!['paused','needsHuman'].includes(this.store.peer(peer.id).state)){
        if(this.store.pendingCount(peer.id))contexts.push(WAKE_NOTICE);
        else if(this.staleDeliveryPending(peer))contexts.push(DELIVERY_NOTICE_PICKUP);
      }
    }
    if(event==='PostToolUse'&&!providerBlocked(this.runtimeHealth.peerHealth(peer))){const tip=this.communicationTips.syncTip(peer,this.config.syncTipMinutes);if(tip)contexts.push(tip);}
    const instructions=this.roomServices?.instructions,rulePeer=instructions&&this.store.resolve(actor);
    if(rulePeer&&instructions?.hasCodexPull(rulePeer)&&rootRuleStartedAt!==undefined&&['PostToolUse','Stop'].includes(event))
      this.background('codex_rule_pull:'+rulePeer.id,()=>this.reconcileCodexRulePull(rulePeer));
    const context=contexts.join('\n'),budget=codexHookContextBudget(event)-(context?Buffer.byteLength(context)+2:0);
    const prepared=rulePeer&&this.enabled(rulePeer.id)&&rootRuleStartedAt!==undefined&&instructions?.prepareCodex(rulePeer,event,rootRuleStartedAt,rootRuleStartedAt+10000,
      budget);
    const fallback=rulePeer&&!prepared?(instructions?.codex(rulePeer,event)??instructions?.codexPullHint(rulePeer,event,budget)):undefined;
    const output=[context,fallback].filter(Boolean).join('\n');
    const receipt=prepared&&this.reserveHookReceipt(async()=>{instructions!.confirmCodex(prepared.delivery);});
    return{...(output?{hookSpecificOutput:{hookEventName:event,additionalContext:output}}:{}),
      ...(prepared?{nxbridge_member_rules:{text:prepared.text,receipt}}:{})};
  }
}

function receivedIds(response:any):string[]{
  if(typeof response==='string'){try{return receivedIds(JSON.parse(response));}catch{return[];}}
  if(!response||typeof response!=='object')return[];
  if(Array.isArray(response.messages))return response.messages.map((m:any)=>m?.message_id).filter((id:unknown)=>typeof id==='string');
  return Array.isArray(response.content)?response.content.filter((c:any)=>c.type==='text').flatMap((c:any)=>receivedIds(c.text)):[];
}

