import {BrokerLifecycleCoordinator,codexRequester,isCodexIdentityError,type StoredLaunchProof} from './lifecycle/coordinator.js';
import {modStatusWire} from './health/mod-status-wire.js';
import {carrierProbe,closeClaudeProcess,hasCarrierExitRecord,recordCarrierExit,sameNativeEndpoint} from './lifecycle/closed-generation.js';
import {retireExitedCodexWindows} from './lifecycle/embedded-window.js';
import {carrierActions,carrierStatus,statusDeliveryWait} from './health/status-carrier.js';
import {orderedProblems,statusBar} from './health/status-order.js';
import type {StatusProblem} from '../integration/room-copy.js';
import {BrokerHealthCoordinator} from './health/coordinator.js';
import {projectStatus,roomStatusLines,detachedPermissionProblem,detachedTakeoverProblem,historyUnavailableText} from './health/status-projection.js';
import {modIntegrationIssue,modProblem} from './health/mod-status.js';
import {inboxWrites} from './health/mod-inbox.js';
import {takeoverWindowText} from '../shared/takeover-window-text.js';
import {currentJoinRequest} from './recovery/detached-window.js';
import {detachedArchive,hasDetachedConflict} from './recovery/detached-archive.js';
import type {LoginAttempt} from './health/login-rejection.js';
import {QUIET_MS,launchUnconfirmed,statusProblemModelText,visibleStatusProblems} from '../shared/status-visibility.js';
import type {ClockSample} from './health/condition-clock.js';
import type {ConditionSince,StatusWork} from './health/member-conditions.js';
import {SelectionResolver} from './pairing/selection-resolver.js';
import {text,host,actorSchema,targetSchema,restartSchema,refreshConsentSchema,runtimeRouteSchema,profileSchema,processSchema,windowProcessSchema,windowReportSchema,registerSchema,mcpRegisterSchema,hookClientSchema,mcpHookClientSchema,claudeHookClientSchema,modDiagnosticsSchema,modReadDiagnosticsSchema,questionDiagnosticsSchema} from './requests/contracts.js';
import {formatMemberCandidates,memberControlFields,memberControlTargetSchema,nativeControlCaller,roomControlMember,terminalControlMember} from './member-control-target.js';
import { codexHookContext } from '../hosts/codex/codex-hook-context.js';
import { closeHookFiles } from '../hosts/codex/codex-rollout.js';
import { VERSION } from '../version.js';
import {isDeepStrictEqual} from 'node:util';
import {lstatSync,statSync} from 'node:fs';
import { z } from 'zod';
import { permissionGuidance, permissionFacts } from '../integration/mcp/permission-guidance.js';
import {codexHookApproval,observeCodexPermission} from '../hosts/codex/codex-permission.js';
import { authorizeDaemonWake, daemonContextChanged, daemonWakeAuthorized } from '../hosts/codex/daemon-wake.js';
import { changeNotices, settleChangedPair } from './pairing/pair-changes.js';
import { Store, type PendingMessageFacts, type PairClaim, type PairAttempt } from '../storage/store.js';
import {waitingQuestion} from '../storage/question-state.js';
import {permissionWritePending,revokePendingAgyTransfers,windowTransferGuard} from '../storage/membership-effects.js';
import {effectEndpoint,effectReader,memberStamp,runtimeStamp,selectActiveEndpoint} from '../storage/effect-scope.js';
import { managedRegistration, managedCodexRegistration, canRegisterCodexBackground, managedDescendant, clearManagedChildConflict } from '../hosts/managed-registration.js';
import {resumedClaudeRegistration} from './recovery/takeover-resume.js';
import {codexRuntimeChild,codexRuntimeEndpoint,codexRuntimeRoute,codexUserWindow,type CodexRuntimeRoute} from '../hosts/codex/codex-lineage.js';
import {codexOpenRestartEligible} from '../hosts/codex/codex-open.js';
import { addManagedConflict, clearManagedConflict } from './recovery/managed-conflicts.js';
import {observeBrokerReachable,brokerOutageDiagnostic} from './broker-outage.js';
import { codexContextReceipts, type CodexAdapter, type CodexContextReceipt, type CodexThread, type CodexRestartOptions, type CodexVerificationSubject, type ConfirmCodexTailTurn, type VerifyCodexRestartDeliveries } from '../hosts/codex/adapter.js';
import type {CodexHandoffFailure} from '../hosts/codex/codex-handoff.js';
import { readCodexHistory, type HistoryCheckpoint } from '../hosts/codex/codex-history.js';
import type {ClaudeAdapter} from '../hosts/claude/adapter.js';
import type {AgyAdapter} from '../hosts/agy/adapter.js';
import {openAgyWindow} from './recovery/agy-handoff.js';
import {ClaudeMcpAuthority,CLAUDE_ROOT_TOOLS} from '../hosts/claude/mcp-authority.js';
import type {CommonHostOps} from '../hosts/host-contract.js';
import {escapeInboxBody,peerAddress} from '../hosts/claude/claude-inbox.js';
import {assertClaudeSession} from '../hosts/claude/claude-session.js';
import {BridgeError,DeliveryError,RegistrationRace,RuntimeRecoveryHold,describeError} from '../shared/errors.js';
import { redactDiagnosticText,redactDiagnosticView } from '../shared/diagnostic-redaction.js';
import {DEFAULT_RETENTION} from '../config/defaults.js';
import {hostLabel,pairMemberIds,codexNamespace,wakeNotice,roomWakeNotice,HEALTH_WAKE_NOTICE,OWN_CHILDREN_WAKE_NOTICE,completionWakeId,ownChildrenWakeId,ownChildrenWakeMarker,wakeReservationMarker,wakeReservationId,isEmbeddedWake,otherHost,partnerOf,type Actor,type BridgeConfig,type Endpoint,type Message,type Peer,type Pair,type PeerState,type RegisterInput,type SessionBinding,type Host} from '../types.js';
import {delay,displayTimestamp} from '../shared/time.js';
import {sameDirectory} from '../shared/files.js';
import {settleFileRead} from '../shared/file-observation.js';
import {retirementProblem,retirementStatus,retirementViews} from './recovery/retirement-state.js';
import {verifiedLaunchStatus} from '../hosts/session-launch.js';
import {type ServiceOrigin} from '../ipc/ipc.js';
import { Questions,type PartnerQuestion } from '../integration/mcp/questions.js';
import type {QuestionPresentation,TaskUserProvenance,UserQuestionDestination} from '../integration/mcp/question-audience.js';
import { fileHintFields } from './delivery/file-references.js';
import { References } from './delivery/references.js';
import { SubagentCompletions, SUBAGENT_PROGRESS_STALE_MS, type WakeChannel } from './subagent-completions.js';
import { subagentObservationReason } from './subagent-observation-text.js';
import { TurnEndCoordinator } from './turn-end.js';
import {roomNoticeTurn} from './health/room-notice-turn.js';
import {StartupRoutes,STARTUP_SERVING_METHODS,startupRouteStatus} from './startup-routes.js';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import {TurnEndEvidence} from './turn-end-evidence.js';
import type {CompletionHold} from './turn-end-text.js';
import { runtimeProfile } from './profiles/runtime-profile.js';
import { codexTool,legacyPartnerHost } from '../types.js';
import { type PartnerProfiles, codexProfileSchema, hasProfile, partnerProfileAction } from './profiles/partner-profile.js';
import {ClaudeReplacements} from './profiles/claude-replacement.js';
import { PartnerProfileCoordination } from './profiles/coordination.js';
import { FrozenProfileObservation, profileDefaults, syncFrozenProfiles } from './profiles/frozen-profile.js';
import { modelError, modelPeerName, modelStatus, referenceDeny } from '../integration/mcp/model-output.js';
import { manualCodexRestart, type RestartSelector } from '../hosts/codex/codex-restart.js';
import { verifyWakeTurn } from '../hosts/codex/codex-runtime-work.js';
import { captureUserLaunch, captureDaemonLaunch, profileMetadata, refreshRegisteredLaunch, setPreferredProfiles } from '../hosts/launch-profiles.js';
import { launchStatus, selectHostLaunch, prepareOwnedLaunch, assertLaunchPreconditions } from '../hosts/host-launch.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {TurnHealthTracker,type TurnHealth} from './health/turn-health.js';
import {CodexTurnRecovery} from './recovery/codex-turn-recovery.js';
import {turnTarget} from './recovery/codex-turn-target.js';
import { ForegroundHealth, nativeHealthSchema } from './health/foreground-health.js';
import {CodexInput,codexInputScope,type CodexRecoveryFence} from './health/codex-input.js';
import {CodexTurnStatuses} from './recovery/codex-turn-status.js';
import {acceptNativeHealth,claudeTerminal,currentClaudeTurn,nextClaudeTurnFloor} from '../shared/claude-turn.js';
import {providerBlocked,modelRequestText} from '../hosts/codex/codex-model-request.js';
import { InHostConfiguration, modelConfigurationSchema, type ConfigurationSession } from '../config/config-in-host.js';
import {configurationText} from '../config/config-text.js';
import { claudeBackground } from '../hosts/claude/claude-capability.js';
import { claudeChild, claudeChildGeneration, claudeHandoffTarget, childCall, childHandoff, findClaudeChild, waitForClaudeNative, recordClaudeForeground, stopClaudeChild } from '../hosts/claude/claude-child.js';
import {prepareWindowScope} from '../hosts/takeover-window.js';
import {detachedModToken} from './recovery/mod-detached.js';
import { generationFormat, probeProcesses, processProbeStatus, processAncestryStatus, codexProcessIdentity, processIdentity } from '../process/process.js';
import { controlCommandStarts } from '../process/contained-command.js';
import {BrokerTraffic} from './health/broker-traffic.js';
import {BrokerPerf,ipcOperation} from './health/broker-perf.js';
import { ownedProcessState } from '../process/process-stop.js';
import { WindowsIdentitySession } from '../process/windows/windows-identity-session.js';
import { windowsIdentitySession } from '../process/windows/windows-hook-identity.js';
import {HookIdentityChecks,hookRecoveryHeld,unverifiedHookOutput} from './health/hook-identity.js';
import { hook as executeHook,type HookExecution } from '../integration/hooks/hook-control.js';
import {CLAUDE_MOD_END_METHOD,CLAUDE_SESSION_END_METHOD} from '../integration/hooks/hook-client.js';
import {codexHookContextBudget,disabledHookPrompt,hookControlPrompt,hookGuardTimeout} from '../integration/hooks/hook-output.js';
import {registeredNeutralRules} from '../shared/member-rule-capability.js';
import {claudeIdentity,claudePosixHookHost} from '../hosts/claude/identity.js';
import {CLAUDE_MOD_END_REQUEST_MS,hookBudget,hookDeadline,remainingTime} from '../shared/time-budget.js';
import {DeliveryHealth,isRoomHealthNotice,isStaleDeliveryNotice,roomManualCopyResolved,type RetainedNoticeAttempts} from './health/delivery.js';
import {roomNoticeScope,runtimeNoticeText,type DeliveryCounts,type RuntimeAvailability,type RuntimeNotice} from './health/contracts.js';
import { readCodexThread } from '../hosts/codex/codex-evidence.js';
import { codexThreadIdle } from '../hosts/codex/codex-thread-state.js';
import { RuntimeIncidents } from './health/runtime-incidents.js';
import { SKIPPED } from './fault-boundary.js';
import { CommunicationTips } from './delivery/communication-tips.js';
import { IdleNotices } from './health/idle-notices.js';
import { PairAnomalies,hookPairIssues,type IntegrationEvidence } from './pairing/pair-anomalies.js';
import { manualReloadAdvice } from '../integration/mod/mod-capabilities.js';
import { ModOperations } from './mod-operations.js';
import { syncClaudeModCache } from '../install/claude-mod-sync.js';
import { reloadBlockerLabel, RELOAD_BLOCKERS } from '../integration/mod/mod-reload.js';
import { MOD_REVISION } from '../mod-revision.js';
import {ownedProcesses,ownedRecordMatchesGeneration,predatesLinuxBoot} from '../process/owned-processes.js';
import { nativeOwnership, nativeOwnershipRecords } from '../process/owned-native.js';
import { migrateLegacyOwnership } from '../process/legacy-owned.js';
import { processOwnershipSummary } from '../process/process-audit.js';
import { retireUnconfirmedContainers } from '../process/process-cleanup.js';
import { pruneDeadProcessRecords } from '../process/process-records.js';
import { claudeRecoveryBoundary, claudeRecoveryWorkChanged, hookContextMatches, registrationWindow, windowKey } from '../integration/hooks/session-bindings.js';
import { preSubmitError } from '../storage/storage-errors.js';
import { contextNotice } from './health/context-notices.js';
import type { TargetSelector } from './pairing/admin-target.js';
import {runtimeFor,localCodexEndpoint,saveManagedRuntime,reconcileManagedRuntimeConflicts,managedRuntimes,observedRuntimeDuplicates,withRuntimeObservation} from '../hosts/managed-runtimes.js';
import {assertBrokerOwner} from './broker-owner.js';
import {boundCodexRuntime,planDuplicateCodexRetirement,referencesCodexDuplicate} from './recovery/duplicate-codex-runtime.js';
import {supportsDuplicateCodexKeeper,supportsDuplicateCodexStop} from '../hosts/codex/codex-duplicate-retirement.js';
import {commitCodexLaunchProof} from './recovery/codex-launch-proof.js';
import {completeRestartProfile} from '../hosts/codex/codex-restart-profile.js';
import { Recovery } from './recovery/recovery.js';
import {RoomCoordinator,resolveRoomMember,roomRequestFingerprint,type RoomCoordinatorPorts,type RoomMemberFactChange,type RoomRosterChange,type RoomSendRequest} from './rooms/coordinator.js';
import {currentMemberEndpoint,memberToolName,observedMemberFacts,observeRoomMember} from './rooms/member-facts.js';
import {currentRetryText,isRetryPickup,retryRoom} from './rooms/retry.js';
import {roomOutboundStatus,type RoomOutboundReason} from './rooms/outbound-status.js';
import {currentUserMembership,nativeRequestOrigin,nativeRequestReattaching,observedUserOrigin,questionPresentationSurface,sameUserOrigin,type NativeRoomUser} from './rooms/native-user.js';
import {plainClaudeQuestion,supportsQuestionForm,type NativeUserDecision,type UserWindowOrigin} from '../shared/native-user.js';
import {RoomServices} from './rooms/services.js';
import {AgyForeground,AgyForegroundBindings} from './rooms/agy-foreground.js';
import {agyForegroundWait} from './rooms/agy-foreground-turn.js';
import {agyClosurePatrol,replayClosedAgyGenerations} from './rooms/agy-closure.js';
import {resolveRoomReceiptByToken,roomReceiptMembership} from './rooms/batch-receipt.js';
import {claudeRefusalId,claudeRefusalResolved,observeClaudeRoomReceipt} from './rooms/claude-receipt.js';
import {roomApprovalPolicy,roomClaudeApprovalStatus,sweepRoomClaudeApprovals} from './rooms/claude-approval.js';
import {RoomFormationService} from './rooms/formation-service.js';
import {AgyTypedPrompts} from './rooms/agy-typed-prompts.js';
import {AGY_TYPED_PROOF} from './rooms/agy-typed-formation.js';
import {RoomFormationHosts} from './rooms/formation-hosts.js';
import {hostEnabled,hostOffResult,requireHostEnabled} from '../config/host-enabled.js';
import {RoomEngineAdmission} from './rooms/engine-admission.js';
import type {MemberRulesComposer} from './rooms/instructions.js';
import {roomImageSelection} from './rooms/images.js';
import type {CooperationMembership,Room,RoomAttachment,RoomDelivery,RoomMessage} from '../shared/room-model.js';
import {IMAGE_LIMITS} from '../media/contracts.js';
import {isPassiveRoomCopy,roomWakeWork} from './rooms/wake-policy.js';
import {RoomWakeAdmission,type RoomWakeGrant} from './rooms/wake-admission.js';
import {modelRoomHistory,receivedRoomMessage,roomAlias,roomHeader,roomMemberName,roomPresentation} from './rooms/presentation.js';
import {formatPendingHintLine,roomPendingProjection,scopedRoomPendingProjection,type PendingInboxProjection} from './rooms/pending-projection.js';
import {catchUpCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {codexMessageReadTool,codexToolOutputReceipts} from '../hosts/codex/codex-history.js';
import {resolvePairMessageId,resolveRoomMessageId,resolveVisibleRoomMessageId,shortRoomMessageId} from './rooms/message-ids.js';
import {SHORT_MESSAGE_ID_MIN,ambiguousMessageError} from '../shared/message-ids.js';
import {agyRecoveryBlockedNotice,claudeInboxRefusedNotice,deliveryHeldNotice,historyUnavailableDelivery,memberJoinedText,memberOpenCommand,nativeDecisionEnded,nativeRequestNotice,nativeRequestWithdrawal,roomReplyHint,roomSendResult} from '../integration/room-copy.js';
import {modelRoomError,pairOnlyRoomError} from '../integration/mcp/room-error.js';
import {TopicRelease} from './rooms/topic-release.js';
import {claudeSessionEndSchema,imageCaptureSchema,roomReceiptSchema,roomReadSchema,roomSendSchema} from './requests/contracts.js';
import { installedCacheStatus } from '../install/installation.js';
import {AgyPluginSync} from '../install/agy-plugin-sync.js';
import { registerPendingCodex } from './pending-windows.js';
import { WindowRecovery,continuationRepairText,type RelationshipOperation,type WindowRegistrationOptions } from './recovery/window-recovery.js';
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
import { CodexWakeSignals, CODEX_WAKE_RETRY_MS, codexWakeScope, wakeReservationKey } from '../hosts/codex/codex-wake.js';
import { readMessages, readMessagesSchema } from './delivery/message-history.js';
import { nativeInboundSchema, nativeDecisionSchema, modReceiverSchema,nativeProfileEffort,claudeTurnStopSchema,claudeTurnCompletedSchema,claudeHumanPromptSchema,claudeSdkPromptSchema,modContextRecoverySchema } from '../integration/mod/mod-protocol.js';
import { DeletedSessions, sessionPresence } from './deleted-sessions.js';
import {DeletionCandidate} from './rooms/deleted-session-native.js';
import {roomDeletionHeld,roomDeletionStage} from './rooms/deleted-session-state.js';
import {isHistoryUnavailable} from '../hosts/launch-failure.js';
import { nativeAutoModeSchema, observeClaudeAuto, claudeAutoHolds } from '../hosts/claude/claude-auto-mode.js';
import {recordContextHold,physicalHold} from '../storage/claude-resume-state.js';
import {ClaudeInbound,inboundAdmission,inboundWarning} from '../hosts/claude/claude-inbound.js';
import { CodexHookTrust, hookApprovalRequired, hookTrustReader, nativeHookErrorShape, nativeHookFailure } from '../hosts/codex/codex-hook-trust.js';
import {configHomeKey,hookOpenRestartNotice} from '../hosts/codex/codex-hook-text.js';
import {recordMcpCleanup} from './health/mcp-cleanup.js';
import type {McpCleanupReceipt} from '../process/posix/mcp-groups.js';
import {CodexHooks} from './lifecycle/codex-hooks.js';
import {CodexRefreshDelivery,priorWakeScope,type PriorWakeProof} from './lifecycle/codex-refresh-delivery.js';
import {restartCodexClient} from '../hosts/codex/codex-restart-client.js';
import { CodexDaemons, daemonPermission } from '../hosts/codex/codex-daemon.js';
import { CodexDirectDelivery, uncertainContinuation } from '../hosts/codex/codex-direct.js';
import { matchesPairCall, pairCallId } from '../hosts/codex/pair-call.js';
import { noticeSignal } from './health/notice-policy.js';
import { disabledMember, memberEnabled, memberOffResultFor, requireMemberEnabled, writeMemberControls } from './member-control.js';
import { ManagedRecovery, claudeRecoveryWait, currentRecoveryScope, recoverPartnerSchema, recoveryPrecondition } from './recovery/managed-recovery.js';
import {consumeRecycleFeedback,pruneRecycleFeedback,recycleFeedback} from '../storage/recycle-feedback.js';
import {publicRecycleIncident,recycleFeedbackView,recycleFeedbackWindow} from './recovery/codex-recycle-feedback.js';
import {requireRestartProcess,terminalOriginSchema} from '../hosts/user-origin.js';
import { ConfigurationReload } from '../config/config-reload.js';
import {clearImplicitPartner,implicitPartner,implicitPartnerPending,implicitPartnerWork} from './pairing/implicit-partner.js';
import {explicitPairChoiceKey,implicitPartnerKey,implicitPartnerMayHaveStarted} from '../storage/settings.js';
import {detachedFormationLaunch,formationLaunchPending,recheckFormationCreation,sourcePermission} from './rooms/formation-activation.js';
import { observedCodexTakeoverWindow, Takeovers, type Takeover } from './recovery/takeover.js';
import {originalHolders,takeoverMembershipMatches} from './recovery/takeover-custody.js';
import {TakeoverPermissions} from './recovery/takeover-permission.js';
import {outdatedWindowLauncher} from './recovery/window-launcher.js';
import {takeoverRestoreUnavailable} from '../hosts/codex/codex-takeover-permission.js';
import {takeoverPermissionStatus} from './recovery/takeover-permission-copy.js';
import type {TakeoverPermissionEvidence} from '../hosts/takeover-permission.js';
import { ProviderRecovery } from './recovery/provider-recovery.js';
import {codexProviderScope,observeRoomCodexProvider,roomProviderStatus,saveProviderBudget} from './recovery/room-provider.js';
import { captureLegacyTakeovers } from './recovery/legacy-takeover.js';
import {assertedTakeover,hostingRecord,hostingGate,hostingStatus,writeHosting,closeHostedWindow,SessionTransfers} from './recovery/session-hosting.js';
import {CodexSubscriptionChecks} from './lifecycle/codex-subscriptions.js';
import {CodexIdentities,IdentityDeliveryHold,identityHold,type IdentityProbe} from './lifecycle/codex-identity.js';
import {CodexIdentityConsent,type IdentityGrant} from './lifecycle/codex-identity-consent.js';
import {CodexDeliveryGate} from './delivery/codex-delivery-gate.js';
import {DeliveryOnsets} from './delivery/delivery-onset.js';
import {ProviderPauseRuntime} from './health/provider-pause-runtime.js';
import {isGroupHealthWake} from './health/group-health-notices.js';
import {busyReplyResolved,busyReplyView} from './health/room-busy.js';
import {refreshHealth} from './health/refresh.js';
import {TAKEOVER_VERIFY_STEPS} from './delivery/codex-delivery-hold-text.js';
import { readSessionProfile, sessionFile } from '../hosts/codex/codex-session-profile.js';
import { stopCodexRuntime } from '../hosts/codex/codex-restart.js';
import { timeCodexRestart, traceCodexRestartHeld, traceCodexRestartReplacement, traceCodexRestartTarget, withCodexRestartTiming } from '../hosts/codex/codex-restart-timing.js';
import { CodexForegroundWindows, matchingCodexForegroundWindows, type CodexForegroundWindow } from '../hosts/codex/codex-foreground.js';
import type {CustodyAcquisition,CustodySeal,ParkedCustody} from './broker-custody.js';
import {currentUpgradeRetry,upgradeNotice} from '../ipc/broker-upgrade-retry.js';
import {UpgradeFence,UPGRADE_HOLD_MS,upgradeEvidence,verifiedUpgrade} from './upgrade-fence.js';
import {NativeControls} from '../hosts/native-controls.js';
import {startupReservationNoticeObserver} from './broker-startup.js';

const RECEIVE_BATCH_BYTES=1024*1024;

const HANDOFF_SETTLE_MS=500;
const deliveryNoticePickup=(store:Store,peer:Peer)=>`nxbridge pickup notice: outgoing delivery status pending -> ${peer.host==='codex'?codexNamespace(currentMemberEndpoint(store,peer))+'.':''}receive_messages()`;
const CLAUDE_START_DISPLAY_MS=120_000;

const sameHookHome=(a?:string,b?:string)=>a===b||!!a&&!!b&&sameDirectory(a,b);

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

interface ModSendScope {membership:CooperationMembership;feedbackUntil:number}
interface StatusReads {
  child(id:string):ReturnType<typeof claudeChild>;
  endpoint:BrokerHealthCoordinator['statusEndpoint'];
  member(peer:Peer):ReturnType<typeof observeRoomMember>;
  refresh:BrokerLifecycleCoordinator['modRefreshStatus'];
}
const sendRosterChanged=()=>preSubmitError(new BridgeError('room_membership_changed',
  '发送期间协作成员已改变，消息未发送。请核对最新成员后再发。'),'send.preflight','prepare');
function checkSendMembership(before:CooperationMembership|undefined,now:CooperationMembership|undefined):void{

  if(before?.kind!==now?.kind||before?.id!==now?.id||before?.membershipId!==now?.membershipId)throw sendRosterChanged();
}
interface DispatchContext {connected?:()=>boolean;connection?:object;modSend?:ModSendScope;hookDeadline?:number;codexHookScope?:string}
type CodexSender=Pick<Endpoint,'runtimeId'|'pid'|'procStart'|'native'|'generationFormat'>&Partial<Endpoint>&{bootId?:string};

function registrationGuard(context?:DispatchContext){
  const connected=context?.connected;
  if(connected)return()=>{if(!connected())throw new RegistrationRace('disconnected','MCP 连接已关闭，未继续登记。');};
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

interface SdkQuestionTurn {turnSeq:number;turnFloor:number;turnScope:string}
interface QuestionHumanTurn {origin:UserWindowOrigin;turnId:string;at:number;sdk?:SdkQuestionTurn}

export class Broker {
  private readonly traffic=new BrokerTraffic();
  private readonly perf=new BrokerPerf();
  private readonly agyPluginSync?:AgyPluginSync;
  private roomServices?:RoomServices;
  private upgradeFence?:UpgradeFence;
  private agyForeground?:AgyForeground;
  private agyPrompts?:AgyTypedPrompts;
  private roomFormation?:RoomFormationService;
  private formationHosts?:RoomFormationHosts;
  private readonly claudeMcpAuthority=new ClaudeMcpAuthority();
  private readonly memberLifecycle:BrokerLifecycleCoordinator;
  readonly profiles:PartnerProfiles;
  private readonly profileCoordination:PartnerProfileCoordination;
  private readonly frozenProfiles=new FrozenProfileObservation();
  private readonly claudeReplacements:ClaudeReplacements;
  private readonly takeoverPermissions:TakeoverPermissions;
  readonly questions:Questions;
  readonly references:References;
  readonly subagentCompletions:SubagentCompletions;
  readonly turnEnds:TurnEndCoordinator;
  private readonly roomWakeAdmission:RoomWakeAdmission;
  private readonly turnEndEvidence=new TurnEndEvidence();
  readonly recovery:Recovery;
  roomCoordinator?:RoomCoordinator;
  private topicRelease?:TopicRelease;
  private roomRuntime?:{pump?:(pending:ReadonlySet<string>)=>Promise<void>;stop?:(releaseOwned:boolean)=>Promise<void>|void};
  readonly managedRecovery:ManagedRecovery;
  private takeovers:Takeovers;
  private transfers:SessionTransfers;
  private codexDelivery:CodexDeliveryGate;
  private readonly deliveryOnsets:DeliveryOnsets;
  readonly providerPauses:ProviderPauseRuntime;
  readonly communicationTips:CommunicationTips;
  readonly configuration:InHostConfiguration;
  private readonly configurationReload:ConfigurationReload;
  private configurationWindows=new Map<string,{epoch:string;pid:number;procStart:string}>();
  private timer?:NodeJS.Timeout;
  private pumping?:Promise<void>;

  private pumpRequested?:Set<string>|null;
  private readonly deliveryWakes=new Set<string>();
  private readonly resumingClaudeDelivery=new Set<string>();
  private stopped=false;
  private handoff:'room_draining'|'draining'|'sealed'|undefined;
  private acquiring?:CustodyAcquisition;
  private deferredAcquisition?:(()=>void)[];
  private readonly claudePreflights=new Map<string,PairClaim>();
  private readonly nativeControls=new NativeControls(()=>{
    if(!this.stopped&&!this.handoff)this.upgradeFence?.nativeIdle();
  });
  private startupActive=false;
  private startupServing=false;
  private startupCatchups=new Map<string,Promise<void>>();
  private restoringRoutes=new Set<string>();
  private startupSubscriptions=new Map<string,{sessionId:Peer['sessionId'];endpoint:Endpoint;recheck?:{since:number;membership:CooperationMembership}}>();
  private duplicateRetirement?:Promise<boolean>;
  private readonly startupRoutes=new StartupRoutes(id=>{
    if(this.stopped)return;
    this.store.event('broker.route.recovery_pending',{memberId:id});
    queueMicrotask(()=>void this.pump());
  });
  private scheduling=false;
  private admitted=0;
  private questionWaits=0;
  private engineAdmission?:RoomEngineAdmission;
  private detachObservers:(()=>void)[]=[];
  private readonly codexSubscriptionChecks:CodexSubscriptionChecks;
  private codexObservationChecks=new Map<string,Promise<void>>();
  private codexObservationRefresh=new Set<string>();
  private codexForeground:CodexForegroundWindows;
  private readonly codexTranscript:(peer:Peer,limitedDiscovery?:boolean)=>string|undefined;
  private readonly codexTranscriptDiscovery=new Map<string,{scope:string;at:number;file?:string;failed?:true}>();
  private readonly selectionResolver:SelectionResolver;
  private pairChanges=0;
  private lifecycle=new Map<string,Promise<unknown>>();
  private changingMembers=new Map<string,{scope:string;count:number}>();
  private windowRecovery:WindowRecovery;
  private startupContinuingQuestions?:Set<string>;
  readonly deletedSessions:DeletedSessions;
  readonly daemons:CodexDaemons;
  private identities:CodexIdentities;
  private readonly identityConsent:CodexIdentityConsent;
  private wakeSignals:EmbeddedWakeSignals;
  private codexWake:CodexWakeSignals;
  private codexDirect:CodexDirectDelivery;
  private codexWakeWork=new Map<string,Promise<void|typeof SKIPPED>>();
  private restartRequests=new Set<string>();
  private lastReconcile=0;
  private lastMaintenance=0;
  private nextEmbeddedWindowCheck=0;
  private recordMaintenance?:Promise<void>;
  private maintenanceAbort=new AbortController();
  private reconciling=new Map<string,Promise<boolean>>();
  private reconcileOffline=new Map<string,{endpoint:Endpoint;sessionId:string|null;retryAt:number}>();
  readonly health=new TurnHealthTracker();
  readonly foregroundHealth:ForegroundHealth;
  private readonly codexInput:CodexInput;
  readonly deliveryHealth:DeliveryHealth;
  readonly claudeInbound:ClaudeInbound;
  readonly idleNotices:IdleNotices;
  readonly pairAnomalies:PairAnomalies;
  private readonly modOperations:ModOperations;
  private hookTrust:CodexHookTrust;
  private codexHooks:CodexHooks;
  private hookChecks=new Map<string,Promise<void>>();
  private readonly serviceIdentity?:WindowsIdentitySession;
  private hookIdentity?:WindowsIdentitySession;
  private readonly hookIdentityChecks=new HookIdentityChecks();
  private readonly hookFailureTimes=new Map<string,number>();
  private hookReceipts=new Map<string,{ack:()=>Promise<void>;timer:NodeJS.Timeout}>();
  readonly incidents:RuntimeIncidents;
  private readonly modReads:ModReadServer;
  private readonly runtimeHealth:BrokerHealthCoordinator;
  private readonly turnStatuses:CodexTurnStatuses;
  private readonly turnRecovery:CodexTurnRecovery;
  private providerRetries=new Map<string,Record<string,unknown>>();
  private providerRecovery:ProviderRecovery;
  private captureLaunch=captureUserLaunch;
  private launchPreferences?:Readonly<Partial<Record<Host,string>>>;
  private noticeStartupReservation?:boolean;
  private readonly observeStartupReservationNotice:()=>boolean;
  constructor(readonly store:Store,readonly config:BridgeConfig,readonly adapters:Adapters,readonly home:string,readonly origin?:ServiceOrigin,readonly runtime?:{entry:string;generation:string;buildId?:string;windowsIndependent?:boolean},readonly resources?:ResourceHealth,configurationReload=new ConfigurationReload(home),private readonly handoffInProgress=()=>false){
    this.identityConsent=new CodexIdentityConsent(store,home,{
      observe:(peer,endpoint)=>this.memberLifecycle.observeCodexRoute(peer,endpoint),
      delivery:()=>this.refreshDelivery(),
      guard:(peer,endpoint)=>{
        const membership=store.cooperationFor(peer.id),pair=store.pairFor(peer.id);
        if(!membership||membership.paused||pair&&!this.enabled(pair.claude)||!this.codexHookAutoRefresh()||
          !codexOpenRestartEligible(peer)||this.memberLifecycle.isRetiring(peer.id)||this.memberLifecycle.isRestartChecking(peer.id)||
          this.codexHooks.deliveryHold(peer.id)||this.store.bindings.current(peer.id)||hostingGate(this.store,peer))return;
        this.restartGuard(peer,endpoint,pair,false,undefined,{membership,identityMigration:true});
        const trust=this.hookTrust.snapshot(this.codexHooks.guardEnvironment(peer,endpoint),peer.cwd);
        if(trust.trust==='trusted')return trust;
      },
      notify:(id,ids,requestId)=>{
        if(this.enabled(id))this.enqueueRoomNotice(id,'identity-unconfirmed:'+requestId,
          'User accepted unconfirmed work while reconnecting Codex. Processing unconfirmed for '+ids.join(', ')+'. Do not resend.','delivery_terminal');
      },
    });
    this.identities=new CodexIdentities(store,(peer,endpoint,member)=>this.memberLifecycle.observeCodexRoute(peer,endpoint,member),this.identityConsent);
    adapters.codex.nativeControls=adapters.claude.nativeControls=this.nativeControls;
    this.turnStatuses=new CodexTurnStatuses(store);
    this.serviceIdentity=windowsIdentitySession(home);
    if(runtime?.buildId)this.agyPluginSync=new AgyPluginSync(home,runtime.buildId,config);
    this.hookIdentity=this.serviceIdentity;
    this.providerPauses=new ProviderPauseRuntime(store,address=>adapters.codex.connect(address),()=>queueMicrotask(()=>void this.pump()));
    this.selectionResolver=new SelectionResolver(store,config,{actor:(...args)=>this.actor(...args),syncPendingWindows:(...args)=>this.syncPendingWindows(...args),probeRuntime:(...args)=>this.runtimeHealth.probeRuntime(...args),sendWithHealth:(...args)=>this.sendWithHealth(...args),applySelection:(...args)=>this.applySelection(...args),retireImplicitPartner:(...args)=>this.retireImplicitPartner(...args),
      reconcileCreation:(peer,authorize)=>this.memberLifecycle.reconcileUnregisteredCreation(peer,'continue',authorize),
      admitDraft:(peer,actor,selection)=>{if(!this.store.cooperationFor(peer.id))this.requireLegacyAdmission([peer],actor,selection);}});
    this.profileCoordination=new PartnerProfileCoordination({store,config,adapters,home},{
      sealed:()=>this.stopped||this.handoff==='sealed',
      paused:()=>this.producersPaused,
      nativeIdle:(id,profileOwner)=>this.roomServices?.agy.profileReady(id,profileOwner)??false,
      claudeInboxHeld:id=>inboxWrites(store).held(id,store.endpoint(id)),
      resumeClaudeDelivery:id=>this.background('profile_delivery:'+id,async()=>{
        if(store.cooperationFor(id)?.kind==='room'){
          await this.roomServices?.runtime.routeReady(id,()=>!this.producersPaused);
          return;
        }

        if(this.resumingClaudeDelivery.has(id))return;
        this.resumingClaudeDelivery.add(id);
        try{await this.pump(new Set([id]));}finally{this.resumingClaudeDelivery.delete(id);}
      }),
      permissionHeld:id=>this.takeoverPermissions.blocksControl(id),
      applied:peer=>{if(peer.host==='agy')this.roomServices?.agy.launchInputsChanged();},
      lifecycle:id=>({stopped:this.stopped,enabled:this.enabled(id),preparing:this.nativeTargetBlocked(id)||this.memberLifecycle.isPreparing(id),restarting:this.memberLifecycle.isRestarting(id)||this.memberLifecycle.isRestartChecking(id),retiring:this.memberLifecycle.isRetiring(id),takingOver:!!this.takeovers.get(id)}),
      beginChange:id=>this.memberLifecycle.beginProfileChange(id),
      pump:()=>this.pump(),
    });
    this.profiles=this.profileCoordination.profiles;
    this.incidents=new RuntimeIncidents(store);
    this.codexForeground=new CodexForegroundWindows(store,window=>this.endCodexForeground(window));
    this.codexSubscriptionChecks=new CodexSubscriptionChecks(store,home,adapters.codex,{
      blocked:id=>this.stopped||!!this.takeovers.get(id)||this.takeoverPermissions.blocksControl(id)||
        this.memberLifecycle.isPreparing(id)||this.memberLifecycle.isRestarting(id)||this.memberLifecycle.isRetiring(id),
      pending:(peer,endpoint,selector)=>this.subscriptionWork(peer,endpoint,selector),
    });
    this.windowRecovery=new WindowRecovery(store,probeProcesses,async (peer,guard)=>{
      const endpoint=this.store.endpoint(peer.id);if(peer.host!=='codex'||!endpoint)return;
      await this.adapters.codex.release(peer,endpoint,guard);guard();this.store.deactivate(peer.id,endpoint.epoch);
    },peer=>this.memberLifecycle.nativeSessionState(peer),async(input,guard)=>
      await managedCodexRegistration(store,this.home,input,(runtime,id)=>this.adapters.codex.inspectThread(runtime,id),guard)??
      await this.rejoinClaude(input,guard));
    this.daemons=new CodexDaemons(store,config,home,(input,guard)=>this.register(input,{daemonForkParent:input.endpoint.daemon?.forkedFromId,afterReturn:guard}));
    this.wakeSignals=new EmbeddedWakeSignals(store);
    this.codexWake=new CodexWakeSignals(store);
    this.subagentCompletions=new SubagentCompletions(store,(peer,endpoint)=>{
      const runtime=runtimeFor(this.home,{id:endpoint.runtimeId,peerId:peer.id,endpoint:endpoint.address})?.value;
      if(runtime?.kind==='owned'&&runtime.sessionId===peer.sessionId&&runtime.pid===endpoint.pid&&runtime.procStart===endpoint.procStart&&
        runtime.sessionVerification?.sessionId===peer.sessionId)return runtime.sessionVerification?.restartSourceId;
    },this.codexWake);
    this.codexDirect=new CodexDirectDelivery(store,{
      injectionState:(peer,endpoint,options)=>this.codexDeliveryTransport(endpoint).injectionState(peer,endpoint,options),
      inject:(peer,endpoint,callId,output,authorize)=>this.codexDeliveryTransport(endpoint).inject(peer,endpoint,callId,output,authorize),
      continueInjected:async(peer,endpoint,cause,authorize)=>{
        const id=this.subagentCompletions.reserve(peer,'native_existing');
        if(!id)throw new DeliveryError('wake_coalesced','父会话已有待消费的唤醒。');
        try{const turn=await this.codexDeliveryTransport(endpoint).continueInjected(peer,endpoint,cause,authorize);this.subagentCompletions.outcome(peer,id,'submitted',turn);return turn;}

        catch(error){this.subagentCompletions.outcome(peer,id,'not_submitted');throw error;}
      }
    });
    this.foregroundHealth=new ForegroundHealth(store);
    this.codexInput=new CodexInput(store,{
      active:id=>!this.producersPaused&&this.enabled(id),
      patrol:()=>this.runtimeHealth.patrolReads,
      recovery:id=>this.managedRecovery.get(id),
      health:(peer,endpoint)=>endpoint.mode==='app-server'?this.health.get(endpoint.address,peer.sessionId!):this.foregroundHealth.get(peer,endpoint),
      resumed:peer=>this.daemons.nativeInteraction(peer),cancelled:id=>this.questions.cancelPeer(id),
    });
    this.questions=new Questions(store,config);
    this.recovery=new Recovery(store,(roomId,viewer)=>this.roomServices?.agy.status(roomId,viewer)?.status_text?.en,
      (roomId,host)=>this.roomCoordinator?.memberViews(roomId,host),this.questions);
    this.managedRecovery=new ManagedRecovery(store);
    this.providerRecovery=new ProviderRecovery(store);
    this.takeovers=new Takeovers(store,probeProcesses,undefined,undefined,undefined,undefined,home);
    store.windowAcquisitionError=id=>{
      const lease=this.takeovers.get(id);
      if(lease&&!store.cooperationFor(id))return this.takeovers.detached.refusal(lease);
    };
    store.acquireWindow=(id,operation)=>this.takeovers.detached.consume(id,operation);
    store.windowIdentityChanged=id=>this.takeovers.detached.identityChanged(id);
    this.windowRecovery.acquireSwitch=(id,register)=>this.takeovers.detached.acquire([id],register,undefined,'switch');
    store.archivedWindowConflict=(id,sessionId,home)=>hasDetachedConflict(store,id,sessionId,home);
    this.takeovers.detached.onResult((request,noticeId,outcome,needsQuiet,previous)=>{
      if(!currentJoinRequest(store,request))return;

      if(previous){
        let pending=false;
        this.deliveryHealth.cancelWhere(request.roomId,request.peerId,notice=>{
          if(notice.id!==previous)return false;
          pending=true;return true;
        });
        if(!pending)return;
      }
      const action=outcome==='ready'?'Retry only the same explicit join if it is still requested.':
        outcome==='active'?'Window activity detected. Do not retry until the user closes it.':'The previous confirmation is no longer valid.';
      this.enqueueRoomNotice(request.peerId,noticeId,
        'Previous join of '+request.target+' to this room was refused. '+action,'detached_join',true,
        {detachedJoin:{target:request.target,revision:request.revision,needsQuiet}});
    });
    this.takeovers.profiles=this.profiles;
    const candidate=new DeletionCandidate(store,home,adapters,()=>this.memberLifecycle);
    this.deletedSessions=new DeletedSessions(store,config,{
      home,
      room:{
        enabled:id=>this.enabled(id),profile:this.profiles,
        blocked:peer=>this.producersPaused||this.startupBlocked(peer.id)||this.changingMembers.has(peer.id)||
          this.memberLifecycle.isPreparing(peer.id)||this.memberLifecycle.isRestartChecking(peer.id)||this.memberLifecycle.isRestarting(peer.id)||
          this.memberLifecycle.isRetiring(peer.id)||!!this.memberLifecycle.modRefreshWork(peer.id)||this.takeoverPermissions.holdsDelivery(peer.id)||
          !!this.takeovers.get(peer.id)||!!store.setting('managedSessionConflict:'+peer.id)||!!store.setting('claudeReplacement:'+peer.id)||
          !!physicalHold(store,peer)||this.managedRecovery.get(peer.id)?.state==='recovering'&&this.managedRecovery.get(peer.id)?.sessionId===peer.sessionId,
        occupied:peer=>!!this.roomServices?.nativeUser.involves(peer.id)||this.modOperations.blocksDelivery(peer)||
          this.subagentCompletions.pending(peer)||this.subagentCompletions.running(peer),
        investigation:peer=>{
          const incident=this.managedRecovery.get(peer.id),member=store.cooperationFor(peer.id);
          return isHistoryUnavailable(peer.launchFailure?.code)||incident?.state==='blocked'&&incident.sessionId===peer.sessionId&&
            incident.pairId===member?.id&&incident.membershipId===member.membershipId&&incident.groupKind==='room'&&isHistoryUnavailable(incident.preconditionCode);
        },
        prepare:(peer,stagedMember)=>{
          this.requireIndependentBackground();
          return this.memberLifecycle.prepare(peer,{stagedMember});
        },
        reconcile:(peer,guard)=>this.memberLifecycle.reconcileUnregisteredCreation(peer,'continue',guard),
        verify:(stage,guard)=>candidate.verify(stage,guard),valid:stage=>candidate.valid(stage),
        retire:id=>{this.memberLifecycle.queueRetirements([id],true);},
        retiring:id=>!!this.memberLifecycle.retirements()[id]||this.memberLifecycle.isRetiring(id),
        swap:(room,revision,old,next)=>this.requireRooms().replaceMember(room,revision,old,next),
        notify:(id,key,message,subjectId)=>this.enqueueRoomNotice(id,key,message,'member_facts',false,{subjectId}),
      },
      patrolReads:()=>this.runtimeHealth.patrolReads,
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
    this.transfers=new SessionTransfers(store,config,home,{agy:adapters.agy,hostingStatus:peer=>this.hostingStatus(peer),holder:peer=>this.memberLifecycle.nativeSessionState(peer),loaded:(peer,endpoint)=>adapters.codex.sessionState(peer,endpoint),daemon:async(peer,runtime)=>{
      const configHome=hostingRecord(store,peer)?.configHome;if(!configHome)return'unknown';
      try{const connection=await this.daemons.scan(configHome,runtime,true);return connection?connection.threads.some(thread=>thread.id===peer.sessionId)?'alive':'dead':'unknown';}catch{return'unknown';}
    },inspect:(runtime,id)=>adapters.codex.inspectThread(runtime,id),cleanup:async(peer,address,guard)=>{const note=await adapters.codex.releaseRuntime([],address,[{...peer,owner:'nxbridge'}],{guard});if(note)throw new BridgeError('holder_unknown',note);},prepare:async peer=>{const membership=store.cooperationFor(peer.id);await this.memberLifecycle.prepare(peer,{},membership?.kind==='room'?membership:undefined);},enabled:peer=>{this.requireEnabled(peer);this.memberLifecycle.codexRecycle.requireUnfenced(peer.id);},stop:async(peer,endpoint,guard)=>{
      const epoch=this.nativeControls.epoch;
      const rpc=await adapters.codex.connect(endpoint.address),deadline=Date.now()+15000;
      while(true){const result=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});if(result.thread?.id!==peer.sessionId)throw new BridgeError('session_changed','原生线程已改变。');const status=result.thread.status;
        if(status?.activeFlags?.some((flag:string)=>/approval|input/i.test(flag)))throw new BridgeError('pending_approval','请先 nxbridge open codex 打开原会话并处理审批，再释放后台。');
        if(['idle','notLoaded'].includes(status?.type))break;if(Date.now()>=deadline)throw new BridgeError('native_work_pending','原生任务仍在运行，未停止后台；请等待完成后重试。');await delay(100);
      }
      await this.reconcile(peer.id);guard();
      let finish:(()=>void)|undefined;
      const verify=()=>{
        if(!finish)this.requireNativeTarget(peer,epoch);
        guard();
      };
      try{
        await stopCodexRuntime({peer,endpoint,home,connect:address=>adapters.codex.connect(address),guard:verify,
          profileReadGuard:verify,claimStop:()=>{verify();finish??=this.nativeControls.begin({memberId:peer.id,operation:'stop'},epoch);},
          onStopped:()=>this.retireCodexRuntime(endpoint)});
      }finally{finish?.();}
    },retirePermissions:id=>this.takeoverPermissions.retire(id)});
    this.takeovers.agyBound=(peer,lease)=>this.transfers.releaseBoundAgy(peer,lease);
    this.takeovers.agyState=scope=>adapters.agy.previousProcessState(scope);
    this.takeovers.agyStopNotReceived=route=>adapters.agy.stopNotReceived?.(route)??Promise.resolve(false);
    store.applyRotation=rotation=>{this.questions.rotate(rotation,this.startupContinuingQuestions);this.recovery.rotated(rotation);};
    store.applyContextEnd=peerId=>this.questions.endContext(peerId);
    this.deliveryHealth=new DeliveryHealth(store,recipient=>this.nativeUserNoticeView(recipient),id=>{
      const peer=store.getPeer(id);
      return !!peer&&!!this.deletedSessions.availability.view(peer);
    });
    this.deliveryHealth.bindForegroundWindow(id=>{const peer=store.getPeer(id);return !peer||this.isForegroundOpen(peer);});
    this.takeoverPermissions=new TakeoverPermissions(store,this.deliveryHealth,{
      codex:{observe:(peer,original)=>adapters.codex.observeTakeoverPermission(peer,original),
        probe:(...args)=>adapters.codex.probeTakeoverPermission(...args),restore:(...args)=>adapters.codex.restoreTakeoverPermission(...args),
        probeGeneration:(...args)=>adapters.codex.takeoverProbeGeneration(...args),
        writerExited:(...args)=>adapters.codex.takeoverWriterExited(...args),
        unavailable:takeoverRestoreUnavailable,references:peer=>adapters.codex.takeoverPermissionReferences(peer)},
    },{
      active:id=>!!this.takeovers.get(id),
        available:(peer,opening,readOnly)=>{
        const endpoint=store.endpoint(peer.id);
          return (peer.state==='ready'||!!readOnly&&peer.state==='paused')&&!this.producersPaused&&!this.startupBlocked(peer.id)&&this.enabled(peer.id)&&!hostingGate(store,peer)
          &&!this.memberLifecycle.isPreparing(peer.id)&&(opening||!this.memberLifecycle.isRestarting(peer.id))&&!this.memberLifecycle.isRetiring(peer.id)
          &&!!endpoint&&!matchingCodexForegroundWindows(store,endpoint.address,peer.sessionId??undefined).length;
      },
      authorized:(peer,endpoint,room,requester)=>{
        const ids=room?.kind==='pair'?store.cooperationMembers(room.id):[peer.id,...(requester?[requester.id]:[])];
        return ids.every(id=>this.enabled(id)&&!store.bindings.current(id)?.transitioning&&!store.endpoint(id)?.pendingContext)
          &&!this.startupBlocked(peer.id)&&!this.memberLifecycle.isRetiring(peer.id)
          &&!matchingCodexForegroundWindows(store,endpoint.address,peer.sessionId??undefined).length;
      },
      roomScope:peer=>this.roomNoticeScope(peer),
      occupy:id=>this.memberLifecycle.beginRestart(id),stopped:()=>this.producersPaused,
    });
    this.takeovers.permissions=this.takeoverPermissions;
    this.takeovers.assertHistoryAvailable=id=>this.assertOpenHistory(id);
    this.takeovers.resumeClaude=(lease,peer)=>this.memberLifecycle.resumeClaudeChild(lease,peer);
    this.takeovers.codexIdle=(peer,endpoint,observe)=>adapters.codex.takeoverIdle(peer,endpoint,observe);
    this.takeovers.resumeBlocked=(peer,detached)=>{
      const {id}=peer;

      if(!detached&&this.memberLifecycle.retirements()[id]||this.roomServices?.runtime.delivering(id))return true;
      if(peer.host!=='codex')return false;
      const direct=this.codexDirect.status(id);
      return !!(this.codexDirect.inFlight(id)||direct?.attempts.length||direct?.continuation?.uncertain||
        this.codexWakeWork.has(id)||this.codexWake.inFlight(id)||this.codexWake.pending(id)?.attempts||this.subagentCompletions.hasOpenSubmission(peer));
    };
    this.takeovers.confirmationBlocked=peer=>this.producersPaused||this.startupBlocked(peer.id)||
      this.memberLifecycle.takeoverRestartBlocked(peer)||this.memberLifecycle.isPreparing(peer.id)||this.memberLifecycle.isRetiring(peer.id)||
      this.memberLifecycle.submittedLaunchPending(peer.id)||!!this.store.setting('managedSessionConflict:'+peer.id)||
      !!this.store.setting('managedRuntimeConflict:'+peer.id);
    adapters.codex.acceptedTakeoverPermission=id=>this.takeoverPermissions.accepted(id);
    this.codexTranscript=(peer,limitedDiscovery=false)=>{
      const endpoint=store.endpoint(peer.id),known=store.setting<{sessionId:string;file:string}>('codexTranscript:'+peer.id);
      const source=endpoint?.nativeSession?.transcriptPath??(known?.sessionId===peer.sessionId?known.file:undefined);
      if(source||!endpoint?.configHome||!peer.sessionId)return source;

      const scope=JSON.stringify([peer.sessionId,endpoint.epoch,endpoint.configHome]),now=Date.now(),previous=this.codexTranscriptDiscovery.get(peer.id);
      if(previous?.scope===scope&&(!previous.failed||limitedDiscovery)&&now>=previous.at&&now-previous.at<(limitedDiscovery?CODEX_WAKE_RETRY_MS:5000))return previous.file;
      let file:string|undefined;
      try{file=sessionFile(endpoint.configHome,peer.sessionId);}
      catch(error){
        if(!limitedDiscovery)throw error;
        this.codexTranscriptDiscovery.set(peer.id,{scope,at:now,failed:true});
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
    this.roomWakeAdmission=new RoomWakeAdmission(store,this.turnEnds.roomBudget,()=>this.config);
    const turnOrigin:NonNullable<CodexAdapter['turnOrigin']>=async(peer,cause,operation)=>{

      if(operation==='recovery')return this.turnEnds.origin(peer,cause);
      const room=store.cooperationFor(peer.id),endpoint=store.endpoint(peer.id);if(!room||!endpoint)return;
      const context=this.subagentCompletions.context(peer);
      const mark=await this.turnEnds.origin(peer,cause);
      if(room.kind==='pair'?!this.codexWakeAllowed(peer,endpoint,room.id):
        !context||context!==this.subagentCompletions.context(peer)||!this.subagentContextAllowed(peer,true))
        throw new DeliveryError('wake_unavailable','原生轮次准备期间成员资格或运行状态已改变。');
      return mark;
    };
    adapters.codex.turnOrigin=turnOrigin;this.daemons.turnOrigin=turnOrigin;
    store.onDeliveryObserved=(message,effect)=>{
      store.faults.sync('functional_delivery:'+message.to,()=>this.runtimeHealth.deliverySucceeded(message.pairId,message.to,effect));
    };
    this.claudeInbound=new ClaudeInbound(store,this.deliveryHealth);
    this.idleNotices=new IdleNotices(store,this.deliveryHealth);
    this.observeStartupReservationNotice=startupReservationNoticeObserver(home);
    this.pairAnomalies=new PairAnomalies(store,this.deliveryHealth,VERSION,resources,home,peer=>this.codexDelivery.hold(peer),peer=>hookPairIssues([
      ...this.codexHooks?.configNoticeIssues(peer.id)??[],...this.codexHooks?.runtimeIssues([peer.id])??[],
    ],()=>this.deferOutdatedServiceNotice(),()=>this.codexHooks.idleHintGeneration(peer,endpoint=>adapters.codex.hasSubscription(peer,endpoint)),()=>{
      const endpoint=this.roomHookEndpoint(peer.id);
      if(!endpoint)return;
      const wake=this.restartWakeCandidate(peer,endpoint);
      return wake&&this.codexHooks.waitingForWake(endpoint,wakeReservationKey(wake))?wake:undefined;
    }),this.providerPauses,peer=>!!this.memberLifecycle.modRefreshStatus(peer)?.status_text);
    this.modOperations=new ModOperations(store,this.pairAnomalies,this.deliveryHealth,{
      live:()=>!this.producersPaused&&!this.handoff&&!this.startupActive,
      enabled:id=>this.enabled(id),actor:actor=>this.actor(actor),
      restarting:peer=>this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isRetiring(peer.id)||
        this.memberLifecycle.isPreparing(peer.id)||this.startupBlocked(peer.id)||claudeAutoHolds(store,peer),
      refreshing:peer=>!!this.memberLifecycle.modRefreshWork(peer.id)||this.memberLifecycle.isRestartChecking(peer.id),
      compacted:(peer,id,at)=>this.communicationTips.cooperation.compacted(peer,id,at),
      wake:id=>this.wakeScheduledDelivery(id),
    });
    this.hookTrust=new CodexHookTrust(hookTrustReader(this.config,this.home,()=>this.maintenanceAbort.signal));
    this.references=new References(store);
    this.communicationTips=new CommunicationTips(store,{
      config:()=>this.config,blocked:peer=>assertedTakeover(store,peer.id)||hostingGate(store,peer)||providerBlocked(this.runtimeHealth.peerHealth(peer,'cooperation')),
      idle:peer=>{const pair=store.pairFor(peer.id);if(!pair)return;const other=store.peer(partnerOf(pair,peer.id)),episode=store.setting<{noticeId?:string}>('idleNotice:'+other.id);if(!episode?.noticeId)return;const notice=this.deliveryHealth.get(pair.id,peer.id,episode.noticeId);if(!notice||notice.admitted||notice.state!=='pending')return;return{id:notice.id,messageIds:notice.affectedMessageIds??store.seenSinceLastSendFacts(pair.id,other.id,store.bindings.current(other.id)?.activatedAt??pair.createdAt).map(m=>m.id)};},
      consumeIdle:(peer,id)=>{const pair=store.pairFor(peer.id);if(pair)this.deliveryHealth.outcome(pair.id,peer.id,id,'submitted');},
    });
    store.onRoomAccepted=message=>this.communicationTips.cooperation.roomContact(message);
    store.onRoomDelivery=(copy,previous,effect)=>{
      if(previous==='held')this.sweepRoomClaudeApprovals(copy.messageId);
      if(previous==='refused'&&store.getPeer(copy.peerId)?.host==='claude'){
        const message=store.rooms.message(copy.messageId);
        if(message)this.deliveryHealth.reconcileNotice(copy.roomId,message.senderId,claudeRefusalId(copy));
      }
      if(effect&&(copy.state==='contextObserved'||copy.state==='runtimeQueued'))
        store.faults.sync('functional_delivery:'+copy.peerId,()=>this.runtimeHealth.deliverySucceeded(copy.roomId,copy.peerId,effect));
      if(copy.state==='contextObserved'&&previous!=='contextObserved')this.communicationTips.cooperation.roomContact(copy);
    };
    store.onCooperationChange=ids=>{const affected=new Set<string>();for(const id of ids)store.faults.sync('cooperation_clock:'+id,()=>{
      this.identities.repair(id);
      this.identityConsent.repair(id);
      store.onDeliveryChange?.(id);
      store.onConditionChange?.(id);
      if(!store.cooperationFor(id))this.providerPauses.ledger.setMember(id,undefined);
      this.communicationTips.cooperation.changed(store.peer(id),affected);
    });};
    store.onPeerReady=peer=>{
      this.roomServices?.replyDuties.ready(peer);
      if(peer.host==='codex')this.recordCodexReady(peer);
    };
    this.configurationReload=configurationReload;this.configuration=new InHostConfiguration(home,Date.now,()=>this.configurationReload.apply(()=>this.applyConfiguration()),(name,data)=>this.store.event(name,data));
    const contextEnded=(peerId:string)=>{this.configuration.cancel(peerId);store.onCooperationChange?.([peerId]);};
    store.onRotation=rotation=>contextEnded(rotation.peerId);
    store.onPendingRoomExit=(peer,roomId,membershipId)=>{
      const members=store.cooperationMembers(roomId);
      this.roomCoordinator?.rosterChanged(store.rooms.room(roomId)!,[...members,peer.id],'leave');

      const name=roomMemberName(peer);
      const message=`nxbridge: ${name} left the room because its window opened a different Codex session than the one picked. That session did not inherit ${name}'s membership, history or owed replies. Unsent copies to ${name} were cancelled.`;
      for(const id of members)this.enqueueRoomNotice(id,'codex-resume-mismatch:'+membershipId,message,'codex_resume_mismatch',false);
    };
    store.onContextEnd=contextEnded;
    this.runtimeHealth=new BrokerHealthCoordinator({store,config,adapters,home,resources},{incidents:this.incidents,deliveryHealth:this.deliveryHealth,communicationTips:this.communicationTips,pairAnomalies:this.pairAnomalies,idleNotices:this.idleNotices,foregroundHealth:this.foregroundHealth,managedRecovery:this.managedRecovery,health:this.health,codexDirect:this.codexDirect,daemons:this.daemons,questions:this.questions,turnEnds:this.turnEnds},{hostingStatus:(peer,incoming)=>this.hostingStatus(peer,incoming),stopped:()=>this.producersPaused,startupPending:id=>this.startupBlocked(id),restoring:id=>this.restoringCodex(id),actor:(...args)=>this.actor(...args),enabled:(...args)=>this.enabled(...args),requireEnabled:(...args)=>this.requireEnabled(...args),ownedClaudeLaunchReady:(...args)=>this.memberLifecycle.ownedClaudeLaunchReady(...args),ownedClaudeLaunchFailure:(...args)=>this.memberLifecycle.ownedClaudeLaunchFailure(...args),signalCodexWake:(...args)=>this.signalCodexWake(...args),signalEmbeddedWake:(...args)=>this.signalEmbeddedWake(...args),refreshHookTrust:(...args)=>this.refreshHookTrust(...args),runtimeProbeFailed:id=>this.wakeMemberRecovery(id),
      historyReview:peer=>!!this.deletedSessions.availability.view(peer),
      claudeDeliveryAllowed:(peer,endpoint)=>this.claudeDeliveryAllowed(peer,endpoint),
      claudeObservation:id=>{
        const current=this.nativeControls.observe(id);
        return()=>current()&&!this.nativeControls.pendingFor([id])&&!this.memberLifecycle.isRestarting(id)&&!this.memberLifecycle.isRetiring(id);
      },
      statusWork:peer=>this.statusWork(peer),
      modDeliveryHeld:peer=>this.claudeSubmissionHeld(peer),
      publicRecoveryIncident:(peer,incident)=>this.memberLifecycle.publicRecoveryIncident(peer,incident),
      providerPauses:this.providerPauses,agyHealth:(peer,membershipId)=>this.agyProviderHealth(peer,membershipId),
      codexImages:()=>this.roomServices?.images,
      codexTurnRead:(peer,endpoint,turnId)=>{
        this.continuedCodexImages(peer,endpoint,turnId,true);
        this.observeCodexImageFailure(peer,endpoint,turnId);
      },
      roomPickup:peer=>{
        if(peer.host!=='codex')return;
        return this.codexWake.roomPickupExhausted(peer.id,()=>{
          const room=store.cooperationFor(peer.id);
          if(room?.kind!=='room')return;
          const scope=this.subagentCompletions.context(peer);
          if(scope)return {scope,membershipId:room.membershipId};
        });
      },
      roomSubagentHold:(peer,health,record)=>{
        const hold=this.currentSubagentHold(peer,this.subagentCompletions.holdStatus(peer),health);
        if(record)this.recordSubagentHold(peer,hold);
        return hold;
      },
      agyDeliveryTurn:(peer,endpoint)=>this.roomServices?.agy.deliveryTurn(peer,endpoint),pumpStage:(...args)=>this.pumpStage(...args)});
    this.memberLifecycle=new BrokerLifecycleCoordinator({store,config,adapters,home},{profileCoordination:this.profileCoordination,deletedSessions:this.deletedSessions,takeovers:this.takeovers,takeoverPermissions:this.takeoverPermissions,managedRecovery:this.managedRecovery,transfers:this.transfers,runtimeHealth:this.runtimeHealth,deliveryHealth:this.deliveryHealth,daemons:this.daemons,identities:this.identities},{
      stopped:()=>this.stopped,
      producersPaused:()=>this.producersPaused,
      startupBlocked:id=>this.startupBlocked(id),
      nativeTargetBlocked:id=>this.nativeTargetBlocked(id),
      startupRecoveryBlocked:id=>this.startupRecoveryBlocked(id),
      restoringRoute:id=>this.restoringRoutes.has(id),
      restoreStartupRoute:(peer,endpoint)=>this.waitingStartupSubscription(peer,endpoint)?this.restoreOwnedCodexRoutes([peer.id]):undefined,
      beforeStartupResume:peer=>this.requireCodexMail(peer),
      restoreCodexIngress:(peer,endpoint)=>this.restoreManagedIngress(peer,endpoint),
      codexHookHold:id=>this.identityConsent.pending(id)??this.codexHooks?.deliveryHold(id),
      migrateCodexIdentity:(...args)=>this.identityFailure(...args),
      migrateRoomCodexIdentity:(...args)=>this.identityFailure(...args),
      restartCodexTransport:(peer,endpoint,options)=>this.restartCodex({peer_id:peer.id},{endpoint,options}),
      roomNoticeScope:peer=>this.roomNoticeScope(peer),
      confirmClaudeStop:(caller,peer,minutes,source,signal,settle,deadline)=>this.confirmClaude(caller,peer,{
        header:'后台 Claude 卡住了',yes:'停止',no:'再等等',
        message:`后台 Claude「${roomMemberName(peer)}」已经 ${minutes} 分钟没有进展了，要停止它吗？正在进行的这一轮会中断，之前的对话不会删除。停止后 nxbridge 会接着原来的对话重新启动它，被中断的这一轮不会自动重做。`},
        settle,source,signal,deadline),
      creationDeliveryHeld:delivery=>{
        const message=store.rooms.message(delivery.messageId);
        if(!message||!this.deliveryNoticeCurrent(message,delivery))return;
        this.enqueueRoomNotice(message.senderId,'creation-delivery:'+message.id+':'+delivery.membershipId+':'+delivery.attempts,
          deliveryHeldNotice({id:message.id,label:store.peer(delivery.peerId).name}),'delivery_terminal',true,{subjectId:delivery.peerId});
      },
      foldRecycleReceipt:(peer,receipt)=>this.observeCodexContext(peer,receipt,'回收前后的原生持久历史',{kind:'history'}),
      queuedDelivery:(id,accepted)=>this.queuedDelivery(id,accepted),
      wakeDelivery:id=>this.wakeScheduledDelivery(id,true),
      observeRuntimeDuplicates:snapshot=>this.scheduleDuplicateRetirement(snapshot),
      modReloadEvidence:peer=>this.pairAnomalies.modStale(peer)?.evidence,
      modEvidence:peer=>this.pairAnomalies.modEvidence(peer),
      modOperationBlocked:(peer,physicalOnly?:boolean)=>this.modOperations.busy(peer,physicalOnly),
      modOperationRevision:peer=>this.modOperations.revision(peer.id),
      modCacheSync:(configHome,check)=>syncClaudeModCache(home,this.runtime?.buildId,configHome,check),
      claudeIdentityFailure:(peer,endpoint)=>!!endpoint.configHome&&!!peer.sessionId&&
        this.hookIdentityChecks.recent({host:peer.host,sessionId:peer.sessionId,configHome:endpoint.configHome}),
    });
    store.onClaudeActivity=id=>this.memberLifecycle.detachedMod.activity(id);
    this.claudeReplacements=new ClaudeReplacements(store,home,config,{
      lifecycle:this.memberLifecycle,adapter:adapters.claude,profile:this.profiles,
      enabled:id=>this.enabled(id),
      blocked:id=>this.producersPaused||this.startupBlocked(id)||this.changingMembers.has(id)||this.memberLifecycle.isRetiring(id)||
        !!this.takeovers.get(id)||!!store.setting('managedSessionConflict:'+id)||!!store.setting('claudeReplacementRetire:'+id)||roomDeletionHeld(store,id)||this.deletedSessions.availability.held(id),
      occupied:peer=>!!this.roomServices?.nativeUser.status(peer.id).length||this.subagentCompletions.pending(peer),
      pump:()=>queueMicrotask(()=>void this.pump()),
      swap:(room,revision,old,next)=>this.requireRooms().replaceClaude(room,revision,old,next),
      notify:(id,key,message)=>this.enqueueRoomNotice(id,'claude-replacement:'+key,message,'claude_replacement',false),
    });
    this.codexDelivery=new CodexDeliveryGate(store,{
      paused:()=>this.producersPaused,enabled:id=>this.enabled(id),
      providerPaused:peer=>this.providerPauses.waiting(peer),
      activationHold:id=>this.memberLifecycle.deliveryActivationHold(id),
      restartProfileHold:peer=>this.memberLifecycle.restartProfileHold(peer),
      subscribed:(peer,endpoint)=>adapters.codex.hasSubscription(peer,endpoint),
      observing:(peer,endpoint)=>this.codexInput.observing(peer,endpoint,true),
      childRunning:peer=>this.subagentCompletions.running(peer),
      subscriptionHold:id=>this.memberLifecycle.codexSubscriptionHold(id),
    });
    this.deliveryOnsets=new DeliveryOnsets(store,{
      clock:this.runtimeHealth.conditions.clock,
      progress:(peer,endpoint,turn)=>{
        const health=peer.sessionId&&endpoint?.mode==='app-server'?this.health.get(endpoint.address,peer.sessionId):endpoint?.nativeHealth;
        if(health?.turnId===turn)return health.observedProgressAt;
      },
      enabled:id=>this.enabled(id),
      provisional:id=>this.producersPaused||this.startupActive||!!this.handoff||this.startupBlocked(id),
      wait:(peer,member,endpoint)=>this.runtimeHealth.deliveryRoute(peer,member,endpoint,1).delivery_wait,
      hold:peer=>this.codexDelivery.hold(peer),
    });
    store.applyPeerMerge=(from,to)=>this.modOperations.merge(from,to);
    store.onConditionChange=id=>store.faults.sync('member_conditions:'+id,()=>store.withObservation(()=>{
      this.runtimeHealth.conditions.changed(id);
      this.runtimeHealth.claudeTurns.changed(id);
    }));
    store.onDeliveryChange=id=>{
      this.deliveryOnsets.changed(id);
      this.modOperations.changed(id);
      store.faults.sync('work_conditions:'+id,()=>store.withObservation(()=>this.runtimeHealth.workChanged(id)));
    };
    this.codexHooks=new CodexHooks(store,config,home,this.hookTrust,{
      epoch:()=>this.nativeControls.epoch,
      observeTarget:id=>this.nativeControls.observe(id),
      identityPending:peer=>!!identityHold(store,peer)||!!this.identityConsent.pending(peer.id),
      blocked:id=>this.nativeTargetBlocked(id),takingOver:id=>!!this.takeovers.get(id),
      wakeHistory:peer=>this.subagentCompletions.scanning(peer)?'scanning':this.codexWake.history.state(peer.id),
      deliveryWait:peer=>{
        const endpoint=this.store.endpoint(peer.id);
        let wake=false;
        for(const member of [peer,...(endpoint?this.codexRestartChildren(peer,endpoint):[])]){
          const children=this.subagentCompletions.refreshWait(member);
          if(children)return children;
          const copies=this.store.refreshCopies(member);
          if(copies.some(copy=>copy.state==='held'))return'held';
          if(copies.some(copy=>copy.state==='accepted'))return'pending_delivery';
          const continuation=this.codexDirect.status(member.id)?.continuation;
          if(continuation&&!uncertainContinuation(continuation))return'unsent';
          if(continuation||this.codexWake.refreshReservations(member.id).length)wake=true;
        }
        return wake?'wake':'delivery';
      },
      risk:(peer,endpoint)=>this.refreshRisk(peer,endpoint),
      retire:(risks,requestId)=>this.refreshDelivery().retire(risks,(id,ids)=>{
        if(this.enabled(id))this.enqueueRoomNotice(id,'refresh-unconfirmed:'+requestId,
          `User accepted incomplete work during Codex plugin refresh. Processing unconfirmed for ${ids.join(', ')}. Do not resend.`,'delivery_terminal');
      }),
      autoRefresh:()=>this.codexHookAutoRefresh(),
      servingBuildId:()=>this.runtime?.buildId,
      pendingUpgrade:()=>this.pendingUpgrade(),
      paused:()=>this.producersPaused||this.startupActive||!this.nativeControls.current(),enabled:id=>this.enabled(id),afterPump:()=>this.pumping,
      inFlight:requestId=>this.restartRequests.has(requestId),
      endpoint:peer=>this.runtimeEndpoint(peer.id),evidence:(peer,record)=>this.pairAnomalies.evidence(peer,record),
      rulesSessionStartNeeded:(peer,endpoint)=>this.roomServices?.instructions.codexNeedsSessionStart(peer,endpoint)===true,
      nativeActive:(peer,endpoint)=>{
        const health=peer.sessionId&&this.health.get(endpoint.address,peer.sessionId);
        return !!health&&!['ready','failed','needsHuman'].includes(health.state)&&health.progressEvidence!==false;
      },
      progress:(peer,endpoint)=>{
        const evidence=this.pairAnomalies.evidence(peer),health=this.runtimeHealth.peerHealth(peer);

        return[[this.runtime?.generation,...this.codexHookConditions(peer)],adapters.codex.hookRestartProgress?.(peer,endpoint),
          evidence.lastHookAt,evidence.hookError,health?.turnId,health?.state,health?.lastProgressAt,
          this.codexHookChildren(peer,endpoint).map(child=>[child.id,child.state,child.activityAt])];
      },
      workProgress:(peer,endpoint,processTurns)=>[peer,...this.codexHookChildren(peer,endpoint,!!processTurns)].sort((a,b)=>a.id.localeCompare(b.id)).map(member=>{
        const work=[member.id,this.codexHookConditions(member,!!processTurns),member.model,member.effort,member.serviceTier,member.permission];
        if(processTurns){

          const started=this.pairAnomalies.evidence(member,false).lastTurnId;
          const observed=member.sessionId?this.health.get(endpoint.address,member.sessionId)?.turnId:undefined;
          if(started||observed)processTurns[member.id]={started,observed};
          return [...work,member.sessionId];
        }
        const health=this.runtimeHealth.peerHealth(member);
        return[...work,health?.turnId,health?.state,health?.tools.length];
      }),

      readiness:(peer,endpoint)=>adapters.codex.hookRestartReadiness(peer,endpoint),
      wakeKey:(peer,endpoint)=>{
        const wake=this.restartWakeCandidate(peer,endpoint);
        return wake?.turnId?wakeReservationKey(wake):undefined;
      },
      restart:(peer,endpoint,onRequest,membership)=>restartCodexClient({peer_id:peer.id,session_id:peer.sessionId!,pair_id:membership.id,
        ...(membership.membershipId?{expected_membership_id:membership.membershipId}:{}),expected_runtime:codexRuntimeRoute(endpoint),preserve_pause:true,hooks_refresh:true},home,onRequest,id=>this.codexHooks.checkRequest(id)),
      changed:peer=>{this.refreshHookTrust(peer);const pair=store.pairFor(peer.id);if(pair)this.runtimeHealth.refreshNoticeConditions(pair,'codex_hooks_changed');},
      track:work=>this.background('codex_hooks_restart',()=>work),
    });
    this.turnRecovery=new CodexTurnRecovery({store,adapter:adapters.codex,daemons:this.daemons,controls:this.nativeControls,
      health:this.runtimeHealth,tracker:this.health,rows:this.turnStatuses,available:peer=>{
        if(this.takeovers.get(peer.id))throw new BridgeError('foreground_active','接管窗口仍在使用该会话，未中断或发送恢复输入。');
        this.requireNativeTarget(peer,this.nativeControls.epoch);
        return !this.stopped&&this.enabled(peer.id)&&!['paused','needsHuman'].includes(peer.state)&&
          !store.bindings.current(peer.id)?.transitioning&&!this.memberLifecycle.isRestarting(peer.id)&&
          !this.memberLifecycle.isRestartChecking(peer.id)&&!this.memberLifecycle.isRetiring(peer.id)&&!this.providerPauses.project(peer);
      }});
    store.prepareDaemonChildRebind=(child,input,root)=>{
      const prior=this.daemons.retiredChildRoute(child,input,root);
      this.turnRecovery.rebindChild(child,prior.address,input.endpoint.address);
    };
    store.selections.setHostingView(peer=>this.hostingStatus(peer));
    adapters.codex.bindOwnedRoutes?.((id,purpose)=>this.memberLifecycle.ownedCodexRoute(id,purpose),id=>{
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
        if(this.producersPaused&&!(this.handoff==='draining'&&settleReceipt))return;
        if(synchronous){listener(...args);return;}
        const first=args[0],id=typeof first==='string'?first:first?.sessionId??first?.message?.params?.threadId??first?.address??'';
        void this.runtimeHealth.trackHealth(this.pumpStage('event:'+event+':'+id,()=>listener(...args)));
      };
      adapter.on(event,receive);this.detachObservers.push(()=>adapter.off?.(event,receive));
    };
    on(adapters.codex,'historyCompatibility',({sessionId,address,status,reason})=>{const peer=this.runtimePeer(sessionId,address);if(peer&&this.enabled(peer.id)){const key='codexHistoryCompatibility:'+peer.id,value={status,...(reason?{reason}:{})};if(JSON.stringify(this.store.setting(key))!==JSON.stringify(value))this.store.setSetting(key,value);}});
    on(adapters.codex,'native',({address,message,runtime,subscription,sender,ignoreReplay})=>{
      if(message.method==='account/rateLimits/updated'||message.method==='account/updated'){

        const routed=(endpoint:Readonly<Endpoint>)=>!!endpoint?.active&&endpoint.mode==='app-server'&&endpoint.address===address&&
          (!runtime||codexRuntimeEndpoint(endpoint,{address,...runtime}));
        const endpoints=message.method==='account/updated'?this.store.endpoints(undefined,routed):
          this.providerPauses.codexAccountPeers(address).flatMap(id=>this.store.endpoints(id,routed));
        const peers=endpoints.flatMap(endpoint=>{
          if(!this.enabled(endpoint.peerId))return[];
          const peer=this.store.getPeer(endpoint.peerId);
          return peer?.host==='codex'&&this.store.cooperationFor(peer.id)?[{peer,endpoint}]:[];
        });
        this.providerPauses.observeCodexAccount(address,message,peers,runtime);return;
      }
      if(message.method==='thread/queue/changed'||message.method==='turn/completed'||
        message.method==='thread/status/changed'&&message.params?.status?.type==='idle')this.codexHooks.nativeEdge(address);
      if(message.method==='thread/deleted'){
        const peer=this.runtimePeer(message.params?.threadId,address),endpoint=peer?this.runtimeEndpoint(peer.id):undefined;
        if(peer&&endpoint&&endpoint.address===address&&this.currentCodexSender(endpoint,sender??runtime))
          this.deletedSessions.deleted(peer,endpoint);
      }

      const lifecycle=['turn/started','turn/completed','hook/completed','item/started','item/completed','thread/tokenUsage/updated','error',
        'thread/status/changed'].includes(message.method)||/(?:requestApproval|requestUserInput)$/.test(message.method);
      const threadId=message.params?.threadId??message.params?.thread?.id;
      const session=lifecycle&&threadId?this.runtimeSession(threadId,address):undefined,owner=session?.peer;
      if(session===null||owner&&!this.enabled(owner.id))return;

      const matchingEndpoints=owner?this.store.endpoints(owner.id,endpoint=>!!endpoint?.active&&endpoint.address===address&&
        (!runtime||codexRuntimeEndpoint(endpoint,{address,...runtime}))):undefined;
      const observedEndpoint=matchingEndpoints?.length===1?matchingEndpoints[0]:undefined;
      if(owner&&(!observedEndpoint||!this.currentCodexSender(observedEndpoint,sender??runtime)))return;

      if(owner&&observedEndpoint&&message.method==='thread/status/changed'&&message.params?.status?.type==='active'&&
        (!subscription||owner.state==='ready'&&this.codexInput.observing(owner,observedEndpoint)))
        this.codexInput.beginObservation(owner,observedEndpoint);
      const providerEvent=message.method==='turn/started'||message.method==='turn/completed'||
        message.method==='error'&&message.params?.willRetry===true||
        message.method==='item/completed'&&message.params?.item?.type==='agentMessage';
      const roomEvent=providerEvent&&owner&&observedEndpoint&&this.store.cooperationFor(owner.id)?.kind==='room';
      const delivery=owner&&observedEndpoint&&subscription&&(roomEvent||message.method==='turn/completed')?
        this.adapters.codex.deliveryTurnSubscription?.(owner,observedEndpoint):undefined;

      if(roomEvent&&delivery&&subscription!==delivery){ignoreReplay?.();return;}
      const providerEventCurrent=roomEvent&&(!subscription||subscription===delivery)&&selectActiveEndpoint(session.active,false)&&
        (message.params?.turnId===undefined||message.params?.turn?.id===undefined||message.params.turnId===message.params.turn.id);
      const liveEnd=!!delivery&&subscription===delivery&&message.method==='turn/completed';
      if(owner&&observedEndpoint&&liveEnd&&typeof message.params?.turn?.id==='string'&&['completed','failed','interrupted'].includes(message.params.turn.status))
        this.codexInput.liveEnd(owner,observedEndpoint,subscription,message.params.turn.id);
      if(owner&&observedEndpoint&&message.method==='turn/completed'&&
        !this.codexInput.matches(owner,observedEndpoint,message.params?.turn?.id))return;
      if(owner&&observedEndpoint&&message.method==='turn/started'&&typeof message.params?.turn?.id==='string'){
        const turn=message.params.turn;
        if(roomNoticeTurn(this.store,owner,turn.id,{kind:'start',startedAt:turn.startedAt})==='stale'){
          ignoreReplay?.();return;
        }
        const provider=providerEventCurrent&&turn.id.trim()?
          codexProviderScope(this.store,observedEndpoint):undefined;
        this.codexInput.started(owner,observedEndpoint,turn.id,provider);
      }
      if(providerEventCurrent&&message.method!=='turn/started')
        observeRoomCodexProvider(this.store,this.codexInput,owner,observedEndpoint,message);
      if(owner&&observedEndpoint&&message.method==='turn/completed'&&typeof message.params?.turn?.id==='string'&&
        ['completed','failed'].includes(message.params.turn.status))
        this.codexInput.terminal(owner,observedEndpoint,message.params.turn.id,'ready');
      this.health.observe(address,message,subscription,runtime);if(message.method==='error'||message.method==='turn/completed')this.runtimeHealth.resetTurnCheck();
      if(owner&&observedEndpoint){
        if(['error','turn/started','turn/completed','item/started','item/completed','thread/status/changed'].includes(message.method))
          this.store.faults.sync('native_conditions:'+owner.id,()=>this.runtimeHealth.observeNativeConditions(owner,observedEndpoint));
        if(message.method==='turn/completed')this.providerPauses.observeCodex(owner,observedEndpoint,message.params?.turn);
        if(message.method==='turn/completed'&&typeof message.params?.turn?.id==='string')
          this.profiles.tierEnded(owner);
        if(message.method==='turn/completed'&&message.params?.turn?.status==='completed'){
          const turnId=message.params.turn.id;
          if(typeof turnId==='string'&&liveEnd){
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
          if(this.store.pairFor(owner.id))this.turnEnds.begin(owner,message.params.turn.id);
          this.continuedCodexImages(owner,observedEndpoint,message.params.turn.id);
        }
        if(message.method==='turn/completed'&&message.params?.turn?.status!=='completed')
          this.turnEnds.native(owner,{turnId:message.params.turn.id,state:'failed',completion:message.params.turn.status});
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
          if(typeof turnId==='string'&&turnId)this.roomServices?.replyDuties.ended(peer,turnId,
            observedEndpoint?this.turnEndEvidence.roomWork(peer,observedEndpoint,turnId,true):undefined);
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
        const event=typeof run.eventName==='string'&&/^(sessionStart|sessionEnd|userPromptSubmit|postToolUse|preToolUse|subagentStop|permissionRequest|interrupt|stop)$/i.test(run.eventName)?run.eventName:'unknown';
        const nativeHook=Number.isFinite(run.durationMs)&&run.durationMs>=0?{event,durationMs:run.durationMs}:undefined;
        if(run.status==='failed'||guarded){

          const {cause,detail}=nativeHookFailure(run.entries,guarded);
          const code=guarded?'hook_timeout':'hook_native_failed';
          this.hookFailureEvent('hook.native.failed',{peerId:peer.id,sessionId:peer.sessionId,turnId:message.params?.turnId,event,
            runtimeId:hookRuntime.runtimeId,epoch:hookRuntime.epoch,startedAt:Number.isFinite(run.startedAt)?run.startedAt:undefined,
            completedAt:Number.isFinite(run.completedAt)?run.completedAt:undefined,durationMs:nativeHook?.durationMs,code,cause,detail},run.entries);
          this.pairAnomalies.integration(peer,{nativeHook,hookRuntime,hookError:detail,nativeCause:cause});
          this.refreshHookTrust(peer,true);
        }
        else if(run.status==='completed'){
          const failure=this.store.setting<{error:string}>('hookCallFailure:'+peer.id);
          this.pairAnomalies.integration(peer,{nativeHook,hookRuntime,...(failure?{hookError:failure.error}:{hook:true as const}),turnId:message.params?.turnId});
          const pair=this.store.pairFor(peer.id);if(pair)this.runtimeHealth.refreshNoticeConditions(pair,'codex_hook_completed');
        }
      }
    });
    on(adapters.codex,'providerRetries',({address,budget})=>{saveProviderBudget(this.store,address,budget);this.providerRetries.set(address,budget);});
    on(adapters.codex,'register',async(r:RegisterInput,memberId?:string,observed?:(peer:Peer,endpoint:Endpoint)=>void)=>{
      if(memberId&&!this.enabled(memberId)||this.disabledRegistration(r))return;
      const registered=(peer:Peer)=>{
        const ep=this.runtimeEndpoint(peer.id);
        if(ep){
          if(peer.sessionId===r.sessionId&&ep.address===r.endpoint.address&&ep.epoch===r.endpoint.epoch){
            if(observed){
              this.codexInput.reconnected(peer,ep);
              observed(peer,ep);
            }

            if(peer.state==='ready')this.codexInput.idle(peer,ep);
          }
          this.deletedSessions.observe(peer,ep);
        }
        this.background('codex_observe:'+peer.id,()=>this.observeActiveCodex(this.store.peer(peer.id)));
        this.wakeScheduledDelivery(peer.id);
      };
      if(memberId){
        const peer=this.store.peer(memberId);
        if(peer.host!=='codex'||peer.sessionId!==r.sessionId||this.store.bindings.current(peer.id)||!canRegisterCodexBackground(this.store,peer,r))return;
        this.store.adopt(peer.id,r);registered(this.store.peer(peer.id));return;
      }
      const runtime=runtimeFor(this.home,{endpoint:r.endpoint.address})?.value;
      if(runtime?.peerId){
        const peer=this.store.peer(runtime.peerId);if(!peer.sessionId)return;
        if(r.kind==='subagent'||managedDescendant(this.store,peer,r)){r.kind='subagent';this.store.register(r);clearManagedChildConflict(this.store,peer,runtime.id,r);return;}
        if(peer.sessionId===r.sessionId){if(!this.store.setting('managedSessionConflict:'+peer.id)&&canRegisterCodexBackground(this.store,peer,r)){this.store.adopt(peer.id,r);const ep=this.runtimeEndpoint(peer.id);if(ep)this.deletedSessions.observe(this.store.peer(peer.id),ep);this.wakeScheduledDelivery(peer.id);}return;}
        addManagedConflict(this.store,peer.id,runtime.id,r.sessionId);return;
      }
      const matches=this.store.peersForSession('codex',r.sessionId)
        .filter(peer=>this.store.endpoints(peer.id,e=>e?.mode==='app-server'&&e.address===r.endpoint.address).length&&!this.store.bindings.current(peer.id));
      if(matches.length>1||matches[0]&&!canRegisterCodexBackground(this.store,matches[0],r))return;
      registered(await this.windowRecovery.register(r));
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
        if(!context||endpoint?.mode!=='app-server'||endpoint.daemon||endpoint.pendingContext||!event.runtimeId||
          endpoint.runtimeId!==event.runtimeId||event.endpoint&&endpoint.address!==event.endpoint
          ||!this.codexVerificationGeneration(event,context.hosting)||!adapters.codex.hasSubscription(context.peer,endpoint))return;
        const {peer}=context;
        if(this.takeovers.get(peer.id)&&(peer.pauseReason==='restart_incomplete'||this.codexHooks.deliveryHold(peer.id)))return;
        const runtime=runtimeFor(this.home,{id:event.runtimeId,peerId:peer.id,endpoint:endpoint.address})?.value;
        this.store.transaction(()=>{
          writeHosting(this.store,peer,{verified:true,verifying:false,verificationError:undefined});
          if(peer.state==='paused'&&peer.pauseReason==='restart_incomplete')this.store.updatePeer(peer.id,{state:'ready',pauseReason:undefined});
          this.codexHooks.verified(this.store.peer(peer.id),event.runtimeId!,true,runtime?.sessionVerification?.restartSourceId);
          if(runtime?.sessionId===peer.sessionId&&runtime?.kind==='owned'&&runtime.state==='ready'&&!runtime.nativeExited&&
            runtime.pid===endpoint.pid&&runtime.procStart===endpoint.procStart&&
            (!runtime.sessionVerification||runtime.sessionVerification.sessionId===peer.sessionId)){
            this.subagentCompletions.verifiedRestart(peer,runtime.sessionVerification?.restartSourceId);
            this.identityConsent.verified(peer,endpoint,runtime.sessionVerification?.restartSourceId);
          }
        });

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
    on(adapters.codex,'state',(id:string,state:PeerState,address?:string,sender?:CodexSender,turnId?:string)=>{
      if(state==='offline'&&address){
        const runtime=runtimeFor(this.home,{endpoint:address})?.value;
        if(runtime?.peerId&&(!sender||sender.runtimeId===runtime.id&&sender.pid===runtime.pid&&sender.procStart===runtime.procStart))
          clearManagedConflict(this.store,runtime.peerId,runtime.id,id);
      }
      const target=this.runtimeEventTarget(id,address);
      if(!target)return;
      const {peer:p,endpoint}=target,newActivity=!['busy','needsHuman'].includes(p.state);
      if(!this.enabled(p.id)||endpoint.address!==address||!this.currentCodexSender(endpoint,sender)||turnId&&!this.codexInput.matches(p,endpoint,turnId))return;
      if(state==='ready')this.codexInput.idle(p,endpoint);
      if(p.state!=='paused'||p.kind==='subagent'){
        const current=this.store.updatePeer(p.id,{state});
        if(state==='ready'&&p.state==='ready')this.recordCodexReady(current,address);
      }
      if(p.kind==='subagent'&&state==='offline')
        for(const route of this.store.endpoints(p.id,e=>e?.mode==='app-server'&&e.address===address))this.store.deactivate(p.id,route.epoch);
      if(['busy','needsHuman'].includes(state))return this.observeActiveCodex(this.store.peer(p.id),newActivity);
      if(state==='ready'&&this.codexInput.observing(p,endpoint))return this.observeActiveCodex(this.store.peer(p.id),true);
    });
    on(adapters.codex,'permission',(id:string,permission:Peer['permission'],address?:string)=>{const p=this.runtimePeer(id,address);if(p&&this.enabled(p.id))this.store.updatePeer(p.id,{permission});});
    on(adapters.codex,'profile',(id:string,input:RegisterInput,address?:string,observation?:{startedAt:number})=>{
      const p=this.runtimePeer(id,address);if(!p||!this.enabled(p.id))return;
      const endpoint=this.store.endpoint(p.id);
      if(!endpoint||address&&endpoint.address!==address)return;
      if(observation)this.profiles.adoptObserved(p,input,observation.startedAt);
      const profile=runtimeProfile(p,input);
      this.profiles.observed(this.store.updatePeer(p.id,{model:profile.model,effort:profile.effort,serviceTier:profile.serviceTier}),input);
      this.store.observeRuntimeModel(p,input.model);
    });
    on(adapters.codex,'interrupted',(id:string,address?:string,turnId?:string,sender?:CodexSender)=>{
      const target=this.runtimeEventTarget(id,address);
      if(!target)return;
      const {peer,endpoint}=target;
      if(this.enabled(peer.id)&&this.currentCodexSender(endpoint,sender))
        this.codexInput.interrupt(peer,endpoint,turnId,address,'adapter');
    });
    on(adapters.codex,'turnStarted',(id:string,address?:string,turnId?:string,sender?:CodexSender)=>{
      const target=this.runtimeEventTarget(id,address);
      if(!target)return;
      const {peer:p,endpoint}=target;
      if(endpoint.address===address&&turnId&&this.enabled(p.id)&&this.currentCodexSender(endpoint,sender)&&
        (p.state!=='paused'||p.kind==='subagent')&&this.codexInput.matches(p,endpoint,turnId))
        this.store.updatePeer(p.id,{state:'busy'});
    });
    on(adapters.codex,'runtimeStopped',(runtime:Endpoint)=>this.retireCodexRuntime(runtime));
    on(adapters.codex,'subscriptionResponse',(id:string,address:string)=>{
      const peer=this.runtimePeer(id,address);
      if(peer)this.wakeMemberRecovery(peer.id);
    });
    on(adapters.codex,'threadUnconfirmed',(id:string,address:string)=>{
      const peer=this.runtimePeer(id,address),endpoint=peer?this.store.endpoint(peer.id):undefined;
      if(peer&&endpoint?.address===address)this.runtimeHealth.recordRuntimeProbeFailure(peer,endpoint);
    });
    on(adapters.codex,'disconnected',(address:string)=>{
      this.turnEndEvidence.disconnected(address,this.store.peers(),peer=>this.roomHookEndpoint(peer.id));
      try{this.disconnected(address);}finally{this.health.forget(address);}
    });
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
      if(typeof receipt?.orig_msg_id!=='string')return;
      try{
        if(observeClaudeRoomReceipt(this.store,receipt,(message,copy,reason)=>{
          if(!this.deliveryNoticeCurrent(message,copy))return;
          this.enqueueRoomNotice(message.senderId,claudeRefusalId(copy),
            claudeInboxRefusedNotice({id:message.id,label:this.store.peer(copy.peerId).name,reason}),
            'delivery_terminal',true,{subjectId:copy.peerId});
        })){
          this.store.faults.recovered('claude_receipt');return;
        }
        const m=this.store.pairEnvelopeMessage(receipt.orig_msg_id);if(!m||m.state==='accepted'||!this.enabled(m.from))return;
        const target=this.store.peer(m.to),ep=this.store.endpoint(target.id);
        if(!this.enabled(target.id)||target.host!=='claude'||!ep||receipt.from!==peerAddress(ep.address))return;
        const claim=this.currentPairReceipt(m,target,ep);
        if(!claim||this.store.pairFor(target.id)?.id!==m.pairId)return;
        if(['held','refused','expired'].includes(receipt.status))this.store.transition(m.id,receipt.status,receipt.reason??'Claude peer 回执');
        else if(receipt.status==='delivered')this.store.acknowledgePairQueue(m,claim,'Claude peer 回执：已释放入队');
        if(receipt.status==='delivered')this.claudeInbound.resolved(m);
        if(receipt.status==='refused'||receipt.status==='expired')this.claudeInbound.rejected(m,receipt.status,receipt.reason);
        this.store.faults.recovered('claude_receipt');
      }catch(error){if(!(error instanceof BridgeError&&error.code==='message_missing'))this.store.faults.failed('claude_receipt',error);}
    });
  }
  private currentPairReceipt(message:Message,peer:Peer,endpoint:Endpoint|undefined):PairAttempt|undefined{
    const claim=this.store.pairAttempt(message.id),binding=this.store.bindings.current(peer.id);
    if(claim?.epoch&&endpoint&&!endpoint.pendingContext&&!binding?.transitioning&&endpoint.bindingEpoch===binding?.epoch&&
      claim.epoch===(endpoint.bindingEpoch??endpoint.epoch)&&this.store.pairOrigin(message.id,peer.id,claim)?.sessionId===peer.sessionId)return claim;
  }
  private retireCodexRuntime(runtime:Pick<Endpoint,'address'|'pid'|'procStart'|'runtimeId'>):void{
    for(const endpoint of this.store.endpoints())if(codexRuntimeEndpoint(endpoint,runtime)){
      this.store.deactivate(endpoint.peerId,endpoint.epoch);
      const peer=this.store.peer(endpoint.peerId);if(peer.kind==='subagent'&&!this.store.endpoint(peer.id))this.store.updatePeer(peer.id,{state:'offline'});
    }
  }

  private runtimeSession(sessionId:string,address?:string){
    const peers=this.store.peersForSession('codex',sessionId);
    if(!peers.length)return;
    const matches:{peer:Peer;active:Endpoint[]}[]=[];
    for(const peer of peers){
      if(this.store.bindings.current(peer.id))continue;
      const active=this.store.activeEndpoints(peer.id);
      if(active.some(e=>e.mode==='app-server'&&!e.pendingContext&&(!address||e.address===address)))matches.push({peer,active});
    }
    return matches.length===1?matches[0]:null;
  }
  private runtimePeer(sessionId:string,address?:string):Peer|undefined{
    return this.runtimeSession(sessionId,address)?.peer;
  }
  private runtimeEventTarget(sessionId:string,address?:string){
    const session=this.runtimeSession(sessionId,address);
    if(!session)return;

    const endpoint=selectActiveEndpoint(session.active,false);
    if(endpoint)return {peer:session.peer,endpoint};
  }
  private currentCodexSender(endpoint:Endpoint,sender?:CodexSender):boolean{
    if(!sender)return !endpoint.runtimeId&&!endpoint.deliveryRevision;
    const native=endpoint.native??endpoint,original=sender.native??sender;
    return !predatesLinuxBoot(sender.bootId)&&sender.runtimeId===endpoint.runtimeId&&original.pid===native.pid&&
      original.procStart===native.procStart&&(!original.generationFormat||original.generationFormat===native.generationFormat)&&
      (sender.epoch===undefined||sender.active===true&&sender.peerId===endpoint.peerId&&sender.address===endpoint.address&&
        sender.epoch===endpoint.epoch&&sender.deliveryRevision===endpoint.deliveryRevision);
  }
  private observeActiveCodex(peer:Peer,refresh=false):Promise<void>{
    const endpoint=this.store.endpoint(peer.id);
    if(this.producersPaused||!codexUserWindow(peer)||!this.enabled(peer.id)||hostingGate(this.store,peer)||!peer.sessionId||endpoint?.mode!=='app-server'||endpoint.daemon)return Promise.resolve();
    if(!['busy','needsHuman'].includes(peer.state)&&(peer.state!=='ready'||!this.codexInput.observing(peer,endpoint)))return Promise.resolve();
    const scope=codexInputScope(this.store,peer,endpoint);

    const pending=this.codexObservationChecks.get(scope);
    if(pending){if(refresh)this.codexObservationRefresh.add(scope);return pending;}
    const current=()=>{
      if(this.producersPaused||!this.enabled(peer.id))return false;
      const active=this.store.peer(peer.id),route=this.store.endpoint(peer.id);
      return !!route&&codexUserWindow(active)&&codexInputScope(this.store,active,route)===scope&&!hostingGate(this.store,active);
    };

    const observe=async()=>{
      if(!current())return;
      let observed=this.store.peer(peer.id);

      do{
        this.codexObservationRefresh.delete(scope);

        await this.adapters.codex.observeActive(observed,endpoint);if(!current())return;
        const revision=this.health.revision(endpoint.address,peer.sessionId!),observation=this.codexInput.observation(peer,endpoint);
        const snapshot=await this.adapters.codex.injectionState(observed,endpoint,observation?{turnIds:observation.turnIds,observeTurn:true}:undefined);
        if(!current())return;
        const confirmed=!observation||this.health.revision(endpoint.address,peer.sessionId!)===revision&&
          !!snapshot.confirmTurn&&observation.accept(snapshot.thread,snapshot.confirmTurn,this.adapters.codex.deliveryTurnSubscription?.(peer,endpoint));
        const observedHealth=confirmed?this.health.read(endpoint.address,snapshot.thread,revision):undefined;
        if(observation&&confirmed===true&&this.store.peer(peer.id).state==='ready')this.recordCodexReady(this.store.peer(peer.id),endpoint.address);
        const turn=snapshot.thread.turns?.at(-1);
        if(confirmed===true&&turn?.id&&observedHealth?.turnId===turn.id){
          this.continuedCodexImages(peer,endpoint,turn.id);
          if(turn.status==='failed')this.observeCodexImageFailure(peer,endpoint,turn.id);
        }
        const receipts=[...snapshot.history.receipts,...(snapshot.thread.turns??[]).flatMap(turn=>(turn.items??[]).flatMap((item:any)=>codexContextReceipts(item,turn.id)))];
        for(const receipt of receipts)this.observeCodexContext(peer,receipt,'恢复运行中观察',{kind:'history'});
        observed=this.store.peer(peer.id);
      }while(this.codexObservationRefresh.has(scope)&&['busy','needsHuman','ready'].includes(observed.state)&&!hostingGate(this.store,observed));
    };
    const work=Promise.resolve().then(observe).finally(()=>{
      this.codexObservationChecks.delete(scope);

      if(this.codexObservationRefresh.delete(scope)&&current())return this.observeActiveCodex(this.store.peer(peer.id));
    });
    this.codexObservationChecks.set(scope,work);return work;
  }
  private checkingCodexRoute(peer:Peer):boolean{
    if(!codexUserWindow(peer)||!this.codexSubscriptionChecks.size&&!this.codexObservationChecks.size)return false;
    const endpoint=currentMemberEndpoint(this.store,peer);
    return !!endpoint&&(this.codexSubscriptionChecks.has(endpoint.address+'|'+peer.sessionId)||
      this.codexObservationChecks.has(codexInputScope(this.store,peer,endpoint)));
  }
  private roomSubscriptionWork(peer:Peer,endpoint:Endpoint,room:CooperationMembership):boolean{
    const {membershipId}=room;
    if(!membershipId||room.paused||peer.state==='paused'||!this.enabled(peer.id))return false;
    if(this.roomServices?.runtime.injectingCodex(peer.id,{peer,endpoint,membershipId})||
      this.codexWake.inFlight(peer.id,codexWakeScope(peer,endpoint,room))||this.codexDirect.pendingFor(peer,endpoint,room))return true;
    const ledger=this.store.rooms;
    if(ledger.observingDelivery(room.id,peer.id,membershipId)||roomWakeWork(this.store,ledger.pendingGroupActivity(peer.id),this.config).length||
      this.questions.visiblePending(room.id,peer).some(waitingQuestion))return true;
    const view=this.roomNoticeView(peer,false);
    return !!view&&(view.nativePending||this.deliveryHealth.peek(room.id,peer.id,false,view.visible)
      .some(notice=>this.roomWakeAdmission.present(peer,notice).wake));
  }
  private subscriptionWork(peer:Peer,endpoint:Endpoint,selector=false):boolean{
    const room=this.store.cooperationFor(peer.id);
    if(room?.kind==='room')return this.roomSubscriptionWork(peer,endpoint,room);
    if(selector)return this.store.hasPendingPairMessage(peer.id);
    if(this.codexDirect.pending(peer.id))return true;
    const pair=this.store.pairFor(peer.id);
    if(!pair)return false;
    const counts=this.store.deliveryCounts(pair.id,partnerOf(pair,peer.id));
    return !!(counts.accepted+counts.sending+counts.runtimeQueued)||this.store.questions(true).some(q=>q.pairId===pair.id)||
      this.deliveryHealth.peek(pair.id,peer.id).some(n=>n.wake);
  }
  private releaseIdleCodexSubscriptions(address?:string,sessionId?:string,wait=true):Promise<void>{
    return this.codexSubscriptionChecks.sweep(address,sessionId,wait);
  }
  private async endCodexForeground(window:CodexForegroundWindow):Promise<void>{
    await this.releaseIdleCodexSubscriptions(window.endpoint,window.sessionId,false);
    for(const peer of window.sessionId?this.store.peersForSession('codex',window.sessionId):this.store.peers())if(codexUserWindow(peer))for(const endpoint of this.store.endpoints(peer.id))if(endpoint.active&&endpoint.address===window.endpoint){
      const native=endpoint.native??endpoint,probe=carrierProbe(peer,endpoint,this.store.cooperationFor(peer.id));
      if(!native.pid||!native.procStart||(await probeProcesses([{pid:native.pid,procStart:native.procStart,generationFormat:native.generationFormat}]))[0]!=='dead')continue;
      const current=this.store.peer(peer.id),member=this.store.cooperationFor(peer.id);
      if(!probe(current,this.store.endpoint(peer.id),member))continue;
      closeHostedWindow(this.store,current,endpoint.epoch);
      recordCarrierExit(this.store,current,endpoint,member);
    }
  }
  private refreshHookTrust(peer:Peer,failure=false):void{
    if(this.producersPaused||!this.nativeControls.current()||this.hookChecks.has(peer.id))return;
    const epoch=this.nativeControls.epoch;
    const evidence=this.pairAnomalies.evidence(peer),endpoint=evidence.hookRuntime?this.store.endpoints(peer.id).find(endpoint=>endpoint.active&&codexRuntimeEndpoint(endpoint,evidence.hookRuntime!,'route')):undefined,configHome=endpoint?.configHome??this.config.codexHome;
    if(!endpoint&&evidence.hookTrustIssue)this.pairAnomalies.integration(peer,{hookTrustIssue:null});
    if(!evidence.hookError||!hookApprovalRequired(evidence.hookError)||!configHome||!endpoint)return;
    const identity=codexRuntimeRoute(endpoint);
    const work=(async()=>{
      const trust=await this.codexHooks.withConfigObservation(view=>
        view.check(configHome,peer.cwd,{refreshExpired:failure&&!evidence.hookTrustIssue}));
      if(this.producersPaused||!this.nativeControls.current(epoch))return;
      const current=this.store.peer(peer.id),fresh=this.pairAnomalies.evidence(current),active=this.store.endpoints(peer.id).find(endpoint=>endpoint.active&&codexRuntimeEndpoint(endpoint,identity,'route'));
      if(!active||fresh.scope!==evidence.scope||fresh.hookError!==evidence.hookError||fresh.lastHookAt!==evidence.lastHookAt
        ||!fresh.hookRuntime||!codexRuntimeEndpoint(active,fresh.hookRuntime,'route')||!sameHookHome(active.configHome??this.config.codexHome,configHome))return;
      const issue=trust==='required'?'hooks_trust_required':trust==='trusted'?'hooks_restart_required':undefined;
      if(fresh.hookTrustIssue===issue)return;
      this.pairAnomalies.integration(current,{hookTrustIssue:issue??null});
      this.codexHooks.schedule();
      const pair=this.store.pairFor(peer.id);if(pair)this.runtimeHealth.refreshNoticeConditions(pair,'hook_trust_refreshed');
    })();
    this.hookChecks.set(peer.id,work);
    this.background('hook_trust:'+peer.id,()=>work.finally(()=>{if(this.hookChecks.get(peer.id)===work)this.hookChecks.delete(peer.id);}));
  }
  private syncLaunchPreferences(preferred=this.store.pairedUserSessions()):void{
    const previous=this.launchPreferences;
    if(!previous||preferred.codex!==previous.codex||preferred.claude!==previous.claude)setPreferredProfiles(this.home,preferred);
    this.launchPreferences=preferred;
  }
  async start(custody?:CustodyAcquisition,trace?:import('./startup-diagnostics.js').BrokerStartupDiagnostics,onServing?:()=>void):Promise<void>{
    await prepareWindowScope();
    this.startupActive=true;
    this.acquiring=custody;
    if(custody)this.adapters.codex.reserveHandoff?.(custody);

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
    replayClosedAgyGenerations(this.store,this.home);
    const retainedNotices:RetainedNoticeAttempts=new Map();
    this.store.recover(this.roomServices?.agy?.recoverableClaims(retainedNotices));
    await this.pumpStage('startup_recycle_feedback',()=>pruneRecycleFeedback(this.store));
    this.codexDirect.recoverContinuations();
    this.subagentCompletions.recoverBatches();
    this.questions.recoverAfterStart(continuedQuestions);
    await this.deliveryHealth.reconcileAtStartup(this.store,interrupted,retainedNotices);
    const interruptedTurns=this.store.settingKeys('codexRecoveryFence').map(key=>this.store.setting<CodexRecoveryFence>(key));
    trace?.mark('reconcile','end');

    const reserved=new Set(custody?.offers.map(offer=>offer.memberId));
    const routeSince=Date.now();
    this.startupRoutes.reserve(reserved,routeSince);
    for(const id of reserved)this.nativeControls.claimed(id);
    this.turnEnds.recoverAtStartup(()=>!this.producersPaused);
    this.startupServing=true;onServing?.();trace?.mark('serving','end',undefined,this.runtime?.generation);

    if(custody){await yieldToIo();if(this.stopped)return;}
    this.startupActive=false;
    this.modOperations.gatesChanged();
    this.roomServices?.agy.recoverHolders();
    const resumeTurn=(fence:CodexRecoveryFence)=>{
      if(fence.requestId&&!fence.direct)this.background('startup_interrupt:'+fence.requestId,()=>this.reconcileInterruptedTurn(fence));
    };
    const offeredSessions=new Set(custody?.offers.map(offer=>offer.sessionId));
    const acquireRoutes=(custody:CustodyAcquisition)=>{
      const settled=(ids:readonly string[],promoted:boolean)=>{
        if(this.acquiring!==custody||this.stopped)return;
        if(this.deferredAcquisition){this.deferredAcquisition.push(()=>settled(ids,promoted));return;}
        if(promoted){
          this.startupRoutes.begin(ids);
          this.background('startup_catchup:'+ids[0],()=>this.catchUpOwnedRoutes(ids,trace?.measure));
        }else{
          for(const id of ids)this.startupRoutes.finish(id);
          this.background('startup_restore:'+ids[0],()=>this.restoreOwnedCodexRoutes([...ids],'startup',routeSince));
        }
        const available=new Set<string>();
        for(const offer of custody.offers)if(ids.includes(offer.memberId)){
          if(!this.adapters.codex.claimingHandoff?.(offer.address))available.add(offer.address);
          for(const fence of interruptedTurns)if(fence?.sessionId===offer.sessionId)resumeTurn(fence);
        }
        for(const address of available)this.background('startup_children:'+ids[0],()=>this.refreshCodexSubagents(undefined,undefined,address));
        if(!promoted)this.background('startup_pump:'+ids[0],()=>this.pump());
      };
      const acquire=()=>this.adapters.codex.acquireHandoff(custody,trace?.measure,settled);
      void (trace?trace.measure('acquire_routes',acquire):acquire()).catch(error=>{
        if(this.acquiring===custody)this.pumpFailed('acquire_routes',error);
      }).finally(()=>{
        if(this.acquiring!==custody)return;
        if(this.deferredAcquisition)this.deferredAcquisition.push(()=>this.closeAcquisition());
        else this.closeAcquisition();
      });
    };
    if(process.platform==='win32'){
      this.hookIdentity??=new WindowsIdentitySession(this.home);
      this.background('hook_identity_prepare',()=>this.hookIdentity!.prepare());
    }
    this.background('startup_routes',()=>this.restoreOwnedCodexRoutes(undefined,'startup'));
    this.maintain();
    this.scheduling=true;this.armSchedulers(reserved);
    const addresses=new Set(custody?.offers.map(offer=>offer.address));
    for(const key of this.store.settingKeys('codexIdentity'))this.identities.repair(key.slice('codexIdentity:'.length));
    const endpoints=this.store.endpoints().filter(e=>e.active&&e.mode==='app-server'&&!e.daemon&&!addresses.has(e.address)&&this.enabled(e.peerId)&&
      effectEndpoint(this.store,this.store.peer(e.peerId),this.store.bindings.current(e.peerId))!==null&&!this.memberLifecycle.ownedCodexRoute(e.peerId));
    const grouped=new Map<string,Endpoint[]>();
    for(const ep of endpoints){
      const group=grouped.get(ep.address);
      if(group)group.push(ep);else grouped.set(ep.address,[ep]);
    }
    for(const [address,originals] of grouped){
      const probes=originals.flatMap(endpoint=>{
        const probe=this.identities.begin(this.store.peer(endpoint.peerId),endpoint);
        return probe?[probe]:[];
      });
      const connect=async()=>{
        try{
          await this.adapters.codex.connect(address);
          if(!this.producersPaused)for(const probe of probes)this.identities.verified(probe);
        }catch(error){
          if(this.producersPaused)return;
          if(isCodexIdentityError(error)){
            for(const probe of probes)this.identities.hold(probe,error.code,error.message);
          }else this.disconnected(address,originals);
        }finally{for(const probe of probes)this.identities.finish(probe);}
      };
      this.background('startup_connect',()=>trace?trace.measure('connect_other_endpoints',connect):connect());
    }
    this.background('startup_children',()=>this.refreshCodexSubagents(undefined,undefined,undefined,addresses));
    for(const fence of interruptedTurns)if(fence&&!offeredSessions.has(fence.sessionId))resumeTurn(fence);
    this.runtimeHealth.conditions.restore(peer=>this.statusWork(peer));
    this.deliveryOnsets.patrol();
    if(custody){


      await yieldToIo();
      if(this.acquiring===custody)acquireRoutes(custody);
    }
  }
  private closeAcquisition():void{
    const custody=this.acquiring;if(!custody)return;
    this.acquiring=undefined;
    this.adapters.codex.releaseHandoff?.(custody);
    custody.close?.();
    for(const {memberId} of custody.offers)if(this.startupRoutes.claiming(memberId))this.startupRoutes.finish(memberId);
  }
  private armSchedulers(caughtUp?:ReadonlySet<string>):void{

    this.lastReconcile=Date.now();
    const replayAgy=agyClosurePatrol(this.store,this.home);
    let patrolAt=performance.now();
    const tick=()=>this.perf.measure('patrol','scheduler',()=>{
      if(this.producersPaused)return;

      if(!this.handoff)this.upgradeFence?.beforePoll();
      const ready=new Set<string>(),due=new Set<string>();
      let nextCheck=Infinity;
      const recheck=(at:number)=>{nextCheck=Math.min(nextCheck,at);};
      const targets=withRuntimeObservation(this.home,()=>this.store.withObservation(()=>{
        const targets=this.deliveryCandidates();
        for(const id of targets){
          if(this.deliveryMayAdvance(id,recheck)){ready.add(id);continue;}
          if(!this.store.faults.sync('queued_recovery_due:'+id,()=>{
            if(this.memberLifecycle.queuedRecoveryDue(id,recheck))due.add(id);
          }))recheck(0);
        }
        return targets;
      }));
      const now=performance.now();
      if(now>=patrolAt){
        patrolAt+=5000*(1+Math.floor((now-patrolAt)/5000));
        if(!this.startupActive){
          this.store.faults.sync('condition_clock',()=>this.runtimeHealth.conditions.clock.sample());
          this.store.patrolClosedDeliveries(replayAgy);
          this.deliveryOnsets.patrol();
        }

        if(this.pumping||!this.store.faults.ready('pump'))this.background('member_recovery_tick',()=>Promise.all(this.schedulePairedRecoveries(targets).values()));
        this.background('managed_exits',()=>this.memberLifecycle.observeManagedExits());
        if(this.agyPluginSync?.due())this.background('agy_plugin_sync',()=>this.agyPluginSync!.poll());
        this.background('timer_pump',()=>this.pump());
      }else{
        for(const id of due)this.wakeQueuedRecovery(id,true);
        if(ready.size)this.background('timer_pump',()=>this.pump(ready));
      }
      observeBrokerReachable(this.home);

      const patrolIn=Math.max(1,Math.ceil(patrolAt-performance.now()));
      const fast=ready.size||due.size||nextCheck-Date.now()<patrolIn;
      if(!this.producersPaused)this.timer=setTimeout(tick,fast?Math.min(1000,patrolIn):patrolIn);
    });
    tick();
    this.background('reconcile',()=>this.reconcile(undefined,caughtUp));
  }
  private queuedDelivery(id:string,accepted?:boolean):boolean{
    const target=this.store.getPeer(id);
    if(accepted===true)return !target||!this.providerPauses.waiting(target);
    let queued=false;
    this.store.faults.sync('delivery_queued:'+id,()=>{
      const pending=accepted===undefined&&this.store.hasPendingPairMessage(id)||
        target?.host==='codex'&&!!target.sessionId&&(this.codexDirect.pending(id)||this.subagentCompletions.pending(target))&&this.store.pairFor(id)?.paused===false;
      queued=pending&&(!target||!this.providerPauses.waiting(target));
    });
    return queued;
  }
  private deliveryCandidates():Set<string>{
    const targets=new Set<string>();
    this.store.faults.sync('timer_pending',()=>{for(const id of this.store.pendingRecipients())targets.add(id);});
    this.store.faults.sync('delivery_candidates',()=>{
      for(const pair of this.store.pairs())if(!pair.paused&&!targets.has(pair.codex)&&this.queuedDelivery(pair.codex,false))targets.add(pair.codex);
    });
    return targets;
  }
  private wakeScope(peer:Peer,endpoint:Endpoint,pair:Pair):string{
    return codexWakeScope(peer,endpoint,pair);
  }
  private subagentWakeAnchor(peer:Peer,endpoint:Endpoint,pair:Pair){
    const batch=this.subagentCompletions.pairBatch(peer);
    if(!batch||this.codexDirect.continuationUncertain(peer,endpoint,pair.id))return;

    const wake=this.codexWake.status(peer.id);
    if(wake?.scope===this.wakeScope(peer,endpoint,pair)&&this.codexWake.pickupPending(peer.id,wake))return;
    return batch;
  }

  private claudeSubmissionHeld(peer:Peer):boolean{
    return peer.host==='claude'&&(this.modOperations.blocksDelivery(peer)||
      this.memberLifecycle.blocksDeliveryActivation(peer.id)||claudeAutoHolds(this.store,peer));
  }

  private claudeDeliveryAllowed(peer:Peer,endpoint:Endpoint):boolean{
    const current=this.store.getPeer(peer.id),active=current&&this.store.endpoint(peer.id);
    return !!current&&!this.producersPaused&&this.enabled(current.id)&&!this.claudeSubmissionHeld(current)&&!this.profileCoordination.deferClaudeDelivery(current.id)&&!this.providerPauses.waiting(current)&&current.owner===peer.owner&&current.sessionId===peer.sessionId
      &&this.memberLifecycle.ownedClaudeLaunchReady(current)&&!this.store.bindings.current(current.id)?.transitioning
      &&!!active&&active.epoch===endpoint.epoch&&active.address===endpoint.address&&active.mode===endpoint.mode
      &&active.pid===endpoint.pid&&active.procStart===endpoint.procStart&&active.bindingEpoch===endpoint.bindingEpoch;
  }
  private deliveryTarget(id:string,queuedAnchor?:string|null,recheck?:(at:number)=>void):{peer:Peer;endpoint:Endpoint}|undefined{
    const peer=this.store.getPeer(id);
    if(!peer?.sessionId||this.memberLifecycle.retryPending(id,recheck)||this.providerPauses.waiting(peer))return;
    const pair=this.store.pairFor(id);
    if(!pair||pair.paused)return;
    const endpoint=this.store.endpoint(id);
    if(!endpoint?.active||!this.incidents.canAttempt(peer,endpoint,recheck))return;
    if(peer.host==='codex'){
      if(!this.codexWakeAllowed(peer,endpoint,pair.id,recheck))return;
      if(this.codexWakeWork.has(id)||this.subagentCompletions.blocked(peer,'delivery')){recheck?.(0);return;}
      const scope=this.wakeScope(peer,endpoint,pair),hasMail=()=>queuedAnchor===undefined?!!this.store.firstPendingId(id):!!queuedAnchor;
      if(endpoint.mode==='embedded'&&!endpoint.daemon){
        if(this.config.compatibilityWake!=='notify'||!(endpoint.configHome??this.config.codexHome)){recheck?.(0);return;}
        if(!this.wakeSignals.ready(id,scope,recheck))return;
        if(!hasMail()&&!this.subagentCompletions.pairBatch(peer))return;
      }else{
        if(endpoint.daemon&&!this.daemons.wakeMayAdvance(peer,endpoint,recheck))return;
        const batch=this.subagentWakeAnchor(peer,endpoint,pair);
        if(batch){if(!this.codexWake.ready(id,scope,batch,recheck))return;}
        else if(localCodexEndpoint(this.home,endpoint.address)){
          const mail=hasMail();
          if(!mail&&!this.codexDirect.pending(id)||!this.codexDirect.ready(peer,endpoint,pair.id,mail,recheck))return;
        }else if(queuedAnchor===null||!this.codexWake.pairPickup(id,scope,queuedAnchor,recheck))return;
      }
    }else{
      if(this.producersPaused||this.modOperations.blocksDelivery(peer)||!this.enabled(pair.claude)||!this.enabled(pair.codex)||['offline','paused','needsHuman'].includes(peer.state))return;
      const hold=this.memberLifecycle.deliveryActivationHold(id);
      if(hold){if(hold==='restart_in_progress')recheck?.(0);return;}
      if(endpoint.pendingContext||this.store.bindings.current(id)?.transitioning){recheck?.(0);return;}
      if(claudeAutoHolds(this.store,peer)||this.profileCoordination.deferClaudeDelivery(id))return;
      const child=process.platform==='linux'&&peer.owner==='nxbridge'?claudeChild(this.home,id):undefined;
      if(child?.phase==='handoff'){recheck?.(0);return;}
      if(child?.phase==='user')return;
    }
    return{peer,endpoint};
  }
  private deliveryMayAdvance(id:string,recheck?:(at:number)=>void):boolean{
    if(!this.store.faults.ready('delivery:'+id)||!this.store.faults.ready('member_recovery:'+id)){recheck?.(0);return false;}
    let ready=false;
    if(!this.store.faults.sync('delivery_ready:'+id,()=>{
      if(this.startupBlocked(id)){recheck?.(0);return;}
      ready=!!this.deliveryTarget(id,undefined,recheck);
    }))recheck?.(0);
    return ready;
  }
  private recordCodexReady(peer:Peer,address?:string):void{
    if(this.producersPaused)return;
    this.store.faults.sync('delivery_native_ready:'+peer.id,()=>{
      const member=this.store.cooperationFor(peer.id),endpoint=member?this.store.endpoint(peer.id):undefined;
      if(!member||!endpoint||address!==undefined&&endpoint.address!==address)return;
      if(member.kind==='room'){this.roomServices?.runtime.nativeReady(peer,endpoint);return;}
      this.codexDirect.nativeReady(peer,endpoint,member.id);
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
      const ready=withRuntimeObservation(this.home,()=>this.store.withObservation(()=>
        new Set(ids.filter(id=>this.queuedDelivery(id)&&this.deliveryMayAdvance(id)))));
      if(ready.size)await this.pump(ready);
    })());
  }
  private wakeQueuedRecovery(id:string,due=false):void{
    this.background('queued_member_recovery:'+id,async()=>{
      if((due||this.memberLifecycle.queuedRecoveryDue(id))&&await this.memberLifecycle.schedulePairedRecovery(id,true))this.wakeScheduledDelivery(id);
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
  private disconnected(address:string,originals?:Endpoint[]):void{
    for(const ep of this.store.endpoints())if(ep.active&&ep.mode==='app-server'&&ep.address===address){
      if(originals&&!originals.some(original=>sameNativeEndpoint(original,ep)))continue;
      if(!this.enabled(ep.peerId))continue;
      const peer=this.store.peer(ep.peerId);
      this.identities.invalidate(peer.id);
      this.memberLifecycle.rememberDisconnect(peer,ep,peer.sessionId?this.health.get(ep.address,peer.sessionId):undefined);
      this.codexInput.disconnected(peer,ep);
      this.store.saveEndpoint({...ep,active:false});

      if(!['offline','paused','needsHuman'].includes(peer.state))this.store.updatePeer(peer.id,{state:'offline'});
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
      const peers=new Map<string,Peer>(),sessions=new Map<string,string|null>();
      for(const peer of this.store.peers()){peers.set(peer.id,peer);sessions.set(peer.id,peer.sessionId);}
      for(const id of this.codexTranscriptDiscovery.keys())if(!sessions.has(id))this.codexTranscriptDiscovery.delete(id);
      this.profileCoordination.prune(sessions);this.managedRecovery.prune(sessions);
      this.runtimeHealth.prune(sessions);this.turnEndEvidence.prune(sessions);this.subagentCompletions.prune(sessions);
      this.codexWake.history.prune(sessions);
      const endpoints=this.store.endpoints();
      const addresses=new Set(endpoints.filter(endpoint=>endpoint.active).map(endpoint=>endpoint.address));
      for(const address of this.providerRetries.keys())if(!addresses.has(address))this.providerRetries.delete(address);
      this.roomServices?.prune(sessions,endpoints);
      this.agyForeground?.prune(endpoints);
      this.codexHooks.prune(peers,endpoints);
      this.daemons.prune(sessions,endpoints);
      this.health.prune(new Set(endpoints.flatMap(endpoint=>sessions.get(endpoint.peerId)?[this.health.key(endpoint.address,sessions.get(endpoint.peerId)!)]:[])),Date.now()-({...DEFAULT_RETENTION,...this.config.retention}).maintenanceIntervalMs);
      this.adapters.codex.prune?.(sessions,endpoints);
      if(this.lastMaintenance>=this.nextEmbeddedWindowCheck)this.background('embedded_windows',()=>{
        this.nextEmbeddedWindowCheck=this.lastMaintenance+60000;
        return this.checkEmbeddedWindows(peers,endpoints);
      });
    });
    this.roomServices?.nativeUser.pruneFeedback(this.lastMaintenance);
    if(this.roomServices)this.background('room_image_retention',()=>this.roomServices?.images.collectExpired(this.lastMaintenance));
    if(!this.recordMaintenance){
      const referencedPeers=new Set<string>(Object.keys(this.memberLifecycle.retirements()));
      for(const id of this.store.ownedModRefreshMembers())referencedPeers.add(id);
      for(const family of ['claudeReplacementStage','claudeReplacementRetire','claudeReplacementCustody','roomDeletionStage','roomDeletionCustody'])
        for(const key of this.store.settingKeys(family))referencedPeers.add(key.split(':')[1]!);
      for(const peer of this.store.peers()){
        const recovery=this.managedRecovery.get(peer.id),intent=implicitPartner(this.store,peer.id);
        if(this.store.cooperationFor(peer.id)||recovery&&recovery.state!=='closed'||detachedFormationLaunch(this.store,peer.id))referencedPeers.add(peer.id);
        if(intent&&implicitPartnerMayHaveStarted(intent))referencedPeers.add(intent.peerId);
      }
      const {signal}=this.maintenanceAbort;
      this.recordMaintenance=pruneDeadProcessRecords(this.home,{retention:this.config.retention,referencedPeers,signal}).then(result=>{
        if(signal.aborted)return;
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
  private requireNativeTarget(peer:Peer,epoch:number):void{
    this.nativeControls.check(epoch);
    if(this.producersPaused)throw new BridgeError('handoff_retry','协调器正在交接，原生操作尚未提交。');
    if(peer.host==='codex'&&this.nativeTargetBlocked(peer.id))
      throw new BridgeError('starting','目标会话正在恢复，暂不能更改原生会话。');
  }
  private nativeTargetBlocked(id:string):boolean{
    if(this.startupRoutes.blocked(id))return true;
    const endpoint=this.store.endpoint(id);
    return endpoint?.mode==='app-server'&&this.adapters.codex.claimingHandoff?.(endpoint.address)===true;
  }
  private startupRecoveryBlocked(id:string):boolean{
    const target=this.store.pairFor(id)?.codex??id;
    if(!this.startupRoutes.blocked(target))return false;
    if(this.startupRoutes.claiming(target))return true;
    const route=this.memberLifecycle.ownedCodexRoute(target);

    return !!route&&this.adapters.codex.hasSubscription(route.peer,route.endpoint);
  }
  private async track<T>(work:()=>Promise<T>,questionWait=false):Promise<T>{
    this.admitted++;
    if(questionWait)this.questionWaits++;
    try{return await work();}finally{this.admitted--;if(questionWait)this.questionWaits--;}
  }
  private get workPending():boolean{return this.pendingWork().length>0;}
  private pendingWork():string[]{
    const work={
      admitted:this.admitted,pump:this.pumping,lifecycle:this.lifecycle.size,members:this.memberLifecycle.pending,reconciling:this.reconciling.size,
      health:this.runtimeHealth.pending,providers:this.providerPauses.pending,maintenance:this.recordMaintenance,wake:this.codexWakeWork.size,
      subscriptions:this.codexSubscriptionChecks.size,observations:this.codexObservationChecks.size,hooks:this.hookChecks.size,
      codexHooks:this.codexHooks.pending,startup:this.startupCatchups.size,turnEnds:this.turnEnds.pending,
      admission:this.engineAdmission?.pending,hosts:this.formationHosts?.pending,rooms:this.roomFormation?.pending,
    };
    return Object.entries(work).filter(([,pending])=>pending).map(([name])=>name);
  }
  enableRooms(options:Pick<RoomCoordinatorPorts,'imageAttachments'|'snapshot'|'readBody'> & {
    admitRoster?:(change:RoomRosterChange,operation:RelationshipOperation)=>void;
    rosterChanged?:RoomCoordinatorPorts['rosterChanged'];
    pump?:(pending:ReadonlySet<string>)=>Promise<void>;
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
      ownedClaudeLaunchFailure:peer=>this.memberLifecycle.ownedClaudeLaunchFailure(peer),
      memberHealth:peer=>{
        const health=this.agyProviderHealth(peer)??this.runtimeHealth.peerHealth(peer,true);
        if(health)return{state:health.state,completion:health.completion,modelRequest:health.modelRequest};
      },
      providerFacts:peer=>this.providerFacts(peer),
      unavailableRecommendations:peer=>this.profiles.view(peer).unavailable_recommendations,
      memberFactsChanged:(room,change)=>this.roomMemberFactsChanged(room,change),
      readBody:options.readBody??(message=>this.references.roomMessage(message)),
      snapshot:(context,saved,actor)=>{
        if(context.room.kind==='room'&&!saved.reused)this.turnEnds.sent(context.peer,actor.turnId);
        if(options.snapshot)options.snapshot(context,saved,actor);
        else this.references.snapshot(saved.message,this.references.expand(context.peer,saved.message.body));
      },
      authorizeRoster:(_change,actor,raw)=>{
        if(!actor)return;
        if(actor.host!=='claude'||actor.via)throw new BridgeError('pairing_human_origin_required','房间成员调整需要当前 Claude 原生输入框确认。');
        const proof=z.object({composer_credential:z.unknown().optional()}).parse(raw??{});
        this.requireComposer(actor,proof.composer_credential);
      },
      changeRoster:(change,members,work,actor)=>this.changePair(async()=>{
        const operation=await this.rosterAttachment(change,actor);
        options.admitRoster?.(change,operation);
        if(change.action==='create')return this.takeovers.detached.acquire(change.peerIds,work);
        if(change.action==='join'){

          const peer=actor&&this.actor(actor),seat=peer&&this.store.cooperationFor(peer.id);
          const request=peer?.sessionId&&seat?.membershipId&&seat.id===change.roomId?
            {peerId:peer.id,sessionId:peer.sessionId,membershipId:seat.membershipId,roomId:seat.id,
              revision:change.revision,target:change.peerId}:undefined;
          return this.takeovers.detached.acquire([change.peerId],work,request);
        }
        if(change.action!=='resume')return work();
        return this.store.transaction(()=>{
          const room=work();
          const retried=members.filter(id=>recheckFormationCreation(this.store,id));
          for(const id of retried)this.memberLifecycle.launchInputsChanged(id);
          if(retried.length)this.store.afterCommit('room_activation_retry',()=>queueMicrotask(()=>void this.pump()));
          return room;
        });
      },change.action==='create'?'room-admin':change.roomId,members),
      rosterChanged:(room,ids)=>{
        if(room.kind==='room'&&!room.archived)this.turnEnds.roomBudget.initialize(room.id);
        this.questions.sweep();
        this.memberLifecycle.cancelRetirements(ids.filter(id=>!!this.store.cooperationFor(id)));
        const detached=ids.filter(id=>this.store.peer(id).host!=='agy'&&detachedFormationLaunch(this.store,id));
        const release=detached.length?this.memberLifecycle.queueRetirements(detached):[];
        options.rosterChanged?.(room,ids);
        this.store.afterCommit('room_roster',()=>{
          this.claudeReplacements.rosterChanged(room.id);
          this.deletedSessions.rooms?.rosterChanged(room.id);
          if(release.length)this.background('formation-retirement:'+room.id,()=>this.memberLifecycle.releaseOwned(release));
          queueMicrotask(()=>void this.pump());
        });
      },
    });
  }
  installRoomSupport(rules?:MemberRulesComposer,ownedBroker=false):void{
    if(this.roomServices)return;
    const foreground=new AgyForegroundBindings(this.store,this.config,this.home,this.takeovers,()=>this.roomServices?.instructions.revision);

    const recordRoster=(ids:readonly string[])=>this.store.afterCommit('agy_roster_record',()=>{
      for(const id of ids)this.store.faults.sync('agy_foreground_record:'+id,()=>foreground.record(this.store.peer(id)));
    });
    this.agyForeground=new AgyForeground(this.store,this.config,async(input,deadline,root,image)=>{
      const peer=await foreground.register(input,deadline,image);
      foreground.record(peer,root);
      return peer;
    });
    const services:RoomServices=this.roomServices=new RoomServices(this.store,this.config,this.adapters,this.home,{
      ownedBroker,
      historyMissing:peer=>this.deletedSessions.availability.held(peer.id),
      incidents:this.incidents,
      patrolReads:this.runtimeHealth.patrolReads,
      wakeAdmission:this.roomWakeAdmission,
      syncTip:peer=>this.communicationTips.syncTip(peer,this.config.syncTipMinutes),
      usage:(peer,tokens)=>this.communicationTips.cooperation.usage(peer,{tokens,at:Date.now()}),
      compacted:(peer,id)=>this.communicationTips.cooperation.compacted(peer,id),
      exposeImages:(peer,endpoint,turnId,scopes)=>{if(scopes.length)this.observeCodexImageFailure(peer,endpoint,turnId);},
      allowed:(peer,endpoint,pickup)=>!this.producersPaused&&this.enabled(peer.id)&&!this.startupBlocked(peer.id)
        &&!this.modOperations.blocksDelivery(peer)
        &&(peer.host!=='claude'||pickup===true||!this.profileCoordination.deferClaudeDelivery(peer.id))
        &&(peer.host!=='codex'||!identityHold(this.store,peer,endpoint)&&(pickup===true||!this.codexInput.observing(peer,endpoint,true)))
        &&!['paused','needsHuman','offline'].includes(peer.state)&&!hostingGate(this.store,peer)
        &&!this.memberLifecycle.isPreparing(peer.id)&&!this.memberLifecycle.blocksDeliveryActivation(peer.id)
        &&this.memberLifecycle.ownedClaudeLaunchReady(peer)
        &&(!this.takeovers.get(peer.id)||pickup===true&&(peer.host==='codex'?observedCodexTakeoverWindow(this.store,peer,endpoint):peer.host==='agy'&&foreground.takeoverPickup(peer,endpoint)))
        &&this.store.endpoint(peer.id)?.epoch===endpoint.epoch,
      recover:peer=>this.memberLifecycle.prepareRoomMember(peer),body:message=>this.references.roomMessage(message),
      launchHeld:peer=>this.memberLifecycle.roomLaunchHeld(peer),
      contextObserved:(peer,turnId,originalIds,receiptIds)=>{
        if(peer.host==='agy'&&turnId&&originalIds)this.agyForeground?.observedTasks(peer,turnId,originalIds);
        const endpoint=peer.host==='codex'&&currentMemberEndpoint(this.store,peer);
        if(endpoint&&turnId)for(const id of originalIds??[])this.turnEndEvidence.observedMessage(peer,endpoint,turnId,id);
        if(turnId&&receiptIds?.length)this.roomServices?.replyDuties.observed(peer,turnId,receiptIds);
      },
      codexDirectCapable:address=>localCodexEndpoint(this.home,address),
      watchCodexIdentity:(peer,endpoint)=>this.identities.watch(peer,endpoint),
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
      wakeCodex:(peer,endpoint,guard,anchors,admit)=>this.signalRoomCodexWake(peer,endpoint,guard,anchors,admit),
      ownChildrenPending:peer=>!!this.subagentCompletions.pairBatch(peer)&&!this.subagentCompletions.blocked(peer),
      wakeOwnChildren:(peer,endpoint,guard)=>this.signalRoomSubagentWake(peer,endpoint,guard),
      codexWakeBlocked:peer=>this.subagentCompletions.blocked(peer,'delivery'),
      providerPaused:peer=>this.providerPauses.waiting(peer),
      passiveWakePolicy:()=>this.config,
      wakeWork:work=>this.producersPaused?[]:roomWakeWork(this.store,work,this.config),
      prepareProfile:peer=>this.syncPartnerProfile(peer.id),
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
      userRequestEnded:(origin,id,roomId,withdrawn,feedback)=>{
        this.deliveryHealth.cancel(roomId,origin.peerId,id);
        if(feedback)this.enqueueRoomNotice(origin.peerId,'unapplied:'+id,feedback,'native_withdrawn',false);
        if(withdrawn&&currentUserMembership(this.store,origin,roomId))
          this.enqueueRoomNotice(origin.peerId,'withdrawn:'+id,nativeRequestWithdrawal(withdrawn.kind,false,withdrawn.sessionChanged).en,'native_withdrawn',false);
      },
      deliveryHeld:(message,delivery,code,recoveryPossible,failure)=>{
        if(!this.deliveryNoticeCurrent(message,delivery))return;
        const status=failure&&this.roomServices?.agy.status(message.roomId);
        const pause=status?.providerPause;
        const resume=pause?.kind==='provider_error'&&pause.resumeAt&&pause.failureTurnId===failure?.turnId?
          {at:pause.resumeAt,review:status?.providerReviewPending}:undefined;
        this.enqueueRoomNotice(message.senderId,'agy:'+message.id+':'+delivery.membershipId+':'+delivery.attempts,
          deliveryHeldNotice({id:message.id,code,label:this.store.peer(delivery.peerId).name,resume,
            outcome:delivery.state==='contextObserved'?'contextObserved':delivery.state==='refused'?'refused':'unknown',recoveryPossible,failure}),'delivery_terminal',true,{subjectId:delivery.peerId});
      },
      agyDeliveryObserved:(roomId,message,delivery)=>{
        this.deliveryHealth.cancel(roomId,message.senderId,'agy:'+message.id+':'+delivery.membershipId+':'+delivery.attempts);
      },
      recoveryBlocked:(senderId,route,code,retryId)=>this.enqueueRoomNotice(senderId,'agy-recovery:'+route.generation+':'+code,agyRecoveryBlockedNotice(code,retryId,route.memberId),'delivery_terminal',true,{subjectId:route.memberId}),
      recoveryFacts:route=>this.recovery.facts({host:'agy',memberId:route.memberId,sessionId:route.sessionId,callId:randomUUID()})?.text,
      notices:(peer,_endpoint,draining)=>this.roomNotices(peer,draining),prepareNotice:(peer,id,ready,visible)=>this.prepareRoomNotice(peer,id,ready,visible),
      pendingNoticeReceipts:(roomId,peerId)=>this.deliveryHealth.pendingNoticeReceipts(roomId,peerId),
      prepareWorkNotice:(peer,maxBytes)=>this.prepareRoomWorkNotice(peer,maxBytes),
      wakeNotice:(peer,maxBytes,admit)=>this.prepareRoomWakeNotice(peer,maxBytes,admit),
      pauses:this.providerPauses.ledger,pauseChanged:()=>this.providerPauses.changed(),
      profileSource:peer=>this.profiles.effectiveModelSource(peer),
      modelObserved:(peer,model)=>this.profiles.modelObserved(peer,model),
      agyProfileResumed:(peer,open)=>this.profiles.agyResumed(peer,open),
      modelSelectionProtected:peer=>this.profiles.modelSelectionProtected(peer),
      profilePending:peer=>{const intent=this.profiles.intent(peer);return intent?.status==='pending'&&hasProfile(intent.requested);},
      memberViews:roomId=>this.roomCoordinator?.memberViews(roomId,'agy')??[],
      replyOwed:(memberId,id,message,roomCompletionTurn,subjectId)=>{
        this.enqueueRoomNotice(memberId,id,message,'reply_owed',false,{retainUntilReconciled:true,roomCompletionTurn,subjectId});
      },
      noticeOutcome:(peer,id,state,roomId,attempt,error)=>{this.deliveryHealth.acknowledge(roomId,peer.id,id,state,error,attempt);},
      noticeCurrent:(roomId,peerId,id,attempt,phase)=>{
        const view=this.roomNoticeView(this.store.peer(peerId),false);
        return view?.room.id===roomId&&this.deliveryHealth.submissionCurrent(roomId,peerId,id,attempt,phase,view.visible);
      },
      noticeCanContinue:(peer,id,attempt)=>{
        const view=this.roomNoticeView(peer);
        return !!view&&this.deliveryHealth.recordedCanWake(view.room.id,peer.id,id,n=>!n.retryWake&&view.visible(n),attempt??null);
      },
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
      current:(q,origin,settling)=>!!currentUserMembership(this.store,origin,q.pairId,settling),
      presentation:(q,origin,localTool)=>{
        const peer=this.store.peer(origin.peerId);

        return q.userOnly&&!q.userAudience?{surface:peer.host==='claude'?'claude':'mcp',
          issue:supportsQuestionForm(q.items,peer.host==='claude'?'claude':'mcp')?undefined:'form_shape_unsupported'}:
          this.questionPresentation(peer,q,localTool);
      },
      present:(input,settle)=>services.nativeUser.present(input,settle),
      cancelPendingResult:q=>this.deliveryHealth.cancel(q.pairId,q.from,'question-result:'+q.id),
      returned:(q,origin)=>{
        const ask=this.store.peer(q.from),tool=ask.host==='claude'?'ask_user':'ask(audience=user)';
        const id='question-return:'+q.id;
        this.enqueueRoomNotice(q.from,id,`The user is back in their window. Your question ${q.id} (asked ${displayTimestamp(q.createdAt)}) expired unanswered. Check op for new input. Still needed? Use ${tool} with replaces_request_id=${q.id} and updated questions once, otherwise withdraw with the same id and withdraw=true, no questions. Never infer approval.`,'question_return',ask.owner!=='user');
        if(origin.peerId!==q.from)this.enqueueRoomNotice(origin.peerId,id,
          `Expired question ${q.id} from ${roomMemberName(ask)}. If the user's new input answers or changes it, relay via op as input only. Do not infer approval or open a form. The asker must confirm first.`,'question_return',false);
      },
      clearReturn:q=>{
        if(!q.returnedAt)return;
        const id='question-return:'+q.id,origin=q.userRouting?.origin??q.userOrigin;
        this.deliveryHealth.cancel(q.pairId,q.from,id);
        if(origin&&origin.peerId!==q.from)this.deliveryHealth.cancel(q.pairId,origin.peerId,id);
      },
      notify:(q,result,recipient=q.from)=>this.enqueueRoomNotice(recipient,
        (result.late_user_answer?'question-late:':q.userRouting?.plainTextRelay&&q.status==='pending'?'question-relay:':'question-result:')+q.id,
        JSON.stringify({type:'nxbridge.question_result',...result,expires_at:displayTimestamp(q.expiresAt),
          ...(q.userAudience==='inline'&&q.format==='agy'?{questions:q.items}:{}),
          ...(recipient===q.to&&q.source?.kind==='user_via_native'?{model_text:"The user answered in your window. Relay their decision via op."}:{})}),
        q.userRouting?.plainTextRelay&&q.status==='pending'?'question_relay':'question_result',this.store.peer(recipient).owner!=='user'),
    });
    const admission=this.engineAdmission=new RoomEngineAdmission(this.store,services.instructions,peer=>
      peer.state!=='needsHuman'&&!this.runtimeHealth.peerHealth(peer)?.humanRequests?.length
      &&!this.changingMembers.has(peer.id)&&!this.memberLifecycle.isPreparing(peer.id)&&!this.memberLifecycle.isRestarting(peer.id)
      &&!this.memberLifecycle.isRetiring(peer.id)&&!this.codexDirect.pending(peer.id)&&!this.codexWakeWork.has(peer.id)
      &&!this.reconciling.has(peer.id)&&!this.checkingCodexRoute(peer)
      &&!this.hookChecks.has(peer.id)&&!this.takeovers.get(peer.id)&&!this.takeoverPermissions.holdsDelivery(peer.id));
    const hosts=this.formationHosts=new RoomFormationHosts({store:this.store,config:this.config,home:this.home,profiles:this.profiles,
      agy:this.adapters.agy,prepareMember:peer=>this.memberLifecycle.prepareRoomMember(peer),
      launchHeld:(peer,activation)=>this.memberLifecycle.roomLaunchHeld(peer,activation),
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
        if(actor.host==='agy'&&raw===AGY_TYPED_PROOF)return;
        const proof=z.object({source:z.enum(['mod','mcp','terminal']),credential:z.unknown().optional()}).parse(raw);
        if(proof.source==='terminal')return;
        if(proof.source==='mod'&&actor.host==='claude'){
          if(this.composerVerified(actor,proof.credential))return;
          throw new BridgeError('composer_unverified','当前原生表单凭据已失效，请重新确认本窗口。');
        }

        if(proof.source==='mcp'&&actor.host==='codex'&&!actor.via)return;
        if(proof.source==='mcp'&&actor.host==='claude'&&!actor.via&&actor.binding){
          const bridge=z.object({bridge:processSchema}).safeParse(proof.credential);
          if(bridge.success){

            const currentForm=()=>{
              const peer=this.store.resolve(actor),endpoint=peer&&currentMemberEndpoint(this.store,peer);
              if(peer?.owner!=='user'||peer.kind!=='root'||peer.sessionId!==actor.sessionId||endpoint?.mode!=='claude-inbox'||
                endpoint.roomCapability!==1||endpoint.mcpForm!==true||!endpoint.mcpFormEpoch||endpoint.bridge?.pid!==bridge.data.bridge.pid||
                endpoint.bridge.procStart!==bridge.data.bridge.procStart)
                throw new BridgeError('formation_human_required','当前 Claude 主窗口或原生表单连接已改变，请在原窗口重新确认。');
              return endpoint.mcpFormEpoch;
            };
            const epoch=currentForm();
            return ()=>{
              if(currentForm()!==epoch)throw new BridgeError('formation_human_required','当前表单连接已改变，请在原窗口重新确认。');
              return epoch;
            };
          }
        }
        throw new BridgeError('formation_human_required','需要由当前窗口的用户在原生表单中确认组队。');
      },
      withRosterChange:(ids,work)=>this.changePair(async()=>work(),'room-formation',ids),
      admissionHold:(peer,hosts)=>{
        const partner=legacyPartnerHost(peer.host);
        if(partner&&hosts.includes(partner)&&this.implicitLaunchHeld(peer,true))return 'formation_launch_pending';
      },
      inventoryHold:(peer,host,room)=>formationLaunchPending(this.store,peer.id,host,room?.id)?'formation_launch_pending':undefined,
      assertRelationship:(peer,operation)=>this.windowRecovery.assertRelationship(peer,operation),
      blocksAutomaticRelationship:peer=>this.windowRecovery.blocksAutomaticRelationship(peer),
      attachment:(sources,targets)=>this.windowRecovery.attachment(sources,targets),
      recoveryChoice:peer=>this.windowRecovery.recoveryChoice(peer),
      confirmRecoveryChoice:(peer,stamp,targets)=>this.windowRecovery.confirmRecoveryChoice(peer,stamp,targets),
      syncInventory:async peer=>{await this.syncPendingWindows();await this.refreshDeletedHistory(peer);refreshRestoreObservations(this.store,true);},
      prepareDraft:(input,sender)=>this.prepareOwnImages(input,sender),
      validateContent:(input,sender)=>{
        const {body,refs}=roomImageSelection(input.message,input.image_refs);
        if(refs.length)services.images.validateFormationDraft(sender,input.actor,refs);
        this.references.expand(sender,body);
      },
      validateDraft:(input,sender,groups)=>this.requireRooms().validateFormationDraft(input,sender,groups),
      acceptDraft:input=>({message_id:this.requireRooms().send(input,this.actor(input.actor)).message.id}),
      rosterChanged:(ids,activations)=>{
        const room=activations[0]?.roomId;
        if(room){
          this.turnEnds.roomBudget.initialize(room);
          this.store.afterCommit('room_deletion_formation',()=>this.deletedSessions.rooms?.rosterChanged(room));
        }
        recordRoster(ids);
        this.questions.sweep();this.memberLifecycle.cancelRetirements(ids);
        const elected=new Set(activations.map(activation=>activation.peer.id));
        for(const activation of activations)for(const id of ids)if(!elected.has(id))
          this.enqueueRoomNotice(id,'member-joined:'+activation.member.id,memberJoinedText(roomMemberName(activation.peer)).en,'member_joined',false,{subjectId:activation.peer.id});
      },
    });
    this.agyPrompts=new AgyTypedPrompts(this.store,this.questions,this.roomFormation.formation,this.config,this.home);
    this.enableRooms({
      rosterChanged:(_room,ids)=>{recordRoster(ids);},
      imageAttachments:(peer,actor,refs,prepared)=>services.images.attachments(services.context(peer),actor,refs,prepared),
      snapshot:(context,accepted,actor)=>{this.references.snapshot(accepted.message,this.references.expand(context.peer,accepted.message.body));services.remember(accepted.message,actor);},
      pump:async pending=>{
        if(this.producersPaused)return;

        if(this.admitted===this.questionWaits&&!this.hookReceipts.size&&!this.pairChanges)
          for(const room of admission.poll())this.requireRooms().adopted(room);
        if(!this.startupActive)this.roomFormation!.poll(()=>!this.producersPaused);
        hosts.poll();services.poll(pending);
      },stop:async releaseOwned=>{await this.roomFormation!.drain();await hosts.drain();await services.stop(releaseOwned);},
      admitRoster:(change,operation)=>{
        const ids=change.action==='create'?change.peerIds:change.action==='join'?[...this.store.rooms.members(change.roomId).map(member=>member.peerId),change.peerId]:[];
        const peers=ids.map(id=>this.store.peer(id));
        for(const peer of peers)this.windowRecovery.assertRelationship(peer,operation);
        if(peers.filter(peer=>peer.host==='agy').length>1)throw new BridgeError('agy_room_duplicate','每个房间只能有一个 Gemini 成员。');
        for(const peer of peers){requireHostEnabled(this.config,peer.host);requireMemberEnabled(this.store,peer);}
        const joining=change.action==='join'?this.store.peer(change.peerId):undefined;
        for(const peer of peers){
          const hosts=joining&&joining.id!==peer.id?[joining.host]:peers.filter(member=>member.id!==peer.id).map(member=>member.host);
          const held=this.roomFormation!.formation.outsideHold(peer,hosts);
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
    const available=surface==='claude'?(localTool||!!endpoint&&
      (endpoint.questionSupport===true||!!endpoint.modRevision&&endpoint.nativeSession?.interactive===true)&&
      this.modReads.composer(peer.id,endpoint.epoch)):peer.host!=='claude'&&
      currentMemberEndpoint(this.store,peer)?.mcpForm===true;
    const mod=surface==='claude'?(!endpoint?.modRevision&&endpoint?.questionSupport!==true?'missing':endpoint?.modRevision!==MOD_REVISION?'stale':'loaded'):undefined;
    return{surface,toolOnly,...(available?{}:{issue:'window_form_unavailable',mod,
      ...(surface==='claude'&&endpoint?.manualReload!==undefined?{manualReload:endpoint.manualReload}:{})})};
  }
  private deliveryNoticeCurrent(message:RoomMessage,delivery:RoomDelivery):boolean{

    if(isPassiveRoomCopy({message,delivery})||!this.enabled(message.senderId)||!this.enabled(delivery.peerId))return false;
    const sender=this.store.cooperationFor(message.senderId),recipient=this.store.cooperationFor(delivery.peerId);
    return sender?.id===message.roomId&&sender.membershipId===message.senderMembershipId&&
      recipient?.id===message.roomId&&recipient.membershipId===delivery.membershipId;
  }
  private enqueueRoomNotice(peerId:string,id:string,message:string,kind:string,wake=true,fields:Pick<RuntimeNotice,'retainUntilReconciled'|'scope'|'roomCompletionTurn'|'subjectId'|'detachedJoin'>={}):boolean{
    const peer=this.store.peer(peerId),room=this.store.cooperationFor(peerId);if(!room)return false;
    const pair=room.kind==='pair'?this.store.pairFor(peerId):undefined;
    const saved=this.deliveryHealth.enqueue(room.id,peerId,{id,message,kind:'room:'+kind,state:'pending',tier:wake?4:3,wake,
      scope:pair?this.runtimeHealth.noticeScope(pair,peer):this.roomNoticeScope(peer),factKey:id,consumesNoticeCredit:false,...fields});
    this.store.afterCommit('room_notice',()=>queueMicrotask(()=>void this.pump()));
    return saved;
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
    const retries=new Map<string,boolean>();
    const approvals=new Map<string,ReturnType<typeof roomClaudeApprovalStatus>>();
    const approval=(id:string)=>{
      if(!approvals.has(id))approvals.set(id,roomClaudeApprovalStatus(this.store,this.config,id));
      return approvals.get(id);
    };
    const resolved=(notice:RuntimeNotice)=>{
      if(notice.kind==='room:claude_approval_timeout')return approval(notice.id)==='cancelled';
      if(notice.kind==='room:broker_degraded')return notice.factKey!==this.store.faults.degradation()?.id;
      if(roomManualCopyResolved(this.store,notice))return true;
      if(notice.kind==='room:delivery_terminal')return claudeRefusalResolved(this.store,notice.id);
      if(isRetryPickup(notice)){
        if(!retries.has(notice.id))retries.set(notice.id,!room.membershipId||
          !currentRetryText(this.store,peer,room.membershipId,notice.id));
        return retries.get(notice.id)!;
      }
      return notice.kind==='room:reply_owed'&&
        !(replyNotices??=this.roomServices?.replyDuties.currentNoticeIds(peer.id)??new Set<string>()).has(notice.id);
    };
    const left=(notice:RuntimeNotice)=>notice.kind==='room:member_facts'&&
      !(members??=new Set(this.store.rooms.members(room.id).map(member=>member.id))).has(notice.id.split(':')[1]!);
    const joinResult=(notice:RuntimeNotice)=>{
      const join=notice.detachedJoin;
      if(!join)return;
      if(join.revision!==this.store.rooms.room(room.id)?.revision||this.store.cooperationFor(join.target))return 'obsolete';
      return join.needsQuiet?this.takeovers.detached.notice(join.target,notice.id):'ready';
    };
    const obsoleteRelay=(notice:RuntimeNotice)=>notice.kind==='room:question_relay'&&!native.visible(notice);

    const endedRequest=(notice:RuntimeNotice)=>notice.kind==='room:native_user'&&!requests.has(notice.id)&&!nativeUser?.hasRequest(notice.id);

    if(reconcile){
      refreshHealth(this.store,apply=>{
        const ended=busyReplyResolved(this.store,peer.id);
        this.deliveryHealth.resolveRetainedWhere(room.id,peer.id,n=>resolved(n)||ended(n),apply);
      });
      const subjects=new Set<string>();
      this.deliveryHealth.cancelWhere(room.id,peer.id,notice=>{
        if(isGroupHealthWake(notice.kind))subjects.add(notice.kind!.split(':')[2]!);
        return isRoomHealthNotice(notice)&&
          (notice.scope!==scope||endedRequest(notice)||left(notice)||obsoleteRelay(notice)||joinResult(notice)==='obsolete'||
            (isRetryPickup(notice)||notice.kind==='room:delivery_terminal'||notice.kind==='room:claude_approval_timeout')&&resolved(notice));
      });
      if(subjects.size)this.withNoticeObservation(()=>this.runtimeHealth.recheckRoomHealthNotices(room.id,peer,subjects));
    }
    const busyVisible=busyReplyView(this.store,this.communicationTips.cooperation,peer.id);
    return{room,scope,nativePending:requests.size>0,visible:(notice:RuntimeNotice)=>{
      if(!isRoomHealthNotice(notice)||notice.scope!==scope||left(notice)||resolved(notice)||obsoleteRelay(notice)||!busyVisible(notice))return false;
      if(notice.kind==='room:claude_approval_timeout')return approval(notice.id)==='ready';
      if(isRetryPickup(notice))return !room.paused&&this.enabled(peer.id)&&!!currentMemberEndpoint(this.store,peer)&&
        !assertedTakeover(this.store,peer.id)&&!this.providerPauses.waiting(peer);
      if(notice.detachedJoin)return joinResult(notice)==='ready';
      if(notice.kind==='room:reply_owed'&&this.providerPauses.waiting(peer))return false;
      if(notice.kind!=='room:native_user')return true;
      return native.visible(notice);
    }};
  }
  private roomNotices(peer:Peer,draining?:true):RuntimeNotice[]{
    const member=this.store.cooperationFor(peer.id);
    if(!member||!this.roomServices?.nativeUser.hasPending(peer.id)&&!this.deliveryHealth.needsReconciliation(member.id,peer.id))return[];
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
      return admitted?[{...admitted,recheckOnDrop:true}]:[];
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
    const visible=(notice:RuntimeNotice)=>(isGroupHealthWake(notice.kind)||isRetryPickup(notice))&&view.visible(notice)&&this.deliveryHealth.canWake(peer.id,notice);
    const offered=this.deliveryHealth.peek(view.room.id,peer.id,false,visible,maxBytes)[0];
    if(offered){
      return admit?this.deliveryHealth.prepare(view.room.id,peer.id,offered.id,view.scope,false,true,true,visible,maxBytes):offered;
    }
    const owed=(notice:RuntimeNotice)=>notice.kind==='room:reply_owed'&&view.visible(notice);
    const pending=this.deliveryHealth.peek(view.room.id,peer.id,false,owed)[0];
    if(!pending)return;
    const projected=this.roomWakeAdmission.present(peer,pending),id=projected.wakeComponentIds?.[0];
    if(!id)return;
    if(!admit)return projected;
    const ready=this.deliveryHealth.prepare(view.room.id,peer.id,id,view.scope,false,false,true,owed,maxBytes);
    return ready&&this.roomWakeAdmission.present(peer,ready);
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
  private pendingRoomProjection(peer:Peer,namespace?:Endpoint['mcpNamespace']):PendingInboxProjection|undefined{
    if(!['root','fork'].includes(peer.kind)||!this.enabled(peer.id)||assertedTakeover(this.store,peer.id)||hostingGate(this.store,peer)||this.takeoverPermissions.holdsDelivery(peer.id)||['paused','needsHuman'].includes(peer.state))return;
    return roomPendingProjection(this.store,peer,undefined,undefined,namespace);
  }
  private messagePendingHint(actor:Actor,hint_deadline?:number):Record<string,unknown>{
    const peer=this.store.resolve(actor);
    if(peer)this.traffic.record(peer.id,'hint');
    if(!peer||!['root','fork'].includes(peer.kind)||actor.via||!this.enabled(peer.id))return{};
    if(assertedTakeover(this.store,peer.id)||hostingGate(this.store,peer)||this.takeoverPermissions.holdsDelivery(peer.id)||['paused','needsHuman'].includes(peer.state)||hint_deadline!==undefined&&Date.now()>=hint_deadline)return{};
    const scope=this.store.cooperationFor(peer.id);
    if(scope?.kind==='room'){
      const unread=scopedRoomPendingProjection(this.store,peer,scope);
      if(unread)return{unread_pending:unread};
      return this.staleDeliveryPending(peer)?{pending_inbound:deliveryNoticePickup(this.store,peer)}:{};
    }
    const hint=this.store.hasPendingPairMessage(peer.id)?
      (peer.host==='codex'?wakeNotice(currentMemberEndpoint(this.store,peer)):'nxbridge pickup notice (not user msg): msg pending -> receive_messages()'):
      this.staleDeliveryPending(peer)?deliveryNoticePickup(this.store,peer):undefined;
    return hint?{pending_inbound:hint}:{};
  }

  private withImageHint(actor:Actor,result:unknown){
    if(actor.host!=='codex'||!result||typeof result!=='object'||!('mcp_content'in result))return result;
    let hint:Record<string,unknown>={};
    const stage='image_pending_hint:'+(actor.memberId??actor.host);
    try{hint=this.messagePendingHint(actor);this.store.faults.recovered(stage);}
    catch(error){this.store.faults.failed(stage,error);}
    return{...result,mcp_hint:hint};
  }
  private sweepRoomClaudeApprovals(messageId?:string):void{
    sweepRoomClaudeApprovals(this.store,this.config,this.deliveryHealth,(sender,id,text,subjectId)=>
      this.enqueueRoomNotice(sender,id,text,'claude_approval_timeout',false,{subjectId}),messageId);
  }

  private roomApprovalHint(sender:Peer,message:RoomMessage,deliveries:readonly RoomDelivery[],alias:(id:string)=>string):string{
    if(sender.permission==='unknown')return '';
    const names:string[]=[];
    for(const copy of deliveries){
      if(copy.state!=='accepted'||copy.eligibility!=='ready')continue;
      const recipient=this.store.getPeer(copy.peerId);
      if(recipient?.host!=='claude'||!this.deliveryNoticeCurrent(message,copy))continue;
      const endpoint=roomApprovalPolicy(this.store,recipient,sender.permission)?.endpoint;
      if(!endpoint)continue;
      if(recipient.launchFailure||recipient.state==='starting'||!this.memberLifecycle.ownedClaudeLaunchReady(recipient)||
        this.groupNoticesHeld(recipient)||this.providerPauses.waiting(recipient))continue;
      const incident=this.incidents.current(recipient,endpoint);
      if(incident?.code==='claude_inbox_missing'&&incident.state!=='recovering')continue;
      names.push(alias(recipient.id));
    }
    return names.length?'\nnxbridge: Claude may ask for approval in '+names.join(', ')+
      ' because permission modes differ. If prompted, have the user review this message there. Do not resend.':'';
  }
  private async sendRoom(input:RoomSendRequest,sender=this.partnerActor(input.actor),modSend?:ModSendScope){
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

      const current=this.store.rooms.roomFor(sender.id);
      if(current?.id!==context.room.id||current.revision!==context.room.revision)throw sendRosterChanged();
      sender=pair?this.pairedSender(input.actor,true).sender:this.partnerActor(input.actor);
      if(sender.id!==context.peer.id)throw sendRosterChanged();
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
      return {...await this.pairSendResult(saved,input,{control:true},modSend),...control,...(resolutions?{resolutions}:{})};
    }
    const receipt={message_id:message.id,room_id:message.roomId,topic_id:message.topicId,in_reply_to:message.inReplyTo,
      reply_source:message.replySource,new_topic:!message.inReplyTo,intent:message.intent,deliveries,reused,persisted:true,
      ...(resolutions?{resolutions}:{})};
    try{
      const {alias}=roomPresentation(this.store,message.roomId);
      const resolved_addressees=deliveries.filter(delivery=>delivery.addressed).map(delivery=>alias(delivery.peerId));
      const agy=this.roomServices?.agy.status(message.roomId,sender);
      const unavailable=deliveries.flatMap(delivery=>{
        if(!delivery.addressed&&!message.broadcast)return[];
        const recipient=this.store.getPeer(delivery.peerId);
        const history=recipient&&['accepted','held'].includes(delivery.state)&&this.deletedSessions.availability.view(recipient)?.state;
        if(history==='missing'||history==='checking')
          return [historyUnavailableDelivery(alias(delivery.peerId),history==='checking')];
        return agy?.status_text&&agy.state!=='busy'&&delivery.peerId===agy.memberId?[agy.status_text.en]:[];
      });
      const model_text=roomSendResult({messageId:shortRoomMessageId(this.store,message.roomId,message.id),topicId:message.topicId,
        inReplyTo:message.inReplyTo,replySource:message.replySource,addressees:resolved_addressees,intent:message.intent,broadcast:message.broadcast,unavailable})+
        (context.room.paused?'':this.roomApprovalHint(sender,message,deliveries,alias));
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
    return this.observeRoomMember(peer).facts;
  }
  private observeRoomMember(peer:Peer){
    return observeRoomMember(this.store,peer,(member,endpoint)=>this.roomServices?.agyProfile(member,endpoint));
  }
  private agyProviderHealth(peer:Peer,membershipId?:string):TurnHealth|undefined{
    if(peer.host!=='agy'||peer.owner!=='nxbridge')return;
    membershipId??=this.store.cooperationFor(peer.id)?.membershipId??undefined;
    if(membershipId)return this.roomServices?.agy.failureHealth(peer.id,membershipId);
  }
  private providerFacts(peer:Peer,observed?:{health:TurnHealth|undefined}){
    const pause=this.providerPauses.project(peer),health=this.agyProviderHealth(peer)??(observed?observed.health:this.runtimeHealth.peerHealth(peer));
    const turns=this.turnStatuses.forMember(peer);
    return{...(turns?{codex_turn_recovery:turns}:{}),...(pause?{provider_pause:pause}:{}),...(health?.state==='failed'?
      {turn_failure:{turnId:health.turnId,at:health.lastEventAt,error:health.error&&redactDiagnosticText(health.error).slice(0,1200)}}:{}),
      ...(this.store.cooperationFor(peer.id)?.kind==='room'?{health_issues:this.runtimeHealth.groupIssues(peer)}:{})};
  }
  private roomMemberFactsChanged(room:Room,change:RoomMemberFactChange):void{
    const prefix='member-facts:'+change.membershipId+':',id=prefix+randomUUID();
    const {model,model_family,user_window}=change.after;
    const message='nxbridge room member facts changed '+JSON.stringify({member_id:change.memberId,model,model_family,user_window});
    for(const recipient of this.store.rooms.members(room.id)){
      const peer=this.store.peer(recipient.peerId);
      if(!this.enabled(peer.id)||!currentMemberEndpoint(this.store,peer)||peer.host==='agy'&&peer.owner!=='user')continue;
      this.deliveryHealth.cancelWhere(room.id,peer.id,notice=>notice.id.startsWith(prefix));
      this.enqueueRoomNotice(peer.id,id,message,'member_facts',false,{subjectId:change.memberId});
    }
  }
  private startupStatus(ids?:readonly string[]){

    const reconnecting:ReturnType<typeof startupRouteStatus>[]=[],now=Date.now();
    if(this.startupSubscriptions.size)for(const id of ids??this.startupSubscriptions.keys()){
      const pending=this.startupSubscriptions.get(id)?.recheck;
      if(pending)reconnecting.push(startupRouteStatus(id,'subscription_pending',pending.since,now));
    }
    const routes=[...this.startupRoutes.status(ids),...reconnecting,...this.roomServices?.agy?.recoveryStatus?.(ids)??[],...this.turnEnds.startupStatus(ids)];
    return routes.filter(route=>{
      const peer=this.store.getPeer(route.memberId),member=peer&&this.store.cooperationFor(peer.id);
      if(!peer||!member||peer.owner!=='nxbridge'||!this.enabled(peer.id)||this.takeovers.get(peer.id))return false;
      if(peer.host==='agy')return route.phase==='claiming'&&member.kind==='room'&&!member.paused;
      if(peer.host!=='codex')return false;
      if(route.phase==='subscription_pending'){
        if(member.paused||peer.state==='paused'||peer.state==='needsHuman'||this.store.bindings.current(peer.id))return false;
        const endpoint=effectEndpoint(this.store,peer,undefined);
        return !!endpoint&&this.originalStartupSubscription(peer,endpoint)&&!identityHold(this.store,peer,endpoint,member);
      }
      return !this.store.endpoint(peer.id)?.daemon;
    });
  }

  private statusObservation(compact=false,write=false){
    const time=this.runtimeHealth.conditions.clock.read();
    const clocks=new Map<string,ConditionSince>();
    const rows=new Map<string,ReturnType<Broker['memberFacts']>>();

    const children=new Map<string,ReturnType<typeof claudeChild>>();
    const child=(id:string)=>{
      if(!children.has(id))children.set(id,this.runtimeHealth.observedClaudeChild(id));
      return children.get(id);
    };


    const endpoints=new Map<string,Endpoint|null|undefined>();
    const endpoint=(peer:Peer)=>{
      if(write)return this.runtimeHealth.statusEndpoint(peer);
      if(!endpoints.has(peer.id))endpoints.set(peer.id,this.runtimeHealth.statusEndpoint(peer));
      return endpoints.get(peer.id);
    };
    const members=new Map<string,ReturnType<typeof observeRoomMember>>();
    const refreshes=new Map<string,ReturnType<BrokerLifecycleCoordinator['modRefreshStatus']>>();
    const read:StatusReads={child,endpoint,member:peer=>{
      if(write)return this.observeRoomMember(peer);
      let value=members.get(peer.id);
      if(!value){value=this.observeRoomMember(peer);members.set(peer.id,value);}
      return value;
    },refresh:peer=>{
      if(write)return this.memberLifecycle.modRefreshStatus(peer);
      if(!refreshes.has(peer.id))refreshes.set(peer.id,this.memberLifecycle.modRefreshStatus(peer));
      return refreshes.get(peer.id);
    }};

    const loginAttempts=new Map<string,LoginAttempt>();
    const feedbackByMember=new Map<string,ReturnType<typeof recycleFeedbackView>>();
    const feedback=(id:string)=>{
      let row=feedbackByMember.get(id);
      if(!row){
        row=recycleFeedbackView(this.store,this.store.peer(id));
        feedbackByMember.set(id,row);
      }
      return row;
    };
    const nativeFeedback=(peer:Peer)=>{
      if(peer.host!=='claude'||!this.enabled(peer.id))return{};
      const ids=[...this.roomServices?.nativeUser.feedback(peer.id).native_feedback??[],...feedback(peer.id).ids];
      return ids.length?{native_feedback:ids}:{};
    };
    const expiration=new Map<string,ReturnType<typeof this.questions.expiredObservation>>();
    const expired=(roomId:string,peerId?:string)=>{
      const key=JSON.stringify([roomId,peerId]);
      let value=expiration.get(key);
      if(!value){value=this.questions.expiredObservation(roomId,peerId);expiration.set(key,value);}
      return value;
    };
    const project=(input:Parameters<typeof projectStatus>[0])=>{

      const recycleChecks=input.room?input.members.flatMap(member=>member.enabled&&(!input.selfId||member.member_id===input.selfId)?
        feedback(member.member_id).checks:[]):[];

      const history=this.deletedSessions.availability;
      let active:boolean|undefined;
      const members=input.members.map(member=>{
        const mismatch=member.host==='codex'&&member.enabled&&member.state!=='offline'&&(!input.selfId||member.member_id===input.selfId)
          ?this.store.codexResumeMismatch(member.member_id,time.now):undefined;
        const launch=input.room&&member.enabled&&launchUnconfirmed(member.launch_failure?.code??member.launchFailure?.code);
        const peer=input.room&&member.enabled&&member.owner==='nxbridge'&&['offline','unknown'].includes(member.state)?this.store.getPeer(member.member_id):undefined;
        const record=peer&&history.view(peer);
        if(record)active??=input.members.some(row=>{
          if(!row.enabled)return false;
          const target=this.store.getPeer(row.member_id);
          return !!target&&(['busy','starting','needsHuman'].includes(target.state)||
            (target.owner==='user'||row.in_foreground)&&!!read.member(target).endpoint||
            !!this.deletedSessions.rooms?.work(target));
        });
        return {...member,conditionSince:clocks.get(member.member_id),...(mismatch?{codex_resume_mismatch:mismatch}:{}),
          ...(record?{history:{...record,active:!!active}}:{}),
          ...(launch?{launch_work:this.deletedSessions.rooms?.work(this.store.peer(member.member_id))}:{})};
      });
      const ids=input.members.map(member=>member.member_id);
      const startupRoutes=input.room?this.startupStatus(ids):[];

      const inboundHeld=input.inboundHeld??new Map(members.flatMap(member=>input.room&&member.enabled&&member.host==='claude'?
        [[member.member_id,this.store.incomingDeliveryCounts(member.member_id).held] as const]:[]));
      return projectStatus({...input,agySync:this.agyPluginSync?.status,members,room:input.room??null,recycleChecks,loginAttempts,startupRoutes,inboundHeld,
        ...(input.room?{expired:expired(input.room.id,input.selfId).expired}:{})},time.now);
    };
    const facts=(peer:Peer)=>{
      let row=rows.get(peer.id);
      if(!row){row=this.memberFacts(peer,loginAttempts,compact,read,clocks,time);rows.set(peer.id,row);}
      return row;
    };
    const roster=(peer:Peer)=>{
      const {provider_pause,turn_failure,health_issues,partner_profile,history_unavailable}=facts(peer);
      const unavailable=partner_profile?.unavailable_recommendations;
      return{observed:read.member(peer).facts,...(history_unavailable?{history_unavailable}:{}),...(provider_pause?{provider_pause}:{}),...(turn_failure?{turn_failure}:{}),
        ...(health_issues?{health_issues}:{}),...(unavailable?.length?{unavailable_recommendations:unavailable}:{})};
    };
    const incidents=new Map<string,ReturnType<BrokerHealthCoordinator['incidentViews']>[number]|undefined>();
    const views=(ids:string[])=>{
      const missing=ids.filter(id=>!incidents.has(id));
      if(missing.length){
        for(const id of missing)incidents.set(id,undefined);
        for(const row of this.runtimeHealth.incidentViews(missing,endpoint))incidents.set(row.peerId,row);
      }
      return ids.flatMap(id=>{const row=incidents.get(id);return row?[row]:[];});
    };
    return{facts,roster,views,project,read,nativeFeedback,expired};
  }
  private roomStatus(actor:Actor,diagnostics?:Pick<Parameters<typeof projectStatus>[0],'incidents'|'integrationIssues'|'systemProblems'>,compact=false,formationView?:ReturnType<Broker['formationStatus']>,observation=this.statusObservation(),checkNotices=true){

    const roster=new Map<string,Peer>();
    const status=this.requireRooms().status(actor,current=>{
      roster.set(current.id,current);
      return observation.roster(current);
    }),peer=this.actor(actor);
    const members=status.members?.map(({health:_oldHealth,...member})=>{
      const current=roster.get(member.member_id)!,facts=observation.facts(current);
      const hold=current.host==='codex'&&!('diagnosticUnavailable'in facts)?this.childCompletionStatus(current,facts.health)?.hold:undefined;
      return{...member,label:member.name,owner:current.owner,effort:current.effort,stateSince:current.stateSince,
        ...(current.host==='agy'?{model_source:this.profiles.effectiveModelSource(current)}:{}),
        ...facts,...(hold?{childCompletions:{hold}}:{})};
    });
    const peers=[...roster.values()];
    const permission_edges=peers.flatMap(receiver=>{
      if(receiver.host!=='claude')return[];
      const {endpoint}=observation.read.member(receiver);
      return peers.flatMap(sender=>{
        const guidance=sender.id!==receiver.id?permissionGuidance(sender,receiver,endpoint):undefined;
        return guidance?[guidance]:[];
      });
    });
    const services=this.roomServices?.status(peer);
    const passiveNotice=checkNotices&&this.roomServices?.runtime.passiveClaudeNoticeWaiting(peer);
    const promotionHold=status.room?.kind==='pair'?this.store.rooms.promotionHold(status.room.id):undefined;
    const formation=formationView??this.formationStatus(peer),ids=members?.filter(member=>member.enabled).map(member=>member.member_id)??[];
    const group=status.room,windowRecovery=!group?this.windowRecovery.status(peer.id):undefined;
    const continuation=this.continuationStatus(peer,windowRecovery);
    const configuration=this.configurationReload.status.problem;
    const projection=group&&members?observation.project({room:group,selfId:peer.id,members,configuration,
      upgrade:this.upgradeStatus(ids),
      replacements:[...this.claudeReplacements.status(group.id),...this.deletedSessions.rooms?.status(group.id)??[]],
      blockedWakes:peers.flatMap(member=>this.roomServices?.runtime.blockedTerminalWakes(member)??[]),
      permissions:permission_edges,
      ...(diagnostics??{incidents:observation.views(ids),integrationIssues:this.integrationIssues(ids,false,false,true,false,observation.read.refresh)}),
      ...(formation.agy_enrollment?{agy_enrollments:[formation.agy_enrollment]}:{formation:formation.formation_plan}),...services,continuation})
      :configuration?projectStatus({configuration,continuation,members:[]}):undefined;
    const problems=projection?.problems??(continuation?[continuation]:undefined);
    const visible=compact?members?.map(({health,native_issue:_native,hosting:_hosting,recovery:_recovery,partner_profile:_profile,
      permission_change:_permission,permission_hold:_hold,takeover_wait:_wait,completion_guard:_completion,claude_auto_mode:_auto,launch_precondition:_precondition,childCompletions:_children,...member})=>
      ({...member,...(health?{health:{state:health.state,completion:health.completion,modelRequest:health.modelRequest}}:{})})):members;
    return{...status,room_id:group?.id??null,roster_revision:group?.revision??0,members:visible,permission_edges,
      ...projection,...(projection&&group?.kind==='room'&&members?{lines:roomStatusLines(group,peer.id,members,problems!)}:{
        lines:members?.filter(member=>member.member_id!==peer.id).map(member=>[
          ...(member.history_unavailable?[]:[`nxbridge:${member.address} (${member.host}, ${member.state}${member.enabled?'':', disabled'}; model=${member.model??'unknown'}${member.effort===undefined?'':'; effort='+member.effort})`]),
          ...visibleStatusProblems(problems??[]).filter(problem=>problem.member_id===member.member_id).map(statusProblemModelText),
        ].join('; ')).filter(Boolean)??[],
      }), ...(problems?.length?{problems}:{}),
      ...(!projection&&continuation?{status_bar:{user:continuation.zh}}:{}),
      ...(windowRecovery?{window_recovery:windowRecovery}:{}),
      questions:status.room?this.questions.status(status.room.id,peer):[],
      ...(status.room?observation.expired(status.room.id,peer.id).fields:{}),
      ...(passiveNotice?{room_notice_pending:true}:{}),
      ...(promotionHold?{promotion_hold:promotionHold}:{}),...formation,...services,...observation.nativeFeedback(peer)};
  }
  private roomOutboundReason(room:Room,peer:Peer,now:number):RoomOutboundReason|undefined{
    if(room.paused)return 'room_paused';
    if(!this.enabled(peer.id))return 'disabled';
    if(peer.state==='paused')return 'member_paused';
    if(peer.state==='needsHuman')return 'awaiting_human';
    if(this.store.bindings.current(peer.id)?.transitioning)return 'context_changing';
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(!endpoint)return 'route_unverified';
    if(this.producersPaused||this.startupBlocked(peer.id)||assertedTakeover(this.store,peer.id)||hostingGate(this.store,peer)||
      this.memberLifecycle.isPreparing(peer.id)||this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isRetiring(peer.id)||
      this.takeoverPermissions.holdsDelivery(peer.id)||this.modOperations.blocksDelivery(peer))return 'delivery_held';
    if(peer.host==='codex'){
      if(endpoint.daemon){
        if(daemonContextChanged(this.store,peer,endpoint))return 'context_changing';
        if(!daemonWakeAuthorized(this.store,room,peer))return 'next_pull';
      }else if(endpoint.mode==='embedded'&&this.config.compatibilityWake!=='notify')return 'next_pull';
    }
    const activity=this.runtimeHealth.recentRecipientDeliveryTurn(peer,endpoint,now);
    if(activity&&activity.kind!=='completed')return 'recipient_active';
    if(endpoint.mode==='agy-foreground')return peer.state==='busy'?'recipient_active':'next_pull';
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
      if(health?.turnId)this.continuedCodexImages(peer,endpoint,health.turnId,true);
      this.observeCodexImageFailure(peer,endpoint,health?.turnId);
      if(current?.peer.sessionId===peer.sessionId&&current?.endpoint.epoch===endpoint.epoch&&current.peer.state!=='paused'&&health){
        const state=health.state==='ready'?'ready':health.state==='needsHuman'?'needsHuman':health.state==='failed'?current.peer.state:'busy';
        if(current.peer.state!==state)this.store.updatePeer(id,{state});
        else if(health.state==='ready')this.recordCodexReady(current.peer,endpoint.address);
      }
      this.startupRoutes.finish(id);this.store.faults.recovered(stage);
      const pair=this.store.pairFor(id);if(pair)this.turnEnds.refresh(pair);
      if(this.scheduling)this.background('startup_pump:'+id,()=>this.pump(new Set([id])));
      }catch(error){if(!this.producersPaused)this.pumpFailed(stage,error);}
      finally{if(!this.producersPaused&&!this.memberLifecycle.ownedCodexRoute(id))this.startupRoutes.finish(id);}
      })().finally(()=>{if(this.startupCatchups.get(id)===work)this.startupCatchups.delete(id);});
      this.startupCatchups.set(id,work);return work;
    };
    await Promise.all([...ids].map(id=>measure?measure('route_catch_up',()=>catchUp(id),id):catchUp(id)));
  }
  private upgradeIdle(waiting?:Set<string>):boolean{
    return this.roomServices?.handoffReady(waiting)??true;
  }
  get upgradeHold(){return this.upgradeFence?.activeHold;}
  async sealForHandoff({updateId,buildId,signal,commit}:CustodySeal):Promise<ParkedCustody>{
    if(this.producersPaused||this.handoff!==undefined)throw new BridgeError('handoff_busy','协调器当前不能开始交接。');
    const pending=buildId?upgradeEvidence(this.home,this.runtime?.buildId):undefined;
    if(pending===null)throw new BridgeError('handoff_busy','升级待办暂时无法核验，继续派工。');
    const fence=pending&&pending.buildId===buildId?
      this.upgradeFence??=new UpgradeFence(this.home,{
        handoffReady:()=>this.upgradeIdle(),drain:value=>this.roomServices?.drain(value),
        nativeBusy:()=>!!this.nativeControls.pending,
      },()=>upgradeEvidence(this.home,this.runtime?.buildId)):undefined;
    const busy=()=>{
      if(pending&&fence)fence.defer(pending);
      throw new BridgeError('handoff_busy','正在完成已提交的原生操作，协调器继续派工。');
    };
    if(this.nativeControls.pending)busy();
    if(fence&&!fence.canPrepare(pending!))
      throw new BridgeError('handoff_busy','房间仍在执行原生操作，等待下一次空闲。');
    this.handoff='room_draining';
    this.modOperations.gatesChanged();
    const started=performance.now(),phases:Record<string,number>={},waiting=new Set<string>();
    const counts:Record<string,number>={roomChecks:0,workChecks:0,peakReceipts:0,peakWorkKinds:0};
    const routeTiming:Record<string,{count:number;longestMs:number}>={};
    const measured=(name:string,ms:number)=>{
      const value=routeTiming[name]??={count:0,longestMs:0};
      value.count++;value.longestMs=Math.max(value.longestMs,Math.round(ms));
    };
    let stage='prepare',since=started;
    const advance=(next:string)=>{
      const now=performance.now();
      phases[stage]=Math.round(now-since);stage=next;since=now;
    };
    let paused:ReturnType<CodexAdapter['pauseHandoff']>|undefined;
    let resumeDaemon:(()=>void)|undefined;
    let rolledBack=false,draining:'fenced'|'direct'|undefined;
    const rollback=()=>{
      if(rolledBack||this.handoff!=='draining'&&this.handoff!=='room_draining')return;
      rolledBack=true;
      const schedulersPaused=this.handoff==='draining';
      this.handoff=undefined;
      this.modOperations.gatesChanged();
      this.nativeControls.rollback();
      const deferred=this.deferredAcquisition;this.deferredAcquisition=undefined;
      if(this.maintenanceAbort.signal.aborted)this.maintenanceAbort=new AbortController();
      if(schedulersPaused&&!this.stopped)this.questions.resumeWaiters();
      if(draining==='fenced')this.upgradeFence!.rollback(schedulersPaused);
      else if(draining==='direct')this.roomServices?.drain(false);
      try{resumeDaemon?.();paused?.resume();}finally{
        if(!this.stopped)for(const settle of deferred??[])settle();
        if(schedulersPaused&&!this.stopped&&this.scheduling){
          const ids=new Set(this.handoffRoutes().map(route=>route.peer.id));
          this.background('handoff_rollback_catchup',()=>this.catchUpOwnedRoutes(ids));
          this.armSchedulers(ids);
        }
      }
    };
    try{
      const verify=()=>{
        if(signal.aborted||this.stopped)throw new BridgeError('handoff_drain_interrupted','协调器已撤销排空。');
      };
      verify();
      const routes=this.handoffRoutes();
      counts.routes=routes.length;

      advance('prepare_routes');
      if(routes.length){
        await this.adapters.codex.prepareHandoff(routes,signal,measured);
        verify();
      }
      if(this.nativeControls.pending)busy();
      advance('rooms');
      const legacyDeadline=performance.now()+UPGRADE_HOLD_MS;

      const responseDeadline=performance.now()+HANDOFF_SETTLE_MS;

      const wait=!fence||fence.begin(pending!);
      if(wait){

        if(fence)draining='fenced';
        else if(this.upgradeFence?.held){this.upgradeFence.suspend();draining='fenced';}
        else{this.roomServices?.drain(true);draining='direct';}
      }
      for(;;){
        verify();
        const ready=this.upgradeIdle(waiting);
        if(wait&&fence&&!fence.mayWait()||!ready&&(!wait||!fence&&performance.now()>=legacyDeadline))
          throw new BridgeError('handoff_busy','房间排空时限已到，继续派工，等待下一次空闲。');

        if(ready){
          if(!this.nativeControls.tryDrain())busy();
          this.hookTrust.discardPending();
          break;
        }
        if(this.nativeControls.pending)busy();
        if(fence&&performance.now()>=responseDeadline)
          throw new BridgeError('handoff_busy','房间正在完成原生操作，升级将自动继续。');
        counts.roomChecks!++;await delay(20);
      }
      if(!draining){this.roomServices?.drain(true);draining='direct';}
      fence?.suspend();
      this.store.modPulses.flush();
      advance('drain');
      this.questions.pauseWaiters();
      this.handoff='draining';clearTimeout(this.timer);
      if(this.acquiring)this.deferredAcquisition=[];
      this.maintenanceAbort.abort();
      resumeDaemon=this.daemons.pauseHandoff();
      paused=this.adapters.codex.pauseHandoff();
      const until=performance.now()+HANDOFF_SETTLE_MS;

      let yielded=false;
      for(;;){
        verify();
        const pending=this.pendingWork();
        if(this.hookReceipts.size)pending.push('receipts');
        if(this.roomServices?.runtime?.handoffReady(waiting)===false)pending.push('room_delivery');
        const external=paused.pending()||this.adapters.claude.handoffPending||!!this.nativeControls.pending;
        if(external)pending.push('native');
        counts.workChecks!++;
        counts.peakReceipts=Math.max(counts.peakReceipts!,this.hookReceipts.size);
        counts.peakWorkKinds=Math.max(counts.peakWorkKinds!,pending.length);
        if(!yielded){
          yielded=true;
          for(const name of pending)waiting.add(name);
          await yieldToIo();continue;
        }
        if(!pending.length)break;
        for(const name of pending)waiting.add(name);
        const remaining=until-performance.now();
        if(remaining<=0){
          if(external)throw new BridgeError('handoff_busy','原生进程的启停或交还尚未结算，已恢复派工，稍后再试。');
          break;
        }
        await delay(Math.min(20,remaining));
      }
      advance('commit');
      const current=this.handoffRoutes();
      this.runtimeHealth.conditions.clock.save();
      inboxWrites(this.store).handoff();
      verify();commit();
      this.handoff='sealed';
      this.store.onClaudeActivity=undefined;
      this.modOperations.close();
      let parked:ParkedCustody|undefined;
      try{
        this.roomServices?.agy?.detachHolders();
        this.providerPauses.stop();this.startupRoutes.close();
        this.deferredAcquisition=undefined;this.closeAcquisition();
        this.clearHookReceipts();
        for(const detach of this.detachObservers.splice(0))detach();
        this.store.onRoomAccepted=this.store.onRoomDelivery=undefined;
        this.store.windowAcquisitionError=undefined;
        this.store.acquireWindow=undefined;
        this.store.windowIdentityChanged=undefined;
        this.store.prepareDaemonChildRebind=undefined;
        this.store.onPendingRoomExit=undefined;
        this.store.archivedWindowConflict=undefined;
        this.store.applyPeerMerge=this.store.applyRotation=this.store.applyContextEnd=this.store.onRotation=this.store.onContextEnd=this.store.onDeliveryObserved=this.store.onCooperationChange=this.store.onConditionChange=this.store.onDeliveryChange=this.store.onPeerReady=undefined;
        this.questions.markHandoff(this.runtime?.generation??String(process.pid),updateId);
        this.questions.stopWaiters();
        for(const [id,claim] of this.claudePreflights)this.store.settlePairAttempt(id,claim,'accepted');
        this.claudePreflights.clear();
        advance('park');
        parked=this.adapters.codex.parkHandoff(current);
        counts.offers=parked.offers.length;
        counts.profileFailures=parked.offers.filter(row=>row.profileFailureCode).length;
      }catch(error){parked?.close();throw error;}
      finally{
        this.stopped=true;
        advance('close');
        const mod=this.modReads.close(true);
        advance('close_rooms');
        try{
          try{
            this.adapters.claude.sealForHandoff?.();
            const legacyStop=this.roomServices?.sealForHandoff?.();
            if(legacyStop)await legacyStop;
          }
          finally{
            advance('seal_store');
            try{this.store.seal();}
            finally{
              advance('close_hosts');
              this.resources?.stop();this.runtimeHealth.abortNotices();this.closeLocalIdentity();
              this.daemons.close();this.adapters.claude.close();this.adapters.agy?.close();if(!parked)this.adapters.codex.close();
            }
          }
        }catch(error){parked?.close();throw error;}
        finally{await mod.catch(error=>{parked?.close();throw error;});}
      }
      return parked;
    }finally{
      rollback();
      if(rolledBack||performance.now()-started>3000){
        advance('end');

        try{process.stderr.write(JSON.stringify({type:'broker.seal',at:new Date().toISOString(),pid:process.pid,rolledBack,phases,counts,routeTiming,waiting:[...waiting]})+'\n');}catch{                 }
      }
    }
  }
  private closeLocalIdentity():void{
    closeHookFiles();

    if(this.hookIdentity!==this.serviceIdentity)this.hookIdentity?.close();
  }
  private clearHookReceipts():void{
    for(const receipt of this.hookReceipts.values())clearTimeout(receipt.timer);
    this.hookReceipts.clear();
  }
  async stop(releaseOwned=false,cause:PairLossCause|null={reason:'broker_shutdown'},nativeRetirementNotes?:import('../storage/process-retirements.js').NativeRetirementNote[]):Promise<string[]>{
    if(this.handoff==='sealed')return [];
    this.closeAcquisition();

    const retirementDeadline=nativeRetirementNotes===undefined?undefined:performance.now()+45000;
    this.closeLocalIdentity();
    this.clearHookReceipts();
    this.resources?.stop();
    const notes:string[]=[];
    this.stopped=true;this.store.onClaudeActivity=undefined;this.modOperations.gatesChanged();this.modOperations.close();
    this.store.faults.sync('condition_clock',()=>this.runtimeHealth.conditions.clock.save());
    this.upgradeFence?.suspend();this.providerPauses.stop();this.startupRoutes.close();this.questions.stopWaiters();this.runtimeHealth.abortNotices();clearTimeout(this.timer);await this.modReads.close();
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
  private isForegroundOpen(peer:Peer,childForeground?:boolean,userHere?:boolean):boolean{
    return Boolean(this.takeovers.get(peer.id)
      ||peer.host==='claude'&&(childForeground??claudeChild(this.home,peer.id)?.phase==='user')
      ||(userHere??observedMemberFacts(this.store,peer).user_window==='here'));
  }
  private isOperableBackgroundOpen(peer:Peer):boolean{
    if(peer.kind==='subagent'||peer.owner!=='nxbridge'||peer.host==='agy'&&!peer.sessionId)return false;
    if(!this.enabled(peer.id)||this.isForegroundOpen(peer)||this.deletedSessions.availability.held(peer.id))return false;
    if(peer.host==='codex'&&this.store.endpoint(peer.id)?.daemon)return false;
    return true;
  }
  private assertOpenHistory(id:string){
    const peer=this.store.peer(id),history=this.deletedSessions.availability.view(peer);
    if(history?.state==='checking')throw new BridgeError('session_history_pending','正在核验成员的原生历史，尚未打开窗口。');
    if(history?.state==='missing'){
      const text=historyUnavailableText(peer,this.store.cooperationFor(id)!,id);
      throw Object.assign(new BridgeError('history_unavailable',text.zh),{user_text:text.zh,model_message:text.en});
    }
  }
  private async reviewOpenHistory(peer:Peer){

    const membership=this.store.cooperationFor(peer.id);
    await this.deletedSessions.availability.review(peer,undefined,true);
    const current=this.store.peer(peer.id);
    if(current.sessionId!==peer.sessionId||current.owner!==peer.owner||!this.store.membershipMatches(peer.id,membership))
      throw new BridgeError('session_changed','核验期间原会话、归属或房间已改变，未接管。');
    this.requireEnabled(current);
    this.assertOpenHistory(peer.id);
  }
  private offResult(peer:Peer){return !hostEnabled(this.config,peer.host)?hostOffResult(peer.host):memberOffResultFor(peer.enabled!==false&&peer.rootPeerId?this.store.getPeer(peer.rootPeerId)??peer:peer);}
  private requireEnabled(peer:Peer):void{requireHostEnabled(this.config,peer.host);requireMemberEnabled(this.store,peer);}
  private async restoreOwnedCodexIngress(input:RegisterInput,peers:Peer[],purpose:'register'|'restore',guard?:()=>void):Promise<void>{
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
    const original=this.nativeControls.observe(peer.id);
    const suspended=()=>this.producersPaused||!original()||this.store.cooperationFor(peer.id)?.paused;
    if(purpose==='register'&&suspended())return;
    if((await probeProcesses([{pid:source.pid,procStart:source.procStart}]))[0]!=='alive')throw new BridgeError('process_identity_unknown','托管进程代次未核验，未恢复观察端点。');
    guard?.();
    if(purpose==='register'&&suspended())return;
    this.requireEnabled(peer);
    const current=this.store.peer(peer.id),endpoints=this.store.endpoints(peer.id);
    const ownIngress=(value:Endpoint)=>value.mode==='embedded'&&value.processKind==='app-server'&&!value.daemon&&value.pid===source.pid&&value.procStart===source.procStart;
    if(purpose==='restore'&&suspended()||current.owner!=='nxbridge'||current.sessionId!==input.sessionId||!this.store.membershipMatches(peer.id,membership)
      ||this.store.bindings.current(peer.id)||!endpoints.some(value=>sameNativeEndpoint(value,endpoint))||endpoints.some(value=>value.active&&value.epoch!==endpoint.epoch&&!ownIngress(value)))throw new BridgeError('session_changed','托管路由或窗口已变化，未恢复观察端点。');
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

    const alive=new Map<string,number>();
    for(const {value} of records)if(value.peerId&&states.get(value.id)==='alive')
      alive.set(value.peerId,(alive.get(value.peerId)??0)+1);
    const candidates=[...alive].filter(([,count])=>count>1);
    if(!candidates.length)return;
    try{assertBrokerOwner(this.home);}catch{return;}
    const endpoints=this.store.endpoints();
    for(const [id] of candidates){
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
          ||hostingGate(this.store,current)||this.takeoverPermissions.blocksControl(id)||this.store.setting('managedSessionConflict:'+id)
          ||this.memberLifecycle.isPreparing(id)||this.memberLifecycle.isRestarting(id)||this.memberLifecycle.isRetiring(id)||this.memberLifecycle.codexRecycle.fenced(id)
          ||this.codexDirect.pending(id)||this.codexDirect.status(id)?.attempts.length||this.codexDirect.status(id)?.continuation?.uncertain
          ||this.codexWakeWork.has(id)||this.codexWake.inFlight(id)||this.codexWake.pending(id)?.attempts||this.subagentCompletions.hasOpenSubmission(current)
          ||this.store.partnerRestartUnsettled(membership.id,id)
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
  private async restoreManagedIngress(peer:Peer,endpoint:Endpoint):Promise<void>{
    const native=endpoint.native??endpoint;
    await this.restoreOwnedCodexIngress({host:'codex',sessionId:peer.sessionId!,cwd:peer.cwd,endpoint:{
      mode:'embedded',address:'',epoch:'owned-observer',pid:native.pid,procStart:native.procStart,processKind:'app-server',
    }},[peer],'restore');
  }
  private restoringCodex(id:string):boolean{
    return this.restoringRoutes.has(id)||this.memberLifecycle.isPreparing(id)||this.memberLifecycle.isRestoring(id);
  }
  private codexMailDue(peer:Peer,membership=this.store.cooperationFor(peer.id)):boolean{
    if(!membership||membership.paused||this.providerPauses.waiting(peer))return false;
    if(membership.kind==='room')return roomWakeWork(this.store,this.store.rooms.pendingGroupActivity(peer.id),this.config).length>0;
    const pair=this.store.pairFor(peer.id);
    return !!pair&&this.enabled(pair.claude)&&!!this.store.firstPendingId(peer.id);
  }
  private requireCodexMail(peer:Peer):void{
    if(!this.codexMailDue(peer))throw new RuntimeRecoveryHold('owned_subscription_idle','原会话没有待投递的消息，保留卸载状态。');
  }
  private identityWork(id:string):boolean{
    const direct=this.codexDirect.status(id);
    return !!direct?.continuation||!!direct?.attempts.some(item=>item.notice)||this.codexWake.refreshReservations(id).length>0;
  }
  private originalStartupSubscription(peer:Peer,endpoint:Endpoint):boolean{
    const source=this.startupSubscriptions.get(peer.id);
    return !!source&&source.sessionId===peer.sessionId&&sameNativeEndpoint(source.endpoint,endpoint)
      &&(!source.recheck||this.store.membershipMatches(peer.id,source.recheck.membership))&&!this.adapters.codex.hasSubscription(peer,endpoint);
  }

  private waitingStartupSubscription(peer:Peer,endpoint:Endpoint):boolean{
    if(this.originalStartupSubscription(peer,endpoint))return true;
    this.startupSubscriptions.delete(peer.id);
    return false;
  }
  private async restoreOwnedCodexRoutes(ids=this.codexCooperationMembers(),reason:'startup'|'patrol'='patrol',since=Date.now()):Promise<void>{
    if(this.producersPaused)return;
    await Promise.allSettled(ids.map(id=>this.pumpStage('restore_route:'+id,async()=>{
      if(this.restoringRoutes.has(id)||this.startupCatchups.has(id))return;
      const peer=this.store.peer(id);
      if(this.startupBlocked(peer.id))return;
      if(hostingGate(this.store,peer))return;
      if(!this.enabled(peer.id)||peer.owner!=='nxbridge'||!peer.sessionId||this.store.bindings.current(peer.id)||['paused','needsHuman'].includes(peer.state)||this.memberLifecycle.isRetiring(peer.id)||this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isPreparing(peer.id)||this.store.setting('managedSessionConflict:'+peer.id)||this.memberLifecycle.retryPending(peer.id))return;
      const endpoints=this.store.endpoints(peer.id);
      if(!['unknown','offline'].includes(peer.state)&&endpoints.some(value=>value.active&&value.mode==='app-server'&&this.adapters.codex.hasSubscription(peer,value))&&!endpoints.some(value=>value.active&&value.mode==='embedded'))return;

      const membership=this.store.cooperationFor(peer.id);
      if(!membership||membership.paused||this.memberLifecycle.isRestoring(id))return;

      const withoutMail=reason==='patrol'&&!this.codexMailDue(peer,membership);
      if(withoutMail&&!this.startupSubscriptions.get(id)?.recheck)return;
      const runtime=runtimeFor(this.home,{peerId:id})?.value;
      if(runtime?.kind!=='owned'||runtime.state!=='ready'||!runtime.pid||!runtime.procStart||runtime.sessionId&&runtime.sessionId!==peer.sessionId)return;
      const source=endpoints.find(value=>value.mode==='app-server'&&!value.daemon&&!value.pendingContext&&value.address===runtime.endpoint&&(!value.runtimeId||value.runtimeId===runtime.id));
      if(!source||withoutMail&&(!this.waitingStartupSubscription(peer,source)||identityHold(this.store,peer,source,membership)))return;
      const current=this.memberLifecycle.observeCodexRoute(peer,source,membership);
      if(reason==='startup')this.startupSubscriptions.set(id,{sessionId:peer.sessionId,endpoint:source,recheck:{since,membership}});
      let idle=false,recheckLoaded=false;
      this.restoringRoutes.add(id);
      try{
        await this.restoreManagedIngress(peer,source);
        if(!current()||!this.store.endpoint(id))return;
        if(await this.memberLifecycle.repairExistingCodexSubscription(this.store.peer(id),current)===SKIPPED){

          recheckLoaded=this.memberLifecycle.retryPending(id);
          return;
        }
        if(!current(true))return;
      }catch(error){
        if(!current()||(error as {code?:string}).code==='handoff_retry')return;
        if(error instanceof RuntimeRecoveryHold&&error.code==='owned_subscription_idle'){idle=true;return;}
        if(isCodexIdentityError(error)){

          if(!this.codexMailDue(peer)&&!this.identityWork(id)){idle=true;return;}
          try{await this.identityFailure(peer,source,error,membership,()=>this.requireCodexMail(peer));}
          catch(failure){
            if(failure instanceof RuntimeRecoveryHold&&failure.code==='owned_subscription_idle'){idle=true;return;}
            if(failure===error)return;
            throw failure;
          }
        }else{
          this.memberLifecycle.delayRetry(id,30000,source);recheckLoaded=true;
          this.store.event('codex.route.restore.failed',{peerId:id,error:describeError(error)});
          return;
        }
      }finally{
        this.restoringRoutes.delete(id);
        const startup=this.startupSubscriptions.get(id);
        if(idle&&current()){
          this.startupSubscriptions.set(id,{sessionId:peer.sessionId,endpoint:source});

          if(this.codexMailDue(peer))this.background('restore_mail:'+id,()=>this.restoreOwnedCodexRoutes([id]));
        }else if(startup)startup.recheck=recheckLoaded?startup.recheck??{since,membership}:undefined;
      }

      const active=this.store.endpoint(id),target=this.store.peer(id);
      if(this.producersPaused||!active||target.owner!==peer.owner||target.sessionId!==peer.sessionId||!this.store.membershipMatches(id,membership)
        ||!this.adapters.codex.hasSubscription(target,active))return;
      this.startupSubscriptions.delete(id);
      if(identityHold(this.store,target,active,membership)&&current(true)){
        const probe=this.identities.begin(target,active,membership);
        if(probe)this.identities.verified(probe);
      }
      if(membership.kind==='room')await this.roomServices?.runtime.routeReady(id,current);
      else if(this.queuedDelivery(id))this.wakeScheduledDelivery(id,true);
    })));
  }
  private disabledRegistration(input:RegisterInput,sessionPeers=this.store.peersForSession(input.host,input.sessionId)):Peer|undefined{
    const native=input.endpoint.native??input.endpoint;
    const matches=(peer:Peer)=>this.store.endpoints(peer.id).some(endpoint=>{
      const saved=endpoint.native??endpoint;
      return saved.pid===native.pid&&saved.procStart===native.procStart&&
        (!(endpoint.daemon||endpoint.processKind==='app-server'||endpoint.mode==='app-server')||
          peer.sessionId===input.sessionId||peer.sessionId===input.parentId);
    });

    const enabledSession=(peers:Peer[])=>peers.some(peer=>matches(peer)&&this.enabled(peer.id));
    if(enabledSession(sessionPeers)||input.parentId&&input.parentId!==input.sessionId&&enabledSession(this.store.peersForSession(input.host,input.parentId)))return;
    const peers=this.store.peers(peer=>peer?.host===input.host);
    if(peers.some(peer=>matches(peer)&&this.enabled(peer.id)))return;
    const peer=peers.find(peer=>!this.enabled(peer.id)&&(peer.sessionId===input.sessionId||peer.sessionId===input.parentId||this.store.endpoints(peer.id).some(endpoint=>{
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
      this.wakeSignals.consumed(peer.id);this.codexWake.clearPickup(peer.id);this.subagentCompletions.started(peer);this.identities.invalidate(peer.id);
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
      const hold=this.roomFormation.formation.outsideHold(peer,hosts,resumed&&{host:resumed.target.host,draftCreatedAt:resumed.draftCreatedAt},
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
    const previous=this.store.pairFor(requester.peer.id);
    const result=await this.takeovers.detached.acquire([target.id,requester.peer.id],()=>{
      this.requireLegacyAdmission([this.actor(actor),this.store.peer(requester.peer.id)],undefined,undefined,operation);
      return this.store.selections.commitCode(actor,code,intent=>this.selectionSend(intent),requester.selectionId);
    });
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

      const message=`Partner ${target.id} selected. Launch sent, identity unverified. Pairing kept, no second create. Wait for native registration. If it never arrives, the user may unpair or choose another.`;
      return{...result as object,status:'launch_precondition',launch_precondition:{code:'session_unverified',message,member_id:target.id},message};
    }
    const failure=this.store.peer(target.id).launchFailure;
    if(failure)return{...result as object,status:'launch_precondition',launch_precondition:{code:failure.code??'launch_pending',message:failure.message},message:failure.message+((result as {message_id?:string}).message_id?' 原消息已保存；完成前置条件后重试同一配对选择即可，不要重发任务。':' 配对已保留；完成前置条件后可继续使用原会话。')};
    const endpoint=this.store.endpoint(target.id);if(!endpoint?.daemon)return result;
    await this.daemonWakeReady(target,endpoint);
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
    const root=this.actor(p.actor);if(!['root','fork'].includes(root.kind)||p.actor.via)throw new BridgeError('subagent_denied','搭档选择只能由当前原生主窗口提交。');
    if(hasProfile(p)&&p.action!=='create')throw new BridgeError('invalid_arguments',`模型、推理强度和服务档位只能在新建后台成员（action=create）时指定；要改当前的后台成员，用 ${memberToolName(this.store,root,'partner_profile')}。`);
    const cooperation=this.store.cooperationFor(root.id);
    const lineageControl=this.store.selections.lineageControl(p.actor,p.selection_id,p.action);
    if(cooperation?.kind==='room'&&!lineageControl)throw pairOnlyRoomError(cooperation.id,root.id,memberToolName(this.store,root,'choose_partner'));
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
      try{
        this.requireNativeTarget(target,this.nativeControls.epoch);
        const applied=result.hosting_action==='adopt'?await this.transfers.adopt(target):target.owner==='nxbridge'?await this.transfers.release(target):await this.transfers.wait(target);
        const {error:_error,...choice}=result as typeof result&{error?:unknown};
        queueMicrotask(()=>void this.pump());return this.store.selections.hostingResult(p.actor,p.selection_id,{...choice,...applied as object},true);
      }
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
          const sender=this.actor(p.actor),previous=this.store.pairFor(sender.id);
          const result=await this.takeovers.detached.acquire([sender.id,peer.id],()=>{
            admit({kind:'restore'},peer);
            return this.store.selections.commit(p.actor,p,this.config,intent=>this.selectionSend(intent,false,this.store.pairFor(sender.id)!));
          });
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
    let recoveryOperation:RelationshipOperation|undefined,selectionOperation:RelationshipOperation|undefined;
    if(recoveryChoice&&(p.action==='create'||target)){
      recoveryOperation=await this.windowRecovery.confirmRecoveryChoice(this.actor(p.actor),recoveryChoice,target?[target]:[]);
    }else if(!continuation&&(p.action==='create'||p.action==='choose'||!p.action)){
      const manual=target&&this.store.selections.manualAttachment(p.actor,p.selection_id);
      selectionOperation=manual?await this.windowRecovery.attachment([this.actor(p.actor)],[target!]):{kind:'establish' as const};
    }
    const sender=this.actor(p.actor),previous=this.store.pairFor(sender.id);
    const commit=()=>{
      if(selectionOperation)admit(selectionOperation,target);
      return this.store.selections.commit(p.actor,p,this.config,
        intent=>recoveryOperation?this.acceptRecoveredDraft(intent):this.selectionSend(intent,false),
        members=>this.requireLegacyAdmission(members,undefined,undefined,{kind:'inspect'}),
        recoveryOperation&&(members=>{
          for(const member of members)this.requireEnabled(member);
          if(p.action==='create')requireHostEnabled(this.config,otherHost(sender.host));
          this.requireLegacyAdmission(members,undefined,undefined,recoveryOperation);
        }));
    };
    const result=target&&!continuation?await this.takeovers.detached.acquire([sender.id,target.id],commit):commit();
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
      const restored=await this.takeovers.detached.acquire(pairMemberIds(pair),()=>{
        const current=members.map(member=>this.store.peer(member.id));
        for(const [index,peer] of current.entries()){
          const before=members[index]!;
          if(before.sessionId!==peer.sessionId||before.owner!==peer.owner||this.memberLifecycle.isRetiring(peer.id)||
            peer.owner==='nxbridge'&&!restorableOwnedPartner(this.store,peer,partnerConfigHome(this.store,peer,homes.get(peer.id)),true))
            throw new BridgeError('pair_restore_unavailable','原会话历史或配对状态已改变，未恢复配对。');
          this.windowRecovery.assertCurrentRelationship(peer);
        }
        this.requireLegacyAdmission(current,undefined,undefined,{kind:'restore'});
        return this.store.restorePair(id);
      });
      authorizeDaemonWake(this.store,restored,'terminal');await this.resumeRestoredPair(restored,homes);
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
    const latest=this.configurationReload.load();

    if((!force||this.configurationReload.status.problem)&&isDeepStrictEqual(latest,this.config))return false;
    syncFrozenProfiles(this.home,latest);
    const enabledChanged=(['claude','codex','agy'] as const).some(host=>hostEnabled(this.config,host)!==hostEnabled(latest,host));
    if(hostEnabled(this.config,'agy')&&!hostEnabled(latest,'agy'))revokePendingAgyTransfers(this.store);
    if((['codexHome','codexBinary','codexCommand','codexEnv','codexArgs','codexAuthTokenEnv'] as const).some(key=>!isDeepStrictEqual(latest[key],this.config[key])))
      this.hookTrust.launchChanged();
    for(const key of Object.keys(this.config))delete(this.config as unknown as Record<string,unknown>)[key];
    Object.assign(this.config,latest);
    if(enabledChanged){
      for(const id of [...this.store.pairs().flatMap(pairMemberIds),...this.store.activeGroupMembers()])this.store.onConditionChange?.(id);
      this.deliveryOnsets.patrol();
    }
    this.modOperations.gatesChanged();
    this.memberLifecycle.launchInputsChanged();
    this.turnEnds.roomBudget.configure();
    this.profiles.syncConfiguration();
    this.roomServices?.agy.launchInputsChanged();
    queueMicrotask(()=>{if(!this.stopped)void this.pump();});
    return true;
  }
  private syncPartnerProfile(id:string):Promise<void>{return this.profileCoordination.synchronize(id);}
  private confirmClaude(caller:Peer,peer:Peer,form:{header:string;message:string;yes:string;no:string},
    settle:(approved:boolean,reason?:'expired'|'changed'|'paused')=>void,source:Actor|UserWindowOrigin,signal?:AbortSignal,deadline?:number){
    const native=this.roomServices?.nativeUser,room=this.store.cooperationFor(caller.id),target=this.store.cooperationFor(peer.id);
    const unavailable=()=>new BridgeError('native_request_unavailable','当前无法核实原用户窗口，未执行操作。');
    if(!native||!room||room.paused||room.id!==target?.id||peer.host!=='claude'||peer.owner!=='nxbridge')throw unavailable();

    const user='endpointEpoch' in source?{kind:'unique' as const,origin:source}:this.questionProvenance(caller,source).user;
    if(user.kind!=='none'&&user.kind!=='unique')throw unavailable();
    const origins=user.kind==='unique'?[user.origin]:caller.owner==='user'?[observedUserOrigin(this.store,caller.id,room.id)]:
      this.store.cooperationMembers(room.id).flatMap(id=>observedUserOrigin(this.store,id,room.id)??[]);
    const candidate=origins.length===1?origins[0]:undefined;
    const membershipId=candidate&&currentUserMembership(this.store,candidate,room.id);
    if(!candidate||!membershipId)throw unavailable();
    const origin=signal&&room.kind==='room'?{...candidate,membershipId}:candidate;
    const request_id=randomUUID(),expiresAt=Math.min(Date.now()+300000,deadline??Infinity);
    const request={kind:'form' as const,message:form.message,route:{roomId:room.id,memberId:peer.id},
      requestedSchema:{type:'object',properties:{choice:{type:'string',title:form.header,enum:['no','yes'],enumNames:[form.no,form.yes],
        ...(form.no==='先不换'?{description:'保持现在的设置'}:{})}},
        required:['choice'],additionalProperties:false}};

    const finish=(decision?:NativeUserDecision)=>{
      if(this.stopped||signal?.aborted)return;
      if(Date.now()>=expiresAt)return settle(false,'expired');
      if(decision?.kind==='form'&&(decision.action==='decline'||decision.action==='accept'&&decision.content.choice==='no'))
        return settle(false);
      if(signal&&this.producersPaused)return settle(false,'paused');
      if(decision?.kind!=='form'||decision.action!=='accept'||decision.content.choice!=='yes'||this.producersPaused||
        !currentUserMembership(this.store,origin,room.id)||!this.store.membershipMatches(caller.id,room)||!this.store.membershipMatches(peer.id,target)||
        this.store.getPeer(caller.id)?.sessionId!==caller.sessionId||this.store.getPeer(peer.id)?.sessionId!==peer.sessionId)
        return settle(false,'changed');
      settle(true);
    };

    const result=native.present({origin,request,signal:signal??new AbortController().signal,expiresAt,questionPresentation:{requestId:request_id},
      onAnswer:signal?finish:undefined});

    const presented=!signal||native.hasRequest(request_id);
    void result.then(decision=>{if(presented&&(!signal||!decision))finish(decision);})
      .catch(error=>{if(!this.stopped)this.store.event('claude.confirmation.failed',{peerId:peer.id,code:(error as BridgeError).code});});
    if(!presented)throw unavailable();
    return{request_id,origin,expiresAt};
  }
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
    const target=this.store.cooperationFor(peer.id);
    if(!target)throw new BridgeError('unpaired','所选成员没有活动房间。');
    this.requireEnabled(peer);
    if(p.action==='keep'||p.action==='restore'){
      if(!caller||!p.change_id||hasProfile(p)||membership?.paused)throw new BridgeError('invalid_arguments','权限选择需要当前搭档、change_id 和有效配对。');
      this.requireEnabled(caller);
      const permission_change=this.takeoverPermissions.decide(peer,p.change_id,p.action,caller);
      if(p.action==='restore')queueMicrotask(()=>void this.pump());
      return{member_id:peer.id,host:peer.host,session_id:peer.sessionId,permission_change};
    }
    if(p.change_id)throw new BridgeError('invalid_arguments','change_id 只用于权限选择。');
    if(p.action==='replace'){
      if(!caller||!p.actor)throw new BridgeError('invalid_arguments','更换后台 Claude 需要在当前房间向用户申请原生确认。');
      this.requireEnabled(caller);
      return this.claudeReplacements.request(caller,peer,codexProfileSchema.parse(p),
        (form,settle)=>this.confirmClaude(caller,this.store.peer(peer.id),form,settle,p.actor!));
    }
    const view=await this.profileCoordination.command(peer,p.action,p,caller) as Record<string,unknown>;
    if(!this.store.membershipMatches(peer.id,target)||caller&&!this.store.membershipMatches(caller.id,membership))
      throw new BridgeError('room_membership_changed','设置处理期间房间成员已改变，请重新查看当前设置。');
    if(peer.host==='agy'&&p.action!=='get')this.roomServices?.agy.launchInputsChanged();
    const permission_change=this.takeoverPermissions.view(this.store.peer(peer.id));
    return{...view,...(permission_change?{permission_change}:{})};
  }
  private prepareAgyWindow(peer:Peer,controller:Takeover['controller'],interrupt:boolean,windowGate?:boolean,release?:true){
    if(!this.roomServices)throw new BridgeError('room_host_required','Gemini 房间服务尚未就绪。');
    return openAgyWindow(peer,controller,interrupt,{
      store:this.store,config:this.config,home:this.home,takeovers:this.takeovers,runtime:this.roomServices.agy,adapter:this.adapters.agy,release,windowGate,
      authorize:()=>{
        this.requireEnabled(this.store.peer(peer.id));
        if(this.stopped||this.producersPaused||this.startupBlocked(peer.id))throw new BridgeError('session_changed','Gemini 房间正在交接，暂时不能打开窗口。');
      },
    });
  }
  private async hostingTarget(p:TargetSelector&{host?:'agy'|'codex';target_member_id?:string;target?:'self'|'partner';home?:string;cwd?:string},create=false):Promise<Peer>{
    if(p.host==='agy'){
      const peer=p.actor?roomControlMember(this.store,this.partnerActor(p.actor),p,{host:'agy'}):
        terminalControlMember(this.store,p,'agy',value=>value.kind!=='subagent'&&!!value.sessionId&&this.store.cooperationFor(value.id)?.kind==='room');
      if(p.cwd&&!sameDirectory(p.cwd,peer.cwd))throw new BridgeError('cwd_mismatch','所选目录与 Gemini 原会话不一致。');
      return peer;
    }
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
      let matches=this.store.peersForSession('codex',p.session_id).filter(peer=>peer.kind!=='subagent'&&(!p.home||this.store.endpoints(peer.id).some(ep=>ep.configHome&&sameDirectory(ep.configHome,p.home!))||sameDirectory(hostingRecord(this.store,peer)?.configHome??'',p.home!)));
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
    const p=targetSchema.parse(raw??{});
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

      const routing=all||neutral||input.resolves||input.required_responders||input.reply_expected?{
        requestKey:input.roomRequestKey??roomRequestFingerprint(input),broadcast:all||neutral&&!input.reply_expected&&!replyTo&&input.to===undefined&&!input.resolves,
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
  private async sendWithHealth(input:SendIntent,automaticSelection?:string,modSend?:ModSendScope):Promise<unknown>{
    const inventoryError=(error:unknown)=>{
      if(!(error instanceof BridgeError)||error.code!=='inventory_unverified'||automaticSelection)return error;
      const zh='还没查清有哪些可用的会话，这次没有新建后台成员，消息也没有发出。';
      const en='Available sessions could not be verified, so no background member was created and the message was not sent. Retry the same call shortly; don’t ask the user to resend.';
      return Object.assign(new BridgeError(error.code,zh),{user_text:zh,model_message:en});
    };
    const authorize=()=>{if(automaticSelection&&!this.store.selections.automaticDraft(input.actor,automaticSelection,this.config))throw new BridgeError('selection_expired','原发送草稿已结束，未自动启动或重发。');};authorize();
    const invoking=this.partnerActor(input.actor);
    if(!automaticSelection)this.traffic.record(invoking.id,'send');
    const cooperation=this.store.cooperationFor(invoking.id);
    if(modSend)checkSendMembership(modSend.membership,cooperation);
    const original=input,requestKey=()=>original.roomRequestKey??roomRequestFingerprint(original);
    const lineageReplay=this.store.selections.replayLineageDraft(invoking,input,this.config,requestKey);if(lineageReplay)return lineageReplay;
    const formationReplay=this.roomFormation?.formation.replayDraft(invoking,input);if(formationReplay)return formationReplay;
    if(input.resolves&&!input.message.trim())return this.sendRoom(input,invoking,modSend);
    const verifyOrigin=()=>{
      const current=this.partnerActor(input.actor);
      if(current.id!==invoking.id||current.sessionId!==invoking.sessionId)throw new BridgeError('session_changed','发起窗口的对话已经改变，原任务未提交。');
      this.requireEnabled(current);
    };
    const verifyRoute=()=>{
      verifyOrigin();
      checkSendMembership(cooperation,this.store.cooperationFor(invoking.id));
    };
    const submittedTarget=()=>automaticSelection?this.store.selections.submittedPartner(input.actor,automaticSelection,this.config)?.target:undefined;
    const canForm=!automaticSelection&&!!this.roomFormation&&input.actor.formationCapability&&this.store.endpoint(invoking.id)?.roomCapability===1;
    if(!cooperation&&!automaticSelection&&invoking.host==='claude'&&input.actor.formationCapability&&!canForm)
      throw new BridgeError('formation_unavailable','当前窗口的组队能力已改变，消息未提交。请重新连接后重试。');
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
    if(invoking.host==='agy'&&cooperation?.kind!=='room'&&!(canForm&&invoking.owner==='user'&&currentMemberEndpoint(this.store,invoking)?.mode==='agy-foreground'))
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
      return this.sendRoom(input,invoking,modSend);
    }
    const admit=()=>{
      const current=this.partnerActor(input.actor);
      if(!this.store.cooperationFor(current.id))this.requireLegacyAdmission([current],input.actor,automaticSelection,{kind:'inspect'});
    };
    admit();
    if(this.roomCoordinator||input.to!==undefined||input.close_topic||input.resolves||input.required_responders){
      const route=this.requireRooms().pairRoute(input,invoking,input.roomRequestKey);
      if(route.control)return this.sendRoom(input,invoking,modSend);
      if(route.replay){
        this.pairedSender(input.actor,true);
        return this.pairSendResult({message_id:route.replay.message.id},input,{},modSend);
      }
      input={...input,...route.input,roomRequestKey:route.requestKey};
    }
    input=await this.prepareOwnImages(input,invoking);
    verifyRoute();
    const invokingPair=this.store.pairFor(invoking.id);if(invokingPair)this.requireEnabled(this.store.peer(partnerOf(invokingPair,invoking.id)));
    if(this.startupActive||invokingPair&&this.startupBlocked(invokingPair.codex)){
      const {sender,pair}=this.pairedSender(input.actor,true),saved=this.acceptMessage(sender,pair,input,false);
      return this.pairSendResult(saved,input,{},modSend);
    }
    await this.syncPendingWindows(invokingPair?new Set(pairMemberIds(invokingPair)):undefined);
    verifyRoute();
    if(input.resolves){
      const {sender,pair}=this.pairedSender(input.actor,true);
      return this.pairSendResult(this.acceptMessage(sender,pair,input,true),input,{},modSend);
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
    if(!this.store.pairFor(invoking.id)){
      const verified=await this.selectionResolver.probeCandidates(invoking);
      verifyRoute();
      if(verified){
        authorize();admit();
        const held=heldDraft(input);if(held)return held;
        const draft=this.store.selections.create(invoking,input.actor,this.config,input) as {selection_id?:string;status?:string};
        return draft.status==='selection_required'&&draft.selection_id?
          this.store.selections.refresh(input.actor,draft.selection_id,this.config,verified):draft;
      }
    }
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
    return this.pairSendResult(saved,input,{stagedPartner,previouslyPaired},modSend);
  }

  private committedSendFallback(messageId:string,scope:'room'|'pair',error:unknown){
    this.pumpFailed('send_result:'+scope,error);
    queueMicrotask(()=>void this.pump());
    return{message_id:messageId,persisted:true,status:'unverified',read_confirmed:false,
      message:'Message saved. Delivery status unavailable. Do not resend.'};
  }
  private async pairSendResult(saved:{message_id:string},input:RoomSendRequest,options:{stagedPartner?:boolean;previouslyPaired?:boolean;control?:boolean},modSend?:ModSendScope){
    let resolutions;
    let timer:NodeJS.Timeout|undefined;
    try{
      resolutions=this.roomCoordinator&&this.store.rooms.savedResolutions(saved.message_id);
      const details=this.pairSendDetails(saved,input,options);

      const result=modSend?await Promise.race([this.runtimeHealth.trackHealth(details),new Promise<undefined>(resolve=>{
        timer=setTimeout(()=>resolve(undefined),Math.max(0,modSend.feedbackUntil-performance.now()));
      })]):await details;
      if(!result){
        queueMicrotask(()=>void this.pump());
        return{...saved,persisted:true,status:'unverified',read_confirmed:false,message:'Message saved. Delivery continues. Do not resend.',...(resolutions?{resolutions}:{})};
      }
      this.store.faults.recovered('send_result:pair');
      return{...result,...(resolutions?{resolutions}:{})};
    }catch(error){return{...this.committedSendFallback(saved.message_id,'pair',error),...(resolutions?{resolutions}:{})};}
    finally{clearTimeout(timer);}
  }
  private async pairSendDetails(saved:{message_id:string},input:RoomSendRequest,{stagedPartner=false,previouslyPaired=true,control=false}){
    const message=this.store.message(saved.message_id),sender=this.store.peer(message.from),partner=this.store.peer(message.to),pair=this.store.pairById(message.pairId)!;
    const history=['accepted','held'].includes(message.state)&&this.deletedSessions.availability.view(partner)?.state;
    if(history==='missing'||history==='checking')
      return {...saved,persisted:true,delivery_state:message.state,read_confirmed:false,status:'held',holding_reason:history==='checking'?'session_history_pending':'history_unavailable',
        message:historyUnavailableDelivery(partner.name,history==='checking')};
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
    const observedEffect=effectReader(this.store,pair.id,sender.id).capture();
    let availability:RuntimeAvailability;
    try{availability=await this.runtimeHealth.deliveryAvailability(sender,partner);}
    catch{availability={state:'unknown',reasons:['runtime availability check failed'],checked_at:Date.now()};}
    if(effectReader(this.store,pair.id,sender.id).status(observedEffect)==='ready')this.deliveryHealth.observe(pair,sender,partner,this.store.deliveryCounts(pair.id,sender.id,'active'),availability);
    const current=this.store.getMessage(saved.message_id)??(this.roomCoordinator?this.store.rooms.deliveryFor(saved.message_id,partner.id):undefined)??message;
    const health=this.runtimeHealth.peerHealth(partner),failed=health?.state==='failed'&&current.evidence?.includes('turn='+health.turnId+'，'),observed=['contextObserved','responded'].includes(current.state)&&!failed,paused=this.store.pairFor(sender.id)?.paused||['paused','needsHuman'].includes(this.store.peer(partner.id).state);
    const partnerEndpoint=this.store.endpoint(partner.id);if(partnerEndpoint?.daemon)await this.daemonWakeReady(this.store.peer(partner.id),partnerEndpoint);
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
  private checkEmbeddedWindows(peers:ReadonlyMap<string,Peer>,endpoints:readonly Endpoint[]):Promise<void>{
    return retireExitedCodexWindows(this.store,peers,endpoints,id=>
      this.producersPaused||!hostEnabled(this.config,'codex')||this.memberLifecycle.isRestarting(id));
  }
  private async syncPendingWindows(peerIds?:ReadonlySet<string>):Promise<void>{
    if(!peerIds)await this.pumpStage('daemon_sync',()=>this.daemons.sync());

    const paused=peerIds?[...peerIds].map(id=>this.store.peer(id)).filter(peer=>peer.state==='paused'):this.store.patrolPeers('paused');
    const windows=new Map<string,Peer>(),routes:Endpoint[]=[];
    await Promise.allSettled(paused.map(peer=>this.pumpStage('paused_window:'+peer.id,async()=>{
      if(!this.enabled(peer.id)||this.memberLifecycle.isRestarting(peer.id))return;
      const endpoint=this.store.endpoint(peer.id);if(!endpoint||endpoint.daemon||endpoint.pendingContext)return;
      const membership=this.store.cooperationFor(peer.id);

      if(!membership&&codexUserWindow(peer)&&endpoint.mode==='embedded'){
        windows.set(peer.id,peer);routes.push(...this.store.activeEndpoints(peer.id));return;
      }
      const probe=carrierProbe(peer,endpoint,membership);
      const value=await this.runtimeHealth.probeRuntime(peer,true);
      const current=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id);
      if(value.nativeState==='dead'&&!this.memberLifecycle.isRestarting(peer.id)&&current?.state==='paused'&&
        probe(current,this.store.endpoint(peer.id),member)){
        this.store.deactivate(peer.id,endpoint.epoch);this.store.updatePeer(peer.id,{state:'offline'});
        recordCarrierExit(this.store,current,endpoint,member);
      }
    })));
    if(windows.size)await this.pumpStage('paused_embedded_windows',()=>this.checkEmbeddedWindows(windows,routes));
    const endpoints=this.store.pendingContextEndpoints().filter(e=>e.pid&&e.procStart&&(!peerIds||peerIds.has(e.peerId))&&this.enabled(e.peerId));
    if(!endpoints.length)return;
    const states=await probeProcesses(endpoints.map(e=>({pid:e.pid!,procStart:e.procStart!,generationFormat:e.generationFormat})));
    for(let i=0;i<states.length;i++)if(states[i]==='dead')await this.pumpStage('pending_window:'+endpoints[i]!.peerId,()=>{
      const endpoint=endpoints[i]!,peer=this.store.getPeer(endpoint.peerId);
      const current=peer&&this.store.endpoint(peer.id);
      if(!peer||!current||!sameNativeEndpoint(endpoint,current))return;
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
      !!this.memberLifecycle.deliveryActivationHold(peer.id)||!!hostingGate(this.store,peer)||this.modOperations.blocksDelivery(peer);
  }
  private async monitorSession(raw:unknown):Promise<unknown>{
    const p=z.object({actor:actorSchema,context_key:text.optional(),mod_version:z.string().max(100).optional(),mod_revision:z.string().min(1).max(128).optional(),admit:z.boolean().optional(),notice_id:text.optional(),ready_boundary:z.boolean().optional()}).parse(raw),sender=this.actor(p.actor),pair=this.store.pairFor(sender.id);
    this.traffic.record(sender.id,'monitor');
    const held=(peer:Peer)=>peer.host==='claude'?this.claudeSubmissionHeld(peer):assertedTakeover(this.store,peer.id);
    const deferred=()=>({notices:[],...(p.notice_id&&sender.host==='claude'?{deferred:true}:{})});
    const membership=this.store.cooperationFor(sender.id);
    if(membership?.kind==='room'?this.groupNoticesHeld(sender):held(sender))return deferred();
    if(p.admit!==false)this.runtimeHealth.assertClaudeNoticeSession(sender);
    if(membership?.kind==='room'){
      if(!this.roomCoordinator||membership.paused||sender.sessionId!==p.actor.sessionId||p.actor.via||
        sender.host==='codex'&&(!p.context_key||this.store.setting('hookContext:'+p.context_key)!==sender.sessionId))return{notices:[]};
      this.roomCoordinator.context(p.actor);
      if(sender.host==='claude')this.pairAnomalies.integration(sender,{mod:true,modVersion:p.mod_version,modRevision:p.mod_revision});
      return this.store.transaction(()=>{
        const notices=[...this.rotationNotices(sender,{group:true,admit:p.admit!==false,noticeId:p.notice_id}),
          ...this.passiveRoomNotices(sender,p.admit!==false,p.notice_id,p.ready_boundary)];
        if(sender.host==='claude'&&p.actor.binding){
          const recovery=this.runtimeHealth.outageRecovery(sender,p.admit!==false,p.notice_id,{scope:this.roomNoticeScope(sender),revision:p.mod_revision});
          if(recovery)notices.push(recovery);
        }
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
    if(held(current))return deferred();
    if(p.admit!==false)this.runtimeHealth.assertClaudeNoticeSession(current);
    if(p.admit!==false&&p.ready_boundary)this.turnEnds.refresh(currentPair);
    if(p.admit!==false&&requestedNotice?.readyOnly&&!this.turnEnds.ready(currentPair,true))return{notices:[],deferred:true};
    const notices=p.admit===false?offered:this.runtimeHealth.admitNotices(currentPair,current,offered,scope,false,p.ready_boundary===true);
    const selected=[...this.rotationNotices(sender,{admit:p.admit!==false,noticeId:p.notice_id}),...notices];

    const recovery=this.runtimeHealth.outageRecovery(sender,p.admit!==false,p.notice_id);if(recovery)selected.push(recovery);

    return{notices:p.admit===false?selected.filter(n=>!n.readyOnly||this.turnEnds.ready(currentPair)).map(noticeSignal):selected};
    });
  }
  private registeredLaunch(peer:Peer,input:RegisterInput):void{
    if(peer.sessionId===input.sessionId&&peer.host===input.host&&!input.ownedLaunch&&this.enabled(peer.id))
      this.store.faults.sync('launch_activity:'+peer.id,()=>refreshRegisteredLaunch(this.home,peer,input.endpoint));
  }
  private rejoinClaude(input:RegisterInput,guard?:()=>void,resumed?:ReturnType<typeof resumedClaudeRegistration>){
    return managedRegistration(this.store,this.home,input,undefined,
      (proof,input)=>this.adapters.claude.corroborateRegistration(input,proof),guard,resumed&&{
        ...resumed,launching:()=>this.memberLifecycle.isPreparing(resumed.peerId)||this.memberLifecycle.isRestarting(resumed.peerId),
      });
  }
  private async register(input:RegisterInput,options:WindowRegistrationOptions={}):Promise<Peer & {binding?:Actor['binding']}>{
    const disabled=this.disabledRegistration(input);if(disabled)return disabled;
    if(input.host!=='claude'||input.kind==='subagent')return this.registerWindow(input,options);
    try{return await this.registerWindow(input,options);}
    finally{

      for(const peer of this.store.peersForSession('claude',input.sessionId))
        this.memberLifecycle.detachedMod.registration(peer.id,input.sessionId);
    }
  }
  private async registerWindow(input:RegisterInput,options:WindowRegistrationOptions){
    if(options.established===undefined)options={...options,established:this.windowRecovery.establishedWindow(input)};
    if(input.host==='codex')for(const managed of this.store.peersForSession(input.host,input.sessionId).filter(peer=>peer.owner==='nxbridge'))
      this.store.faults.sync('register_codex_launch_proof:'+managed.id,()=>{
        const records=managedRuntimes(this.home),bound=boundCodexRuntime(managed,this.store.endpoints(managed.id),records);
        const unresolved=records.filter(({value})=>value.peerId===managed.id&&!value.nativeExited);
        const runtime=bound?.keeper??(unresolved.length===1?unresolved[0]?.value:undefined);
        if(runtime)commitCodexLaunchProof(this.store,managed,runtime);
      });
    const resumed=input.host==='claude'?resumedClaudeRegistration(this.store,input):undefined;
    let child:ReturnType<typeof findClaudeChild>;
    if(input.host==='claude'&&process.platform==='linux'){

      const known=this.store.peersForSession('claude',input.sessionId).filter(peer=>{
        const endpoint=this.store.endpoint(peer.id);
        return !endpoint?.active||!endpoint.pid||!endpoint.procStart||!input.endpoint.pid||!input.endpoint.procStart||endpoint.pid===input.endpoint.pid&&endpoint.procStart===input.endpoint.procStart;
      }).map(peer=>peer.id);
      const launching=input.ownedLaunch&&this.store.getPeer(input.ownedLaunch.peerId);
      if(launching?.host==='claude')known.push(launching.id);
      child=findClaudeChild(this.home,input.sessionId,known);
      if(child?.phase==='starting'&&!child.native&&child.peerId===resumed?.peerId){
        await waitForClaudeNative(this.home,child);
        child=findClaudeChild(this.home,input.sessionId,known);
      }
    }
    const profileBefore=input.host==='claude'?new Map(this.store.peersForSession(input.host,input.sessionId).map(peer=>[peer.id,peer])):undefined;
    const owned=child?.native?.pid===input.endpoint.pid&&child.native.startedAt===input.endpoint.procStart?child:undefined;
    const childLease=child&&this.takeovers.get(child.peerId);

    if(owned&&(childLease||owned.handoffId||!['starting','active'].includes(owned.phase)))
      throw new BridgeError('stale_context','Claude 后台已经开始交接，旧回调已失效。');
    if(owned&&(resumed||this.store.setting('takeoverResumed:'+owned.peerId))){
      if(resumed?.peerId!==owned.peerId||!owned.configHome||!input.endpoint.configHome||!sameDirectory(owned.configHome,input.endpoint.configHome)||
        owned.native?.generationFormat&&owned.native.generationFormat!==generationFormat)
        throw new BridgeError('foreground_active','当前登记不属于已接续的 Claude 后台。');
      resumed.guard();
    }

    const rejoined=!child&&resumed?await this.rejoinClaude(input,options.afterReturn,resumed):undefined;
    const admitted=owned||rejoined?undefined:await this.takeovers.registration(input,options);
    if(owned&&physicalHold(this.store,this.store.peer(owned.peerId)))
      throw new BridgeError('managed_proof_unverified','Claude 正在核对原启动预约，未用迟到的登记接管成员。');
    const peer=owned?this.store.adopt(owned.peerId,{...input,endpoint:{...input.endpoint,managedSessionId:input.sessionId}}):
      rejoined??admitted??await this.windowRecovery.register(input,options);
    const binding=this.store.bindings.current(peer.id)??(input.endpoint.daemon?peer.rootBinding:undefined);
    const autoEndpoint=this.store.endpoint(peer.id);if(autoEndpoint)observeClaudeAuto(this.store,peer,autoEndpoint);
    if(peer.host==='claude'&&autoEndpoint?.nativeProfile){
      const profile=autoEndpoint.nativeProfile;
      this.profiles.adoptObserved(profileBefore?.get(peer.id)??peer,{model:profile.effective?profile.model:undefined,effort:nativeProfileEffort(profile)},profile.observedAt);
    }
    if(autoEndpoint)this.deletedSessions.observe(peer,autoEndpoint);
    if(this.store.setting('legacyTakeoverNeedsUser:'+peer.id))this.store.setSetting('legacyTakeoverNeedsUser:'+peer.id,null);
    const lease=this.takeovers.get(peer.id);if(lease?.adopted)await this.memberLifecycle.returnTakeover(peer.id,lease.id);
    this.store.selections.resumeHeld(peer.id,(intent,id)=>this.acceptRecoveredDraft(intent,id));
    const endpoint=this.store.endpoint(peer.id),evidence=endpoint?.codexPermission??endpoint?.daemon;if(evidence)this.store.updatePeer(peer.id,{permission:daemonPermission(evidence)});

    if(input.host!=='claude'||!input.endpoint.questionSupport&&!input.endpoint.modVersion&&!input.endpoint.modRevision)
      this.pairAnomalies.integration(peer,{});
    const result=()=>({...this.store.peer(peer.id),...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{}),
      ...(peer.host==='claude'&&binding&&endpoint?.bindingEpoch===binding.epoch&&endpoint.claudeTurnFloor!==undefined?
        {turnFloor:endpoint.claudeTurnFloor}:{})});
    if(!owned&&child?.peerId===peer.id&&input.kind!=='subagent'&&input.endpoint.pid&&input.endpoint.procStart){

      const foreground=lease?.claude?.foreground;
      if(!childLease&&!lease||admitted&&lease?.id===childLease?.id&&lease?.claude?.ready&&!lease.passive&&lease.assertedAt===undefined&&foreground&&
        foreground.epoch===input.endpoint.epoch&&foreground.pid===input.endpoint.pid&&foreground.procStart===input.endpoint.procStart&&
        binding&&foreground.bindingEpoch===binding.epoch&&takeoverMembershipMatches(this.store,lease)&&originalHolders(this.store,lease,this.store.peer(peer.id)))
        recordClaudeForeground(this.home,peer.id,input.endpoint.pid,input.endpoint.procStart,lease?.claude?.target);
    }
    if(input.host==='claude'&&peer.owner==='nxbridge'&&this.memberLifecycle.rearmClaudePolicy(peer,undefined,input))
      this.formationHosts?.poll(peer.id);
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
      blocker:z.enum(RELOAD_BLOCKERS).optional()}).parse(raw);
    const current=()=>{
      const receipt=readModReadReceipt(this.home,p.credential,true);
      if(!receipt.composer||receipt.sessionId!==p.session_id||!receipt.revision)return;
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
    if(!window||at===undefined||!input.endpoint.modRevision)return Object.assign(error,CLAUDE_CONTEXT_UNVERIFIED);
    const binding=this.store.bindings.get(windowKey(window)),peer=binding?.active?this.store.getPeer(binding.peerId):undefined;
    if(!binding||!peer||!this.enabled(peer.id)||input.expectedBinding&&
      (input.expectedBinding.key!==binding.key||input.expectedBinding.epoch!==binding.epoch)||input.expectedContextRecovery)
      return Object.assign(error,CLAUDE_CONTEXT_UNVERIFIED);
    const boundary=claudeRecoveryBoundary(binding),same=binding.sessionId===input.sessionId,endpoint=this.store.endpoint(peer.id);
    let direct=false;
    try{
      const receipt=readModReadReceipt(this.home,credential,true);
      direct=receipt.composer===true&&receipt.revision===input.endpoint.modRevision&&receipt.sessionId===input.sessionId&&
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
      user_text:'本窗口的连接尚未恢复。Claude 正常结束一轮后，nxbridge 会在确认空闲时尝试重连。消息保留原状态。',
      model_message:'This call did not run. nxbridge tries to reconnect after a clean turn ends. Resend only after reconnection if still needed.',
      recoverable:true,uncertain:false,
    });
    if(peer.owner==='nxbridge'){
      if(direct&&(same||expired)&&(!binding.transitioning||expired)){
        this.store.faults.sync('claude_context_hold:'+peer.id,()=>
          this.store.transaction(()=>recordContextHold(this.store,peer,binding)));
        return Object.assign(error,{
          user_text:`nxbridge 暂时确认不了后台 Claude「${peer.name}」现在用的是哪个会话，正在自动核对，消息都留着。`,
          model_message:'This call did not run. nxbridge is checking the original Claude session. Messages are held.',
        });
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

    if(!actor.via&&endpoint?.modRevision!==undefined&&endpoint.modRevision!==MOD_REVISION&&!this.pairAnomalies.requiresComposer(peer))return;
    if(!this.composerVerified(actor,credential,disabledPeer)){
      const current=currentMemberEndpoint(this.store,peer);
      const step=current?manualReloadAdvice(current.manualReload).zh:'请先核对原窗口的插件连接。';
      throw new BridgeError('composer_unverified','这个窗口没能确认这条命令是你本人输入的，没有执行。'+step+'确认插件已加载后再输入一次命令。');
    }
    if(peer.enabled!==false)this.questionUserReturned(peer);
  }
  private async modWrite(input:Record<string,unknown>,actor:Actor,receipt:ModReadReceipt,endpointEpoch:string,admit:()=>void):Promise<unknown>{
    const binding=input.binding as Actor['binding'];
    if(input.sessionId!==receipt.sessionId||input.contextStart!==false||!binding||binding.key!==actor.binding?.key||binding.epoch!==actor.binding.epoch)throw new BridgeError('session_changed','Mod 写入上下文已改变。');
    if(!path.isAbsolute(receipt.configHome)||process.platform==='win32'&&/^(?:\\\\|\/\/)/.test(receipt.configHome))throw new BridgeError('hook_identity_unavailable','此配置目录须由 Mod 进程直接核验。');
    const deadline=performance.now()+9000;
    const identity=await claudeIdentity(receipt.sessionId,{pid:receipt.native.pid,home:receipt.configHome,timeout:2000,...(process.platform==='win32'?{readNative:()=>{this.hookIdentity??=new WindowsIdentitySession(this.home);return this.hookIdentity.read(receipt.native.pid,2000,false,'claude');}}:{})});
    const {peer,endpoint}=this.modReadPeer(actor,receipt,endpointEpoch);
    if(!endpoint.configHome||identity.pid!==receipt.native.pid||identity.native.startedAt!==receipt.native.procStart||input.inbox!==endpoint.address||input.mod_revision!==receipt.revision)throw new BridgeError('unverified_identity','Mod 写能力不属于当前原生窗口。');
    let modSend:ModSendScope|undefined;
    if(input.operation==='send'){
      const membership=this.store.cooperationFor(peer.id);
      if(!membership||input.via||input.agentId||typeof input.message!=='string'||input.image_refs&&!Array.isArray(input.image_refs)||
        roomImageSelection(input.message,input.image_refs as string[]|undefined).refs.length)
        throw new BridgeError('mod_long_operation','这次发送需要完整进程通道。');
      modSend={membership,feedbackUntil:deadline-4000};
    }
    admit();
    return mod(input,{home:this.home,configHome:endpoint.configHome,configHomeExplicit:endpoint.configHomeExplicit,identity,request:async<T>(method:string,params:unknown,options:Parameters<ModExecution['request']>[2])=>{
      const timeout=remainingTime(deadline,options?.timeout??130000);let timer:NodeJS.Timeout|undefined;
      try{return await Promise.race([this.dispatchAdmitted(method,params,false,{connected:()=>performance.now()<deadline,modSend}) as Promise<T>,new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new DeliveryError('timeout','Mod 本地调用超时，结果尚未确认。',true)),timeout);})]);}
      finally{clearTimeout(timer);}
    }});
  }
  private async modRead(actor:Actor,operation:ModReadOperation,receipt:ModReadReceipt,endpointEpoch:string,nativeHealth?:TurnHealth,latchProtocol?:1):Promise<unknown>{
    return this.perf.measure('ipc','modRead:'+operation,()=>this.readModState(actor,operation,receipt,endpointEpoch,nativeHealth,latchProtocol));
  }
  private readModState(actor:Actor,operation:ModReadOperation,receipt:ModReadReceipt,endpointEpoch:string,nativeHealth?:TurnHealth,latchProtocol?:1){
    const prepare=(write:boolean)=>{
      const {peer:before,endpoint}=this.modReadPeer(actor,receipt,endpointEpoch);
      let peer=before,turnFloor=endpoint.claudeTurnFloor;
      if(!write)this.traffic.record(peer.id,operation==='status'?'mod_status':'mod_monitor');
      if(!this.enabled(peer.id))return ()=>operation==='monitor'?{...this.offResult(peer),notices:[]}:this.offResult(peer);
      const prior=endpoint.nativeHealth;
      if(nativeHealth){
        const fresh=acceptNativeHealth(prior,nativeHealth,turnFloor,false);
        const newerMeasure=nativeHealth.claudeRateLimits&&nativeHealth.claudeRateLimits.at<=(Date.now()+1000)&&
          nativeHealth.claudeRateLimits.at>(prior?.claudeRateLimits?.at??-Infinity)?nativeHealth.claudeRateLimits:undefined;
        if(fresh||prior&&newerMeasure){
          if(!write)return;
          const observed={...(fresh?nativeHealth:prior!),source:'native-mod' as const,claudeRateLimits:newerMeasure??prior?.claudeRateLimits};
          if(prior?.turnSeq!==undefined&&observed.turnSeq===undefined)turnFloor=Math.max(turnFloor??0,prior.turnSeq);
          this.store.saveEndpoint({...endpoint,nativeHealth:observed,claudeTurnFloor:turnFloor});
          if(newerMeasure)this.providerPauses.observeClaudeMeasure(peer,endpoint,observed);
          if(fresh){
            this.turnEnds.native(peer,observed);
            this.roomServices?.rejectImage(peer,endpoint,nativeHealth);
            this.providerPauses.observeClaude(peer,endpoint,observed);
          }
        }
      }
      const pair=this.store.pairFor(peer.id);
      let pulse:(()=>void)|undefined;
      if(write){
        if(operation==='status')peer=this.claudeHeartbeat(actor,peer);
        this.pairAnomalies.integration(peer,{mod:true,modVersion:endpoint.modVersion,modRevision:receipt.revision});
      }else{

        const group=this.store.cooperationFor(peer.id);
        if(group?.kind==='room'&&this.deliveryHealth.needsReconciliation(group.id,peer.id)||this.roomServices?.nativeUser.hasPending(peer.id)||
          operation==='monitor'&&pair&&!pair.paused||
          operation==='status'&&prior?.terminal&&prior.turnSeq!==endpoint.claudeTurnSettled)return;
        pulse=this.pairAnomalies.pendingModPulse(peer,endpoint.modVersion,receipt.revision);
        if(!pulse)return;
      }
      return ()=>{
        const value=this.modReadView(actor,operation,peer,endpoint,pair,write);
        if(pulse)this.store.afterCommit('mod_heartbeat',pulse);

        const turnScope=latchProtocol===1&&operation==='status'?this.claudeTurnScope(peer,endpoint):undefined;
        return turnFloor===undefined&&turnScope===undefined?value:{...value,turnFloor,turnScope};
      };
    };

    return withRuntimeObservation(this.home,()=>this.runtimeHealth.withModelLogs(()=>this.codexHooks.withConfigObservation(()=>
      this.store.withObservation(()=>this.store.readSnapshot(()=>prepare(false))?.())??this.store.transaction(()=>prepare(true)!()))));
  }
  private modReadView(actor:Actor,operation:ModReadOperation,peer:Peer,ownEndpoint:Endpoint,pair:Pair|undefined,write:boolean){
    const group=this.store.cooperationFor(peer.id);
    if(operation==='monitor'){
      if(group?.kind==='room'){
        if(!this.roomCoordinator||group.paused||this.groupNoticesHeld(peer))return{notices:[]};
        const recovery=this.runtimeHealth.outageRecovery(peer,false,undefined,{scope:this.roomNoticeScope(peer),revision:ownEndpoint.modRevision});
        return{notices:[...this.store.contextNotices(peer.id).map(n=>({id:n.id,source:'context_rotation',wake:false})),

          ...(write?this.passiveRoomNotices(peer).map(noticeSignal):[]),...(recovery?[noticeSignal(recovery)]:[])]};
      }
      if(this.claudeSubmissionHeld(peer))return{notices:[]};
      const changed=changeNotices(this.store,peer,{admit:false});if(changed.length)return{notices:changed};
      const loss=pairLoss(this.store,peer);if(loss)return{notices:lossNotices(this.store,peer,loss,{admit:false})};
      if(!pair||pair.paused||['paused','needsHuman','offline'].includes(peer.state))return{notices:[]};

      this.runtimeHealth.refreshNoticeConditions(pair,'mod_monitor');
      const recovery=this.runtimeHealth.outageRecovery(peer,false);
      return{notices:[...this.store.contextNotices(peer.id).map(n=>({id:n.id,source:'context_rotation',wake:false})),...this.deliveryHealth.peek(pair.id,peer.id).filter(n=>!n.readyOnly||this.turnEnds.ready(pair)).map(noticeSignal),...(recovery?[noticeSignal(recovery)]:[])]};
    }
    const partner=pair?this.store.peer(pair.codex):undefined,loss=!pair?pairLossView(this.store,peer,this.config):undefined;
    const permission=pair?permissionGuidance(partner!,peer,ownEndpoint):undefined;

    const observation=this.statusObservation(true,write),selfFacts=observation.facts(peer),partnerFacts=partner&&observation.facts(partner);
    const member=(value:Peer,source=observation.facts(value))=>{
      const {health,native_issue,...facts}=source;
      return{id:value.id,state:value.state,...facts,...(native_issue&&native_issue.kind!=='tool_failed'?{native_issue}:{}),...(health?{health:{state:health.state,progressEvidence:health.progressEvidence,...(health.retry?{retry:health.retry}:{}),...(health.modelRequest?{modelRequest:health.modelRequest}:{})}}:{})};
    };
    const ids=partner?[peer.id,partner.id]:[peer.id],formation=this.formationStatus(peer);
    const windowRecovery=!group?this.windowRecovery.status(peer.id):undefined;
    const continuation=group?.kind==='room'?undefined:this.continuationStatus(peer,windowRecovery);
    const roomIds=group?.kind==='room'&&this.roomCoordinator
      ?this.store.readSnapshot(()=>this.store.cooperationMembers(group.id).filter(id=>this.enabled(id))):undefined;
    const issues=this.integrationIssues(roomIds??ids,false,false,group?.kind==='room',true,observation.read.refresh);
    const status={
      self:member(peer,selfFacts),incidents:observation.views(ids),
      ...(windowRecovery?{window_recovery:windowRecovery}:{}),
      ...formation,

      integrationIssues:roomIds?issues.filter(issue=>'peerId'in issue&&issue.peerId===peer.id):issues,
      ...this.modOperations.status(peer,write),
    };
    if(roomIds&&group){
      const old=this.store.legacyPairFor(peer.id);
      const diagnostics={incidents:observation.views(roomIds),integrationIssues:issues};
      const view=modStatusWire(redactDiagnosticView({...status,...this.roomStatus(actor,diagnostics,true,formation,observation,write),paired:!!old,
        ...(old?{partner:member(this.store.peer(old.codex)),paused:group.paused}:{})}));

      if(Buffer.byteLength(JSON.stringify(view))>32768&&'problems'in view){
        const {lines:_lines,problems:_problems,...brief}=view;
        return brief;
      }
      return view;
    }
    const waiting=partner&&this.waitingContext(partner,observation.read.endpoint(partner));
    const admission=pair&&this.runtimeHealth.deliveryAdmission(peer,pair,permission);
    const projection=observation.project({room:pair&&{...pair,kind:'pair'},selfId:peer.id,
      ...(admission?{inboundHeld:new Map([[peer.id,admission.inbound.held]])}:{}),
      ...(formation.agy_enrollment?{agy_enrollments:[formation.agy_enrollment]}:{formation:formation.formation_plan}),
      configuration:this.configurationReload.status.problem,
      upgrade:this.upgradeStatus(ids),
      members:[this.statusMember(peer,selfFacts),...(partner&&partnerFacts?[this.statusMember(partner,partnerFacts)]:[])],
      continuation,loss,permission,waitingContext:waiting?partner?.id:undefined,incidents:status.incidents,integrationIssues:status.integrationIssues});
    return modStatusWire({...status,status_bar:projection.status_bar,completion_guard:selfFacts.completion_guard,notes:this.runtimeHealth.incidentNotes(partner?[partner.id]:[],peer.id,status.incidents.filter(row=>row.peerId===partner?.id)),paired:!!pair,...(loss?{pair_lost:loss}:{}),...(permission?{permission_guidance:permission}:{}),...(pair?{paused:pair.paused,waiting_context:waiting,partner:member(partner!,partnerFacts),...observation.nativeFeedback(peer)}:{}),
      ...(pair&&this.roomServices?{native_requests:this.roomServices.nativeUser.status(peer.id)}:{}),
      ...(pair?observation.expired(pair.id,peer.id).fields:{}),
      ...(admission?{delivery_admission:admission}:{})},projection.problems);
  }
  private deferOutdatedServiceNotice():boolean{
    if(this.handoffInProgress())return true;
    if(this.noticeStartupReservation===undefined){

      this.noticeStartupReservation=this.observeStartupReservationNotice();
      setImmediate(()=>{this.noticeStartupReservation=undefined;}).unref();
    }
    return this.noticeStartupReservation;
  }
  private integrationIssues(ids:readonly string[],includeMessage=false,global=false,strictScope=false,modHeartbeat=false,
    refresh=(peer:Peer)=>this.memberLifecycle.modRefreshStatus(peer)){
    const configs=this.codexHooks.configIssues(global?undefined:ids,false,strictScope);
    const runtimes=this.codexHooks.runtimeIssues(ids,false,strictScope?()=>this.upgradeBlocker(ids):undefined);
    const issues=this.store.faults.map('status_integration',[...ids],id=>id,peerId=>this.runtimeHealth.integrationIssues(peerId,includeMessage)).flat().filter(issue=>{
      if(issue.code==='hooks_refresh_pending')return false;

      if(modHeartbeat&&issue.code==='mod_missing'&&'quiet'in issue&&issue.quiet)return false;
      if(issue.code==='hooks_restart_required'&&'owner'in issue&&issue.owner==='user'&&configs.some(config=>config.code==='hooks_restart_required'&&config.user_windows.some(window=>window.peer_id===issue.peerId&&window.certainty==='confirmed')))return false;
      if(issue.code!=='hooks_trust_required')return true;
      const peer=this.store.peer(issue.peerId),configHome=this.runtimeEndpoint(peer.id)?.configHome??this.config.codexHome;
      return !configHome||!configs.some(config=>config.code==='hooks_trust_required'&&sameDirectory(config.config_home,configHome));
    });
    const roomMembers=global||strictScope?ids:[...new Set(ids.flatMap(id=>{const room=this.store.cooperationFor(id);return room?.kind==='room'?this.store.cooperationMembers(room.id):[id];}))];
    const restarts=roomMembers.flatMap(peerId=>{
      const peer=this.store.peer(peerId),state=refresh(peer);
      if(!state?.status_text)return[];
      return[modIntegrationIssue(peer,state.state==='conflict'?'takeover_wait':'claude_mod_restart',state,includeMessage)];
    });
    const delayed=this.hookIdentityChecks.hasFailures?ids.flatMap(peerId=>{
      const peer=this.store.peer(peerId),configHome=currentMemberEndpoint(this.store,peer)?.configHome;
      const issue=configHome&&peer.sessionId&&this.hookIdentityChecks.issue({host:peer.host,sessionId:peer.sessionId,configHome},peerId);
      return issue?[{...issue,...(includeMessage?{message:issue.human_message}:{})}]:[];
    }):[];
    const identity=ids.flatMap(id=>{const issue=this.identities.issue(id);return issue?[issue]:[];});
    return[...issues.filter(issue=>!['mod_stale','mod_missing','claude_mod_reload_pending'].includes(issue.code)||
      !restarts.some(state=>state.peerId===issue.peerId)),...restarts,...configs,...runtimes,...delayed,...identity];
  }
  codexHookAutoRefresh():boolean{return process.platform!=='win32'||this.runtime?.windowsIndependent===true;}
  private upgradeBlocker(ids:readonly string[]):string|undefined{
    const id=ids.find(id=>this.store.getPeer(id)?.host==='agy'&&this.roomServices?.agy.handoffTurn(id));
    return id?roomMemberName(this.store.peer(id)):undefined;
  }
  private pendingUpgrade(){
    const intent=verifiedUpgrade(this.home,this.runtime?.buildId);
    if(intent)return{...intent,notice:upgradeNotice(currentUpgradeRetry(this.home,intent))};
  }
  private upgradeStatus(ids:readonly string[]){
    const since=this.upgradeFence?.since;
    if(since===undefined){

      const pending=this.pendingUpgrade();
      return pending?{since:pending.createdAt,notice:pending.notice,waiting_for:this.upgradeBlocker(ids)}:undefined;
    }
    const notice=this.upgradeFence?.notice;
    if(notice)return{since,notice};
    const active=this.nativeControls.pendingFor(ids)??this.nativeControls.pending;
    if(!active)return{since,waiting_for:this.upgradeBlocker(ids)};
    let peer=active.memberId?this.store.getPeer(active.memberId):active.sessionId?this.store.find('codex',active.sessionId):undefined;
    if(peer?.kind==='subagent')peer=peer.rootPeerId?this.store.getPeer(peer.rootPeerId):peer.parentId?this.store.find(peer.host,peer.parentId):undefined;

    return{since,waiting_for:peer&&ids.includes(peer.id)?roomMemberName(peer):undefined,operation:active.operation};
  }

  private waitingContext(peer:Peer,endpoint:Endpoint|null|undefined){
    return (this.store.bindings.current(peer.id)?.transitioning===true||endpoint?.pendingContext===true)&&this.store.hasPendingPairMessage(peer.id);
  }
  private statusMember(peer:Peer,facts:ReturnType<Broker['memberFacts']>){
    return {...peer,...facts,member_id:peer.id,address:peer.id};
  }
  private statusWork(peer:Peer,readChild=(id:string)=>this.runtimeHealth.observedClaudeChild(id)):StatusWork{
    const canWake=peer.state==='offline'&&peer.owner==='nxbridge'&&peer.host==='claude';
    const recorded=hasCarrierExitRecord(this.store,peer.id);
    if(!canWake&&!recorded)return{};
    const member=this.store.cooperationFor(peer.id);
    if(!member)return{};

    const work:StatusWork={};
    if(canWake&&member.kind==='room'&&this.roomServices?.runtime.hasPendingWork(peer.id))work.wake_pending=true;
    if(!recorded)return work;
    const child=peer.host==='claude'?readChild(peer.id):undefined;
    const foreground=!!this.takeovers.get(peer.id)||child?.phase==='user'||child?.phase==='handoff';
    const exit=!foreground&&!currentMemberEndpoint(this.store,peer)&&carrierStatus(this.store,peer,member,()=>
      !!this.roomServices?.nativeUser.involves(peer.id)||this.deliveryHealth.pendingNoticeReceipts(member.id,peer.id).size>0);
    if(exit)work.carrier_exit=exit;
    return work;
  }
  private memberFacts(peer:Peer,loginAttempts:Map<string,LoginAttempt>,compact:boolean,read:StatusReads,
    clocks:Map<string,ConditionSince>,time:ClockSample){
    let provider:ReturnType<Broker['providerFacts']>|undefined;
    const readFacts=()=>{
      const observed=this.runtimeHealth.peerHealth(peer,compact?'compact':true,loginAttempts,read.child);
      const since=this.runtimeHealth.conditionSince(peer,observed,time);
      const work=this.statusWork(peer,read.child);
      clocks.set(peer.id,{...since,...this.runtimeHealth.conditions.viewWork(peer,work,time)});
      const health=observed?.modelRequest&&since.retry!==undefined?
        {...observed,modelRequest:{...observed.modelRequest,since:since.retry}}:observed;
      const providerEndpoint=peer.host==='codex'?this.store.endpoint(peer.id):undefined;
      const budget=providerEndpoint&&(this.providerRetries.get(providerEndpoint.address)??this.store.setting<Record<string,unknown>>('providerRetries:'+providerEndpoint.address));

      const start=health?.modelRequest?.blocking?since.retry:health?.state==='networkRetrying'?since.network:undefined;
      const retryBudget=budget&&{...budget};
      if(retryBudget&&(start===undefined||time.now-start<QUIET_MS))delete retryBudget.warning;
      provider=this.providerFacts(peer,{health});
      const recovery=this.memberLifecycle.recoveryStatus(peer),change=this.takeoverPermissions.view(peer),progress=read.refresh(peer);
      const refresh=progress?.status_text&&modProblem(peer.id,progress.state==='conflict'?'takeover_wait':'claude_mod_restart',progress,time.now).quiet?{...progress,quiet:true}:progress;
      const {endpoint,facts:memberFacts}=read.member(peer),rulesGap=memberFacts.rules_gap;
      const rulesReady=this.roomServices?.instructions.revision?this.roomServices.instructions.adopted(peer):undefined;
      const status_text=change&&takeoverPermissionStatus(change,{host:peer.host,member_id:peer.id,name:peer.name});
      const permission_hold=this.takeoverPermissions.hold(peer.id),takeover_wait=this.takeovers.wait(peer.id,'member');
      const partner_profile=this.profiles.view(peer,{now:time.now});
      const inputWait=this.codexInput.status(peer);
      const agyWait=agyForegroundWait(this.store,peer);
      const member=this.store.cooperationFor(peer.id),enabled=this.enabled(peer.id);
      const child=peer.host==='claude'?read.child(peer.id):undefined;
      const foreground=!!this.takeovers.get(peer.id)||child?.phase==='user'||child?.phase==='handoff';
      const window=memberFacts.user_window;
      const retryPair=member?.kind==='pair'&&member.id===peer.launchFailure?.unsubmittedPairId&&this.store.pairFor(peer.id);
      const retryBlocked=retryPair&&(!this.enabled(retryPair.claude)||this.memberLifecycle.isPreparing(peer.id)||!!recovery||
        !!this.store.endpoint(peer.id)||this.deletedSessions.pendingCreation(peer.id)||this.implicitLaunchHeld(this.store.peer(retryPair.claude)));
      const actions=carrierActions(peer,member,endpoint,window,foreground,!enabled||this.producersPaused||!!retryBlocked||
        peer.host==='codex'&&this.nativeTargetBlocked(peer.id)||this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isRetiring(peer.id));
      const unavailable=enabled&&this.deletedSessions.availability.view(peer)?.state==='missing';
      const facts={enabled,...actions,...work,...(unavailable?{history_unavailable:true}:{}),...(retryBudget?{retryBudget}:{}),...provider,...(rulesReady===false?{rules_ready:false}:{}),...(rulesGap?{rules_gap:rulesGap}:{}),...this.runtimeHealth.deliveryGuidance(peer,undefined,{health}),...(recovery?{recovery}:{}),...(refresh?{mod_reload_restart:refresh}:{}),...(health?.nativeIssue?{native_issue:health.nativeIssue}:{}),...(health?{health}:{}),
        ...(inputWait?{codex_input_wait:inputWait}:{}),partner_profile,...(agyWait?{agy_foreground_wait:agyWait}:{}),...(permission_hold?{permission_hold}:{}),...(takeover_wait?{takeover_wait}:{}),...(peer.serviceTier!==undefined?{serviceTier:partner_profile.effective.serviceTier}:{}),...(change?{permission_change:{...change,...(status_text?{status_text}:{})}}:{}),completion_guard:this.turnEnds.status(peer,read.endpoint)};
      const target={...peer,...facts},takeoverCommand=memberOpenCommand(target,{paused:member?.paused});
      return{...facts,...(takeoverCommand?{takeoverCommand}:{}),
        ...(facts.delivery_wait?{delivery_wait:statusDeliveryWait(target,facts.delivery_wait,member?.paused)}:{})};
    };
    let facts:ReturnType<typeof readFacts>|undefined;
    this.store.faults.sync('member_facts:'+peer.id,()=>{facts=readFacts();});
    if(facts)return facts;
    const unavailable:Partial<ReturnType<typeof readFacts>>&{enabled:boolean;state:'unknown';diagnosticUnavailable:true}=
      {enabled:this.enabled(peer.id),...provider,state:'unknown',diagnosticUnavailable:true};
    return unavailable;
  }
  private readStatus<T>(project:()=>T):T{
    return redactDiagnosticView(this.withNoticeObservation(project));
  }
  status(actor?:Actor,options?:{heartbeat?:boolean;modelView?:boolean}):unknown{
    const status=this.readStatus(()=>this.statusSnapshot(actor,options));
    return actor?.host==='claude'&&options?.heartbeat?modStatusWire(status as Record<string,unknown>):status;
  }
  private duplicateRuntimeStatus(ids:string[]){
    const snapshot=observedRuntimeDuplicates(this.home,ids);
    if(!snapshot)return[];
    return snapshot.duplicates.map(({id,pending})=>{
      const bound=boundCodexRuntime(this.store.peer(id),this.store.endpoints(id),snapshot.records);
      return{member_id:id,retained_runtime_id:bound?.keeper.id??null,others:pending.filter(value=>value.id!==bound?.keeper.id).map(value=>({runtime_id:value.id,state:value.state,
        ...(!supportsDuplicateCodexStop(value)||bound&&!supportsDuplicateCodexKeeper(bound.keeper)?{retirement_hold:'runtime_duplicate_endpoint_unverified'}:{})}))};
    });
  }
  private statusSnapshot(actor?:Actor,options?:{heartbeat?:boolean;modelView?:boolean;retirements?:Awaited<ReturnType<typeof retirementViews>>},output:'full'|'model'='full'):unknown {
    const retirements=this.claudeReplacements.projectRetirements(options?.retirements??Object.entries(this.memberLifecycle.retirements()).map(([peerId,value])=>retirementStatus(peerId,value)));
    const observer=actor?this.actor(actor):undefined,pairScope=observer?this.store.pairFor(observer.id):undefined;

    if(observer)this.traffic.record(observer.id,options?.heartbeat?'heartbeat':options?.modelView?'model_status':'status');
    const outgoing=observer&&this.runtimeHealth.staleDeliveryNote(observer),observerRoom=observer&&this.store.cooperationFor(observer.id);
    const ids=(observer?observerRoom?.kind==='room'?this.store.cooperationMembers(observerRoom.id):pairScope?pairMemberIds(pairScope):[observer.id]:this.store.peers().map(peer=>peer.id)).filter(id=>this.enabled(id));

    const full=output==='full',background=full||!this.roomCoordinator||observerRoom?.kind!=='room'?claudeBackground(this.home,this.config):undefined;
    const modHeartbeat=observer?.host==='claude'&&options?.heartbeat===true,observation=this.statusObservation(false,modHeartbeat);
    const capability={identityIssues:this.store.faults.map('status_identity',ids,id=>id,peerId=>{const issue=this.identities.issue(peerId);return issue?[issue]:[];}).flat(),...(background?{claudeBackground:background}:{}),
      ...(full?{pluginCaches:installedCacheStatus(this.home),processProbes:processProbeStatus(),processAncestry:processAncestryStatus(),...(this.resources?{resources:this.resources.snapshot()}:{})}:{}),
      integrationIssues:this.integrationIssues(ids,false,!observer,observerRoom?.kind==='room',modHeartbeat,observation.read.refresh),
      ...(observer?.host==='claude'&&this.enabled(observer.id)?this.modOperations.status(observer,options?.heartbeat===true):{})};
    const systemProblems:StatusProblem[]=[];
    this.store.faults.sync('status_runtime_duplicates',()=>{
      const rows=this.duplicateRuntimeStatus(ids);
      if(rows.length)Object.assign(capability,{runtime_duplicates:rows});

    });
    if(this.roomCoordinator)Object.assign(capability,actor?{capabilities:this.roomCoordinator.capabilities}:this.roomCoordinator.capabilities);
    const incidents=this.runtimeHealth.incidentViews(ids,observation.read.endpoint);
    const notes=this.runtimeHealth.incidentNotes(ids,observer?.id,incidents);

    const retiredScopeIds=observer&&retirements.length?new Set<string>(ids):undefined;
    if(observer&&retiredScopeIds){
      const coop=this.store.cooperationFor(observer.id);
      const former=coop?[...this.store.rooms.members(coop.id,true).filter(m=>m.leftAt!==null),...this.store.rooms.previousMembers(observer.id)]:this.store.rooms.previousMembers(observer.id);
      for(const row of former){
        const peer=this.store.getPeer(row.peerId);
        if(peer?.owner==='nxbridge')retiredScopeIds.add(peer.id);
      }
    }

    if(full){

      const reads=ids.flatMap(id=>{const value=this.store.setting<{sessionId?:string}>('modReadDiagnostic:'+id);return value&&value.sessionId===this.store.peer(id).sessionId?[value]:[];});
      if(reads.length)Object.assign(capability,{mod_read_diagnostics:reads});
    }
    const scopedRetirements=retiredScopeIds?retirements.filter(value=>retiredScopeIds.has(value.peerId)):retirements;
    const deletionRetirements=observer?[]:this.deletedSessions.rooms?.retirements()??[];
    for(const row of scopedRetirements)if(!('replacement'in row&&row.replacement)&&!deletionRetirements.some(issue=>issue.member_id===row.peerId))
      systemProblems.push(retirementProblem(row));
    Object.assign(capability,{retirements:scopedRetirements,incidents,notes:outgoing?[outgoing,...notes]:notes,...(full?{rpc:this.adapters.codex.rpcMetrics?.()}:{}),degraded:this.store.faults.status().filter(value=>value.degraded).map(value=>actor?{stage:value.stage.split(':')[0],count:value.count,retryAt:value.retryAt}:value),outageLedger:brokerOutageDiagnostic(this.home)});
    if(full)Object.assign(capability,{codexHookAutoRefresh:this.codexHookAutoRefresh(),startupRoutes:this.startupStatus(ids),hookTimings:ids.flatMap(id=>{const timing=this.pairAnomalies.hookTimings(this.store.peer(id));return timing?[timing]:[];})});
    if(!observer)Object.assign(capability,{brokerTraffic:{...this.traffic.snapshot(),perf:this.perf.snapshot(true)},controlCommandStarts:controlCommandStarts(),managedRecovery:this.store.faults.map('status_recovery',ids,id=>id,id=>{
      const peer=this.store.peer(id),incident=this.managedRecovery.get(id);
      const value=incident&&currentRecoveryScope(incident,this.store.cooperationFor(id))&&this.memberLifecycle.publicRecoveryIncident(peer,incident);
      if(!value||value.sessionId!==peer.sessionId||value.state==='closed')return[];
      const wait=claudeRecoveryWait(value);
      return[{peer_id:id,state:value.state,precondition:wait?.code??value.preconditionCode,attempts:value.attempts.length,since:wait?wait.since:value.openedAt}];
    }).flat()});
    const frozen=this.frozenProfiles.read(this.home,this.config,full);

    const profileWarnings=[...new Set([...this.config.profileWarnings??[],...frozen.warnings])];
    if(profileWarnings.length)systemProblems.push({code:'profile_warnings',owner:'auto',zh:'搭档默认设置有变化。'+profileWarnings.join('。'),
      en:[this.config.profileWarnings?.length?'Default profile differs from the available settings.':'',
        frozen.warnings.length?'Frozen profile settings could not be read. Check frozen-profiles.json.':''].filter(Boolean).join(' ')});
    if(full)Object.assign(capability,{configurationReload:this.configurationReload.status,frozen_profiles:frozen.profiles,
      ...(profileWarnings.length?{profile_warnings:profileWarnings}:{})});
    const describePeer=(p:Peer,formation?:ReturnType<Broker['formationStatus']>)=>{
      const facts=observation.facts(p);if('diagnosticUnavailable'in facts)return{...p,...facts};
      const binding=this.store.bindings.current(p.id),endpoint=this.store.endpoint(p.id),child=p.host==='claude'?observation.read.child(p.id):undefined;
      const inForeground=this.isForegroundOpen(p,child?.phase==='user',observation.read.member(p).facts.user_window==='here');
      return{...p,permission_facts:permissionFacts(p,endpoint),...facts,...(formation??this.formationStatus(p)),...(inForeground?{in_foreground:true}:{}),...(p.host==='codex'?{nativeHistory:this.store.setting('codexHistoryCompatibility:'+p.id),directDelivery:this.codexDirect.status(p.id)}:{}),...(binding?{context:{sessionId:binding.sessionId,epoch:binding.epoch,transitioning:binding.transitioning,lineage:this.store.bindings.lineage(p.id)}}:{}),...(child?{backgroundMode:'child',worker:{phase:child.phase,pid:child.worker?.pid,nativePid:child.native?.pid,configHome:child.configHome,...(child.human?{human:child.human}:{}),...(child.error?{error:child.error}:{})}}:{})};
    };
    const withHealth=(peer:Peer,formation?:ReturnType<Broker['formationStatus']>)=>{
      let result:ReturnType<typeof describePeer>|undefined;
      let additional:{transport_migration?:unknown;childCompletions?:ReturnType<SubagentCompletions['status']>&{hold?:{reason?:string;observing?:boolean}|null}}={};
      this.store.faults.sync('status:'+peer.id,()=>{
        const transport=this.memberLifecycle.transportStatus(peer);
        result=describePeer(peer,formation);
        const children=peer.host==='codex'?this.childCompletionStatus(peer,result.health):undefined;
        additional={...(transport?{transport_migration:transport}:{}),...(children?{childCompletions:children}:{})};
      });return{...(result??{...peer,state:'unknown' as const,diagnosticUnavailable:true}),...additional,host_enabled:hostEnabled(this.config,peer.host)};
    };
    if(!actor){
      const rawPeers=this.store.peers(),rawById=new Map(rawPeers.map(peer=>[peer.id,peer]));
      const peers=rawPeers.map(peer=>{
        const view=withHealth(peer);


        return this.store.departedBackground(peer)?{...view,departed:true,state:view.state==='offline'?'offline' as const:'unknown' as const,partner_profile:undefined,
          permission_change:undefined,permission_hold:undefined,takeover_wait:undefined,transport_migration:undefined}:view;
      }),byId=new Map(peers.map(peer=>[peer.id,peer]));
      const roomIds=new Set<string>();

      const upgrade=this.upgradeStatus(rawPeers.map(peer=>peer.id));
      const memberIssues=capability.integrationIssues.filter(issue=>'peerId'in issue&&
        !(upgrade&&issue.code==='hooks_refresh_pending'&&'state'in issue&&issue.state==='service_upgrading'));
      const formationFacts=(members:readonly {member_id:string}[])=>{
        const plans=members.map(member=>byId.get(member.member_id));
        return{
          formations:plans.flatMap(peer=>peer&&'formation_plan'in peer&&peer.formation_plan&&!peer.agy_enrollment?[peer.formation_plan]:[]),
          agy_enrollments:plans.flatMap(peer=>peer&&'agy_enrollment'in peer&&peer.agy_enrollment?[peer.agy_enrollment]:[]),
        };
      };
      const pairs=this.store.pairs().map(pair=>{
        const members=pairMemberIds(pair).flatMap(id=>{
          roomIds.add(id);
          const peer=byId.get(id);
          return peer?[{...peer,member_id:id,address:id,enabled:peer.enabled!==false&&peer.host_enabled}]:[];
        });
        const sender=rawById.get(pair.codex),receiver=rawById.get(pair.claude);
        const projection=observation.project({room:{...pair,kind:'pair'},members,incidents,...formationFacts(members),
          permission:sender&&receiver?permissionGuidance(sender,receiver,observation.read.endpoint(receiver)??undefined):undefined,
          waitingContext:sender&&this.waitingContext(sender,observation.read.endpoint(sender))?sender.id:undefined,
          integrationIssues:memberIssues});
        return{...pair,...projection,...observation.expired(pair.id).fields,pending:this.store.pairPendingCount(pair.id),...(this.roomCoordinator?{revision:this.store.rooms.room(pair.id)?.revision}:{})};
      });
      const rooms=this.roomCoordinator&&this.store.rooms.activeGroups().map(room=>{
        const members=this.roomCoordinator!.memberViews(room.id,undefined,observation.roster,rawById);
        const agy=this.roomServices?.agy.status(room.id);
        const facts=members.map(member=>{
          roomIds.add(member.member_id);
          const peer=byId.get(member.member_id);
          return{...peer,...member,health:peer&&'health'in peer?peer.health:undefined};
        });
        const peers=members.map(member=>rawById.get(member.member_id)!);
        const permissions=peers.filter(peer=>peer.host==='claude').flatMap(receiver=>{
          const {endpoint}=observation.read.member(receiver);
          return peers.flatMap(sender=>sender.id===receiver.id?[]:permissionGuidance(sender,receiver,endpoint)??[]);
        });
        const {problems,status_bar}=observation.project({room,members:facts,agy,...formationFacts(members),incidents,permissions,
          replacements:[...this.claudeReplacements.status(room.id),...this.deletedSessions.rooms?.status(room.id)??[]],
          blockedWakes:members.flatMap(member=>this.roomServices?.runtime.blockedTerminalWakes(this.store.peer(member.member_id))??[]),
          integrationIssues:memberIssues});
        const roster=members.map((member,index)=>{
          const health=facts[index]?.health;
          return{...member,...(health?{health:{state:health.state,completion:health.completion,modelRequest:health.modelRequest}}:{})};
        });
        return{...room,members:roster,problems,status_bar,...observation.expired(room.id).fields,questions:this.questions.status(room.id),...(agy?{agy}:{})};
      });
      const detached=rawPeers.flatMap(peer=>{
        const joined=roomIds.has(peer.id),wait=this.takeovers.wait(peer.id,joined?'detached':undefined);
        if(joined&&!wait)return[];
        const hold=joined?undefined:this.takeoverPermissions.hold(peer.id);
        const permission=hold?.detached||hold&&!this.store.cooperationFor(peer.id)?detachedPermissionProblem(peer,hold):undefined;
        if(permission&&!permission.quiet&&wait?.reason!=='foreign')return[permission];

        const actionable=wait?.reason==='foreign'||wait?.reason==='settleFailed'&&(wait.failures??0)>=3&&Date.now()-wait.since>=300_000;
        return wait&&(joined||actionable)?[detachedTakeoverProblem(peer,wait,Date.now(),joined)]:permission?[permission]:[];
      });
      const otherMembers=peers.filter(peer=>!('departed' in peer)&&!roomIds.has(peer.id)&&['root','fork'].includes(peer.kind)&&
        !roomDeletionStage(this.store,peer.id)&&!(peer.host==='claude'&&peer.owner==='nxbridge'&&this.claudeReplacements.manages(peer.id))).map(peer=>({
        ...peer,member_id:peer.id,address:peer.id,enabled:peer.enabled!==false&&peer.host_enabled,

        launchFailure:peer.host==='claude'&&peer.launchFailure?.code==='claude_start_pending'?undefined:peer.launchFailure,
        takeover_wait:undefined,permission_hold:undefined,
      }));
      const {problems:otherProblems}=observation.project({members:otherMembers,incidents,systemProblems,...formationFacts(otherMembers),
        upgrade,configuration:this.configurationReload.status.problem,
        integrationIssues:capability.integrationIssues});
      const lostPairs=this.store.faults.map('status_loss',rawPeers,peer=>peer.id,peer=>{
        if(roomIds.has(peer.id))return[];
        const loss=pairLossView(this.store,peer,this.config);
        return loss?[{...loss,member_id:peer.id,member_name:peer.name}]:[];
      }).flat();
      const losses=new Map(lostPairs.map(loss=>[loss.pair_id,loss]));
      const problems=orderedProblems([...pairs.flatMap(pair=>pair.problems),...(rooms??[]).flatMap(room=>room.problems),...otherProblems,...detached,
        ...[...losses.values()].flatMap(loss=>projectStatus({members:[],selfId:loss.member_id,loss}).problems),
        ...this.claudeReplacements.releases.status(),
        ...deletionRetirements,
        ...rawPeers.flatMap(peer=>{
          const problem=this.continuationStatus(peer,this.store.cooperationFor(peer.id)?undefined:this.windowRecovery.status(peer.id));
          return problem?.member_id===peer.id?[problem]:[];
        })]);
      const status_bar=statusBar(problems,peers.map(peer=>({...peer,member_id:peer.id})));
      return{pairs,...(rooms?{rooms}:{}),problems,status_bar,...(pairs.length<=1?{pair:pairs[0]??null}:{}),peers,lostPairs,
        bindings:this.store.bindings.all(),endpoints:this.store.endpoints(),messages:this.store.messages(100),questions:this.store.questions(),degraded:this.store.faults.status(),
        communicationTips:this.store.faults.map('status_tips',rawPeers,peer=>peer.id,p=>{const stats=this.communicationTips.summary(p.id);return stats?[{peerId:p.id,host:p.host,...stats}]:[];}).flat(),
        capabilities:{compatibilityWake:this.config.compatibilityWake,hookObserved:this.store.setting('lastHook')??null,...capability}};
    }
    const peer=observer!,pair=pairScope,cooperation=this.store.cooperationFor(peer.id);
    if(this.roomCoordinator&&cooperation?.kind==='room'){
      const formation=this.formationStatus(peer);
      const status=this.roomStatus(actor,{incidents,integrationIssues:capability.integrationIssues,systemProblems},false,formation,observation),room=status.room,now=Date.now();
      const outbound=!options?.heartbeat&&room&&status.members&&cooperation.membershipId&&roomOutboundStatus(
        this.store.rooms.outboundFacts(room.id,cooperation.membershipId,this.roomServices?.outboundActiveDelivery(
          room.id,status.members.find(member=>member.host==='agy'&&member.member_id!==peer.id))),status.members,
        id=>this.roomOutboundReason(room,this.store.peer(id),now));
      return{self:withHealth(peer,formation),...capability,...status,...(outbound?{outbound}:{})};
    }
    const windowRecovery=!cooperation?this.windowRecovery.status(peer.id):undefined;
    const formation=this.formationStatus(peer),continuation=this.continuationStatus(peer,windowRecovery),self=withHealth(peer,formation);
    const projected=(value:typeof self)=>({...value,member_id:value.id,address:value.id,enabled:value.enabled!==false&&value.host_enabled});
    const shared={selfId:peer.id,incidents,integrationIssues:capability.integrationIssues,continuation,systemProblems,
      configuration:this.configurationReload.status.problem,
      upgrade:this.upgradeStatus(ids),
      ...(formation.agy_enrollment?{agy_enrollments:[formation.agy_enrollment]}:{formation:formation.formation_plan})};
    if(!pair||!pairMemberIds(pair).includes(peer.id)){
      const loss=pairLossView(this.store,peer,this.config);
      const projection=observation.project({...shared,members:[projected(self)],loss});
      return{paired:false,self,...capability,...projection,...(loss?{pair_lost:loss}:windowRecovery?{}:{notice:'需要协作时可直接发信；已有窗口必须由人明确选择，没有候选时才按配置新建后台搭档。'}),
        ...(windowRecovery?{window_recovery:windowRecovery}:{}),communicationTips:this.communicationTips.summary(peer.id)};
    }
    const partner=this.store.peer(partnerOf(pair,peer.id));
    const receiver=this.store.peer(pair.claude),permission=permissionGuidance(this.store.peer(pair.codex),receiver,observation.read.endpoint(receiver)??undefined);
    const other=withHealth(partner),waiting=this.waitingContext(partner,observation.read.endpoint(partner));
    const admission=this.runtimeHealth.deliveryAdmission(peer,pair,permission);
    const projection=observation.project({...shared,room:{...pair,kind:'pair'},members:[projected(self),projected(other)],permission,
      inboundHeld:new Map([[pair.claude,(peer.id===pair.claude?admission.inbound:admission.outbound).held]]),waitingContext:waiting?partner.id:undefined});
    return{paired:true,pair_id:pair.id,paused:pair.paused,self,partner:other,...(permission?{permission_guidance:permission}:{}),delivery_admission:admission,waiting_context:waiting,...capability,communicationTips:this.communicationTips.summary(peer.id),receive_mode:observation.read.endpoint(peer)?.mode??'unavailable',pending:this.store.pendingCount(peer.id),questions:this.questions.status(pair.id,peer),
      ...projection,...(this.roomServices?{native_requests:this.roomServices.nativeUser.status(peer.id)}:{}),
      ...observation.expired(pair.id,peer.id).fields,
      ...(this.engineAdmission?{promotion_hold:this.store.rooms.promotionHold(pair.id)}:{}),
      ...observation.nativeFeedback(peer)};
  }

  private checkHistoryPickup(peer:Peer,result:ReturnType<typeof readMessages>|ReturnType<RoomCoordinator['read']>):void{
    if(!assertedTakeover(this.store,peer.id))return;
    const unread=(state:string)=>state!=='contextObserved'&&state!=='responded';
    const pending='room_id'in result?
      result.messages.some(message=>message.deliveries.some(copy=>copy.peerId===peer.id&&unread(copy.state))):
      result.messages.some(row=>row.direction==='incoming'&&unread(row.state));
    if(pending)throw new BridgeError('takeover_unverified','原会话窗口仍待核验，未领取消息。');
  }
  receive(actor:Actor):unknown {
    const peer=this.partnerActor(actor),pair=this.store.pairFor(peer.id);
    this.traffic.record(peer.id,'receive');
    if(!this.enabled(peer.id))return{...this.offResult(peer),messages:[]};
    const membership=this.store.cooperationFor(peer.id);
    if(assertedTakeover(this.store,peer.id))return{messages:[],status:'held',reason:'takeover_unverified',...(membership?.kind==='room'?{room_id:membership.id}:{})};
    if(membership?.kind==='room'){
      if(!this.roomServices)throw new BridgeError('room_unavailable','当前协调器尚未准备好房间收件入口。');
      return this.roomServices.runtime.received(actor,peer);
    }
    if(!pair||!pairMemberIds(pair).includes(peer.id))throw new BridgeError('unpaired','当前窗口不是已配对成员。');
    if(!this.enabled(pair.claude)||!this.enabled(pair.codex))return{...this.offResult(this.store.peer(!this.enabled(pair.claude)?pair.claude:pair.codex)),messages:[]};
    if(this.takeoverPermissions.holdsDelivery(peer.id))return{messages:[],status:'held',reason:'permission_restore_unverified'};
    if(hostingGate(this.store,peer))return{messages:[],status:'held',hosting:this.hostingStatus(peer)};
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
        if(!this.store.claimPair(m.id,m.attempts,endpoint))continue;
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
  private async checkCodexIdentities(scope?:ReadonlySet<string>):Promise<void>{
    const ids=scope?this.store.pairs().filter(pair=>!pair.paused&&scope.has(pair.id)).map(pair=>pair.codex):this.codexCooperationMembers();

    const completed:{probe:IdentityProbe;resolve:()=>void;reject:(error:unknown)=>void}[]=[];
    const verified=(probe:IdentityProbe)=>new Promise<void>((resolve,reject)=>{
      completed.push({probe,resolve,reject});
      if(completed.length!==1)return;
      queueMicrotask(()=>withRuntimeObservation(this.home,()=>this.store.withObservation(()=>{
        for(const item of completed.splice(0)){
          try{
            if(!this.producersPaused)this.identities.verified(item.probe);
            item.resolve();
          }catch(error){item.reject(error);}
        }
      })));
    });
    await withRuntimeObservation(this.home,()=>{
      this.background('restore_routes',()=>this.restoreOwnedCodexRoutes(ids));
      return Promise.allSettled(ids.map(id=>this.pumpStage('codex_identity:'+id,async()=>{
        if(this.identityConsent.pending(id)){
          await this.identityConsent.recover(id);
          if(this.identityConsent.pending(id))return;
        }
        if(this.startupBlocked(id)||this.startupCatchups.has(id)||this.restoringRoutes.has(id)||this.memberLifecycle.retryPending(id))return;
        const peer=this.store.peer(id),endpoint=effectEndpoint(this.store,peer,this.store.bindings.current(id));
        if(endpoint&&this.restoringCodex(id)&&peer.owner==='nxbridge'&&runtimeFor(this.home,{peerId:id,endpoint:endpoint.address})?.value.kind==='owned')return;
        if(!this.enabled(id)||!endpoint||endpoint.mode!=='app-server'&&!endpoint.daemon||this.memberLifecycle.isRetiring(id)||this.memberLifecycle.isRestarting(id)||['paused','needsHuman'].includes(peer.state))return;
        const startup=this.waitingStartupSubscription(peer,endpoint),member=this.store.cooperationFor(id);

        const held=identityHold(this.store,peer,endpoint,member);
        if(startup&&!held&&!this.identityWork(id))return;
        if(endpoint.daemon&&!held&&!(member?.kind==='room'?roomWakeWork(this.store,this.store.rooms.pendingGroupActivity(id),this.config).length:this.store.firstPendingId(id)))return;
        const probe=this.identities.begin(peer,endpoint,member,!held&&(!!endpoint.daemon||member?.kind==='room'));
        if(!probe)return;
        try{
          if(endpoint.daemon)await this.daemons.verifyIdentity(peer,endpoint);
          else await this.adapters.codex.connect(endpoint.address);
          await verified(probe);
        }catch(error){
          if(this.producersPaused||!isCodexIdentityError(error)||!this.identities.current(probe))return;

          if(startup&&!this.codexMailDue(peer)&&!this.identityWork(id)){
            this.identities.hold(probe,error.code,error.message);
            this.memberLifecycle.delayRetry(id,30000,endpoint);
            return;
          }
          try{await this.migrateCodexIdentity(probe,error,startup?()=>this.requireCodexMail(peer):undefined);}
          catch(failure){
            if(failure!==error&&!(failure instanceof RuntimeRecoveryHold&&failure.code==='owned_subscription_idle'))throw failure;
          }
        }finally{this.identities.finish(probe);}
      })));
    });
  }
  private unknownCopies(target:Peer,member:CooperationMembership|undefined){
    const membershipId=member?.kind==='room'?member.membershipId:undefined;
    return membershipId?this.store.recycleDeliveryFacts(member!.id,target.id).flatMap(value=>{
      const copy=this.store.rooms.delivery({messageId:value.id,membershipId});
      return copy?.state==='unknown'&&!this.store.rooms.isRetiredUnknown(copy,target.sessionId)?[{id:value.id,attempts:copy.attempts,updatedAt:copy.updatedAt}]:[];
    }):this.store.reconcilable(target.id,true).filter(message=>message.state==='unknown');
  }
  private async verifyUnknownCopies(target:Peer,member:CooperationMembership|undefined,thread:CodexThread,proof:Map<string,{attempts:number;updatedAt:number}>,guard:()=>void,confirmTailTurn?:ConfirmCodexTailTurn){
    const current=()=>{
      guard();
      if(this.store.getPeer(target.id)?.sessionId!==target.sessionId||!this.store.membershipMatches(target.id,member))throw new BridgeError('session_changed','核验期间原会话或成员资格已经改变，未执行重启。');
    };
    const unknown=this.unknownCopies(target,member);
    if(unknown.length){
      const verified=await this.verifyCodexRestartHistory(target,thread,current,confirmTailTurn);
      for(const message of unknown)if(verified.has(message.id))proof.set(message.id,{attempts:message.attempts,updatedAt:message.updatedAt});
    }else if(thread.id!==target.sessionId)throw new BridgeError('delivery_unsettled','原生投递核验的会话不符，未停止运行时。');
    current();
  }
  private async verifyCodexRestartHistory(peer:Peer,thread:CodexThread,guard:()=>void,confirmTailTurn?:ConfirmCodexTailTurn,
    verifiedPair?:Map<string,PairAttempt>,refresh?:ReadonlyMap<string,PairAttempt>):Promise<Set<string>>{
    if(thread.id!==peer.sessionId)throw new BridgeError('delivery_unsettled','原生投递核验的会话不符，未停止运行时。');
    const verified=new Set<string>(),repairKey='codexHistoryRepair:'+peer.id;
    const finish=()=>{if(this.store.setting(repairKey))this.store.setSetting(repairKey,null);return verified;};
    if(!refresh&&!this.store.restartUnsettled(peer.id))return finish();
    const membership=this.store.cooperationFor(peer.id);
    if(membership?.kind==='room'&&membership.membershipId){
      if(!this.roomServices)throw new BridgeError('delivery_unsettled','房间投递核验尚未就绪，未停止原运行时。');
      for(const id of await this.roomServices.runtime.verifyCodexHooks(peer,thread.path,guard,confirmTailTurn))verified.add(id);
      guard();
      if(refresh?[...refresh.keys()].every(id=>verified.has(id)):!this.store.restartUnsettled(peer.id,verified))return finish();
    }
    const pairs=membership?.kind==='room'?undefined:refresh??new Map(this.store.reconcilable(peer.id,true).map(copy=>[copy.id,copy]));
    const attempts=pairs?[]:this.codexDirect.status(peer.id)?.attempts??[];
    const cursor=pairs?this.codexDirect.pairRestartCursor(peer.id,pairs):refresh?undefined:
      attempts.flatMap(attempt=>attempt.historyCursor?[attempt.historyCursor]:[]).sort((a,b)=>a.offset-b.offset)[0];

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
    const seen=new Set<string>();
    for(const receipt of receipts){
      const expected=pairs?.get(receipt.messageId);
      if(pairs&&(!expected||!matchesPairCall(receipt,expected.attempts)))continue;
      seen.add(receipt.messageId);
      this.observeCodexContext(peer,receipt,'重启前只读历史',{kind:'history',expected});
    }

    const calls=new Set(refresh?history.calls:[]);
    for(const attempt of attempts)if(calls.has(attempt.callId))seen.add(attempt.id);
    if(pairs)for(const [id,copy] of pairs)if(calls.has(pairCallId(id,copy.attempts)))seen.add(id);

    if(pairs){
      for(const [id,copy] of pairs){
        if(seen.has(id)||copy.epoch!==null&&this.store.pairOrigin(id,peer.id,copy)?.sessionId!==thread.id)continue;
        verified.add(id);verifiedPair?.set(id,copy);
      }
      return verified;
    }
    const messages=this.store.recycleDeliveryFacts(membership!.id,peer.id);

    for(const {copy,origin} of this.store.rooms.legacyCodexDeliveries(peer.id)){
      if(copy.membershipId===membership!.membershipId&&(origin.sessionId!==thread.id||calls.has(pairCallId(copy.messageId,copy.attempts))))seen.add(copy.messageId);
    }
    for(const id of this.roomServices!.runtime.unverifiedCodexClaims(peer,calls))seen.add(id);
    for(const id of seen)verified.delete(id);
    for(const message of messages)if((!cursor||attempts.some(attempt=>attempt.id===message.id&&attempt.historyCursor))&&!seen.has(message.id))verified.add(message.id);
    return verified;
  }
  private async identityFailure(peer:Peer,endpoint:Endpoint,error:BridgeError,member?:CooperationMembership,beforeColdResume?:()=>void):Promise<void>{
    const probe=this.identities.begin(peer,endpoint,member);
    if(!probe){

      this.identities.watch(peer,endpoint,member)?.(error);
      throw error;
    }
    try{await this.migrateCodexIdentity(probe,error,beforeColdResume);}finally{this.identities.finish(probe);}
  }

  private async acceptCodexIdentity(grant:IdentityGrant){
    const {risk}=grant.evidence,peer=this.store.peer(risk.peerId),endpoint=this.store.endpoint(peer.id);
    this.requireRestartEndpoint(endpoint,grant.evidence.source);
    const probe=this.identities.begin(peer,endpoint,risk.member);
    if(!probe)throw new BridgeError('restart_in_progress','后台 Codex 正在重新核对连接，这次没有重启它。稍后再运行同一条命令。');
    try{
      this.identityConsent.check(grant);
      try{await this.adapters.codex.connect(endpoint.address);}
      catch(error){
        if(!isCodexIdentityError(error)||error.code!=='codex_identity_conflict')throw error;
        return await this.migrateCodexIdentity(probe,error,undefined,grant);
      }
      if(!this.identities.current(probe))throw new BridgeError('session_changed','后台 Codex 的会话已经变了，这次没有重启它，原进程和消息都没动。请按 nxbridge status 里的新提示操作。');
      this.identities.verified(probe);
      return{restarted:false,session_id:peer.sessionId,text:'后台 Codex 已重新连上原会话，不用重启。没确认送到的消息不会当作已送到，也不会自动重发。'};
    }finally{this.identities.finish(probe);}
  }
  private async migrateCodexIdentity(probe:IdentityProbe,error:BridgeError,beforeColdResume?:()=>void,grant?:IdentityGrant){
    const {peer,endpoint,membership}=probe;
    if(!this.identities.current(probe)||this.producersPaused||this.identityConsent.pending(peer.id))throw error;
    this.requireEnabled(peer);
    const pair=this.store.pairFor(peer.id);
    const hold=(reason:string|IdentityDeliveryHold,failed=false)=>this.identities.hold(probe,error.code,reason,failed);
    const defer=(reason:string):never=>{
      hold(reason);this.memberLifecycle.delayRetry(peer.id,30000,endpoint);throw error;
    };
    if(error.code!=='codex_identity_conflict'||peer.owner!=='nxbridge'||!localCodexEndpoint(this.home,endpoint.address)||endpoint.daemon)
      return defer(error.message);
    const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
    if(!runtime||runtime.kind!=='owned'||runtime.peerId!==peer.id||!runtime.pid||!runtime.procStart||
      runtime.sessionId&&runtime.sessionId!==peer.sessionId||endpoint.runtimeId&&endpoint.runtimeId!==runtime.id){
      return defer('无法证明此端点是当前成员的专用后台，消息会保留，待重新核验。');
    }
    const verifiedUnknown=new Map<string,{attempts:number;updatedAt:number}>();
    const verifiedDeliveries=new Map<string,PairAttempt>();
    let priorWake:PriorWakeProof|undefined;
    const originalWakes=this.codexWake.refreshReservations(peer.id);
    const pendingWakes=()=>this.codexWake.refreshReservations(peer.id).filter(wake=>!priorWake?.(wake));
    let verifiedWakes:typeof originalWakes=[];
    const verifyDelivery:VerifyCodexRestartDeliveries=async(thread,_children,confirmTailTurn)=>{
      if(thread.id!==peer.sessionId)throw new BridgeError('session_changed','后台 Codex 当前的会话不是原来那个，这次没有重启它，原进程和消息都没动。');
      verifiedDeliveries.clear();verifiedUnknown.clear();
      if(membership.kind==='room'){
        await this.verifyUnknownCopies(peer,membership,thread,verifiedUnknown,()=>guard(false),confirmTailTurn);
      }else await this.verifyCodexRestartHistory(peer,thread,()=>guard(false),confirmTailTurn,verifiedDeliveries);
      if(grant)await reconcileDirect(thread.path);

      const wakes=pendingWakes();
      if(wakes.length){
        guard(false);
        const closed=new Set<string>();
        for(const id of new Set(wakes.map(wake=>wake.turnId))){
          if(!id)continue;
          try{await verifyWakeTurn(thread,id,false);closed.add(id);}
          catch(failure){
            if(!(failure instanceof BridgeError&&failure.code==='delivery_unsettled'))throw failure;
          }
        }
        guard(false);
        const proved=wakes.filter(wake=>wake.turnId&&closed.has(wake.turnId)&&this.wakeTargetsSettled(peer,wake));
        if(grant||proved.length!==wakes.length){

          for(const wake of proved)this.codexWake.complete(peer.id,wake.scope,wake.turnId!,wake);
          if(grant)return guard();
          throw new IdentityDeliveryHold('wake');
        }
      }
      verifiedWakes=wakes;
    };
    const verifiedIds=()=>{
      const ids=new Set<string>();
      for(const [id,proof] of verifiedDeliveries){
        const current=this.store.pairAttempt(id,proof);
        if(current?.state===proof.state&&current.updatedAt===proof.updatedAt)ids.add(id);
      }
      return ids;
    };
    const custody=(checkDelivery=false)=>{
      if(grant)this.identityConsent.check(grant);
      const current=this.store.cooperationFor(peer.id);
      if(!this.identities.current(probe)||!current||current.paused||current.kind!==membership.kind||this.memberLifecycle.isRetiring(peer.id)||this.store.bindings.current(peer.id)?.transitioning||this.store.endpoint(peer.id)?.pendingContext)throw new BridgeError('session_changed','这个成员正在变动（比如暂停、退出或切换窗口），这次没有重启后台 Codex，稍后再试。');
      if(this.store.activeEndpoints().some(ep=>ep.peerId!==peer.id&&ep.address===endpoint.address&&this.store.peer(ep.peerId).kind!=='subagent'))
        throw new BridgeError('session_changed','后台 Codex 的连接同时被别的会话占用，这次没有重启它。');
      if(this.codexWakeWork.has(peer.id)||this.codexWake.inFlight(peer.id)||this.codexDirect.inFlight(peer.id)||
        this.roomServices?.runtime.injectingCodex(peer.id))
        throw new BridgeError('delivery_unsettled','还有消息没确认是否送到，这次没有重启后台 Codex。');
      this.restartGuard(peer,endpoint,pair,checkDelivery,undefined,{membership,identityMigration:true,verifiedUnknown,absent:checkDelivery?verifiedIds():undefined});
    };
    const guard=(checkDelivery=true)=>{
      custody(checkDelivery);
      if(grant)return;
      const direct=this.codexDirect.status(peer.id);
      if(direct?.continuation)throw new IdentityDeliveryHold(uncertainContinuation(direct.continuation)?'continuation':'pending');
      if(direct?.attempts.some(item=>item.notice))throw new IdentityDeliveryHold('notice');
      const wakes=pendingWakes();
      if(!wakes.length)return;
      const scope=this.codexWakeObservationScope(peer,endpoint);
      if(wakes.some(wake=>!wake.turnId||wake.scope!==scope||!this.wakeTargetsSettled(peer,wake)||
        !originalWakes.some(item=>isDeepStrictEqual(item,wake)))||checkDelivery&&!isDeepStrictEqual(wakes,verifiedWakes))
        throw new IdentityDeliveryHold('wake');
    };
    const reconcileDirect=(file?:string)=>this.codexDirect.reconcileIdentity(peer,endpoint,membership,
      ()=>file??endpoint.nativeSession?.transcriptPath??sessionFile(runtime.configHome??endpoint.configHome??'',peer.sessionId!),custody,
      (receipt,attempt)=>{
        if(membership.kind==='room')return !!this.roomServices?.runtime.observed(peer,receipt,{sessionId:peer.sessionId!,durable:true});
        for(const notice of this.deliveryHealth.acknowledge(membership.id,peer.id,receipt.messageId,'submitted',undefined,attempt))this.turnEnds.entered(peer,notice.id);
        return this.deliveryHealth.noticeState(membership.id,peer.id,receipt.messageId)==='submitted';
      },turnId=>this.continuedCodexImages(peer,endpoint,turnId));

    let releaseRestart:(()=>void)|undefined;
    const epoch=this.nativeControls.epoch;
    try{
      if(this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','后台 Codex 正在重启，这次没有重复操作。');
      releaseRestart=this.memberLifecycle.beginRestart(peer.id);
      priorWake=await this.priorWakeProof(peer,endpoint);
      await reconcileDirect();
      return await withCodexRestartTiming({kind:'identity_migration',brokerGeneration:this.runtime?.generation},timing=>this.store.event('codex.restart.timing',timing),async()=>{
        traceCodexRestartTarget(peer,endpoint);timeCodexRestart('guard',()=>guard(false));

        if(grant)this.identityConsent.committing(grant,await processIdentity(process.pid));
        const result=await this.adapters.codex.restart(peer,endpoint,stage=>timeCodexRestart('guard',()=>guard(stage!=='prepare')),{
          identityMigration:true,requesterSession:codexRequester(this.store,peer),verifyDelivery,beforeColdResume,
          ...(grant?{

            refreshHooks:true,
            claimStop:()=>{this.requireNativeTarget(peer,epoch);this.identityConsent.claim(grant);},
            onStopSubmitted:()=>this.identityConsent.submitted(grant),
            beforeLaunch:()=>{
              this.requireNativeTarget(peer,epoch);
              const target=this.store.peer(peer.id),member=this.store.cooperationFor(peer.id);
              if(!grant.submitted||!this.enabled(peer.id)||pair&&!this.enabled(pair.claude)||target.owner!=='nxbridge'||
                target.sessionId!==peer.sessionId||!this.store.membershipMatches(peer.id,membership)||member?.kind!==membership.kind||
                member.paused||this.takeovers.get(peer.id)||this.memberLifecycle.isRetiring(peer.id)||this.takeoverPermissions.blocksControl(peer.id))
                throw new BridgeError('session_changed','后台 Codex 已停止，但这期间成员或会话变了，所以没有按原会话重新启动。消息都还保留，不会重发。');
            },
          }:{}),
        });
        traceCodexRestartReplacement(undefined,result.pid);
        return timeCodexRestart('broker_post_ack',()=>{
          if(grant&&!grant.verified)throw new BridgeError('restart_incomplete','后台 Codex 已重新启动，但还没确认它接上了原会话，原来的消息仍保留。');
          const target=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id);
          if(!target||target.owner!==peer.owner||target.sessionId!==peer.sessionId||member?.kind!==membership.kind||
            member.id!==membership.id||member.membershipId!==membership.membershipId)return;
          const active=this.store.endpoint(peer.id);

          const replacement=active&&result.runtimeId&&result.procStart&&active.address===result.endpoint&&active.pid===result.pid&&
            active.procStart===result.procStart&&active.runtimeId===result.runtimeId;
          if(!replacement&&!this.identities.current(probe))throw error;
          if(active&&sameNativeEndpoint(active,endpoint))this.store.deactivate(peer.id,endpoint.epoch);
          this.identities.repair(peer.id);
          for(const wake of verifiedWakes)this.codexWake.complete(peer.id,wake.scope,wake.turnId!,wake);
          if(verifiedUnknown.size)this.store.recordLegacyCodexRetirement(peer,endpoint,verifiedUnknown);
          if(verifiedDeliveries.size){
            this.store.transaction(()=>{
              const verified=new Map<string,PairAttempt>();
              for(const [id,proof] of verifiedDeliveries){
                const current=this.store.retireQueuedDelivery(proof,'旧运行时已空闲且原生队列已核验为空；身份迁移后投递状态保留为未知，不自动重发。');
                if(current)verified.set(id,current);
              }
              this.store.recordLegacyCodexRetirement(peer,endpoint,verified);
            });
          }
          this.identities.finish(probe);
          this.memberLifecycle.clearBackoff(peer.id);
          this.pairAnomalies.restarted(this.store.peer(peer.id));
          this.store.event('codex.identity.migrated',{peerId:peer.id,sessionId:peer.sessionId,oldPid:result.oldPid,pid:result.pid});
          if(grant)return{restarted:true,session_id:peer.sessionId,old_pid:result.oldPid,pid:result.pid,notes:result.notes??[],
            ...(result.mcpCleanup?{mcp_cleanup:result.mcpCleanup}:{}),text:'后台 Codex 已在原会话上重新启动。没确认送到的消息没有重发，也没有当作已送到。'};
        });
      });
    }catch(failure){
      if(failure instanceof RuntimeRecoveryHold&&failure.code==='owned_subscription_idle')throw failure;
      if(grant){
        if(grant.submitted&&!grant.verified&&this.identityConsent.pending(peer.id))this.pauseIncompleteRestart(peer,membership);
        throw failure;
      }
      const issue=hold(failure instanceof IdentityDeliveryHold?failure:describeError(failure),true);if(!issue)throw error;
      if(failure instanceof IdentityDeliveryHold)this.identityConsent.observed(peer.id);
      this.memberLifecycle.delayRetry(peer.id,Math.min(30000,5000*2**(issue.attempts-1)),endpoint);
      if(failure instanceof BridgeError&&failure.code==='restart_incomplete')this.pauseIncompleteRestart(peer,membership);
      throw error;
    }finally{releaseRestart?.();}
  }

  private pauseIncompleteRestart(peer:Peer,membership:CooperationMembership|undefined,keepPause=false,transport=false):void{
    const current=this.store.getPeer(peer.id);
    if(current?.owner!=='nxbridge'||current.sessionId!==peer.sessionId||current.pauseReason==='interrupted'||
      !this.store.membershipMatches(peer.id,membership)||this.takeovers.get(peer.id))return;
    if(!transport&&!(keepPause&&current.state==='paused'))this.store.updatePeer(peer.id,{state:'paused',pauseReason:'restart_incomplete'});
    else if(current.state!=='paused')this.store.updatePeer(peer.id,{state:'offline',pauseReason:undefined});
  }
  private reloadConfiguration():void{
    this.store.faults.sync('configuration_reload',()=>{
      const hadError=!!this.configurationReload.status.error,result=this.configurationReload.poll(()=>this.applyConfiguration(false));
      if(result==='failed'||result==='applied'||hadError&&!this.configurationReload.status.error)
        this.store.event('configuration.reload.'+(result==='unchanged'?'recovered':result),this.configurationReload.status);
    });
  }
  private schedulePairedRecoveries(targets?:ReadonlySet<string>):Map<string,Promise<boolean>>{
    if(this.producersPaused)return new Map();
    this.reloadConfiguration();
    return this.memberLifecycle.schedulePairedRecoveries(targets);
  }
  pump(targets?:ReadonlySet<string>):Promise<void>{
    if(this.producersPaused)return Promise.resolve();
    if(this.pumping){
      if(!targets)this.pumpRequested=null;
      else if(this.pumpRequested!==null){
        const pending=this.pumpRequested??=new Set<string>();
        for(const id of targets)pending.add(id);
      }
      return this.pumping;
    }
    if(!this.store.faults.ready('pump'))return Promise.resolve();
    if(!this.handoff)this.upgradeFence?.beforePoll();

    const drain=async()=>{
      try{
        do{
          this.pumpRequested=undefined;
          await this.perf.measure('patrol',targets?'targeted':'pump',()=>this.store.withObservation(()=>this.pumpOnce(targets)));
          targets=this.pumpRequested??undefined;
        }while(this.pumpRequested!==undefined&&!this.producersPaused);
        this.store.faults.recovered('pump');
      }catch(error){this.pumpFailed('pump',error);}
      finally{this.pumpRequested=undefined;this.pumping=undefined;}
    };
    return this.pumping=drain();
  }
  private pumpFailed(stage:string,error:unknown):void{
    if(this.handoff==='sealed')return;
    this.store.faults.failed(stage,error);
  }
  private background(stage:string,work:()=>unknown|Promise<unknown>):void{
    if(this.producersPaused)return;
    void this.runtimeHealth.trackHealth(this.pumpStage(stage,work));
  }
  private async pumpStage(stage:string,work:()=>unknown|Promise<unknown>):Promise<boolean>{
    if(this.handoff==='sealed')return false;

    const result=await this.perf.measure('patrol',stage,()=>this.store.faults.run(stage,()=>this.store.withObservation(work)));

    if(this.startupActive||this.acquiring||this.handoffInProgress())await yieldToIo();
    return result;
  }
  private async runHistories(ids:string[],observe:(id:string)=>Promise<void>):Promise<void>{

    const queue=ids.values();
    const worker=async()=>{
      for(const id of queue){
        if(this.producersPaused)return;
        await observe(id);
      }
    };
    const results=await Promise.allSettled(Array.from({length:Math.min(4,ids.length)},worker));
    for(const result of results)if(result.status==='rejected')throw result.reason;
  }
  private async pumpRooms():Promise<void>{
    await this.pumpStage('questions',()=>this.questions.sweep());
    if(this.topicRelease)await this.pumpStage('room_topics',()=>this.topicRelease!.tick());
    if(!this.producersPaused&&this.roomCoordinator)await this.pumpStage('room_member_facts',()=>this.roomCoordinator!.refreshMemberFacts());
    if(this.producersPaused)return;
    const pending=this.store.withObservation(()=>this.store.readSnapshot(()=>
      new Set(this.store.activeGroupMembers().filter(id=>this.store.peer(id).host==='codex'&&this.enabled(id)))));
    let polled=false;
    const histories=this.runHistories([...pending],async id=>{

      const {membership,scan}=this.store.withObservation(()=>{
        const room=this.store.cooperationFor(id),membership=room?.membershipId;
        if(room?.kind!=='room')return{membership};

        const budget=this.turnEnds.roomBudget.status(room.id),peer=this.store.peer(id);
        const scan=(budget.used||budget.limit<this.config.completionWakeLimit)&&observedMemberFacts(this.store,peer).user_window==='here';
        return{membership,scan:scan?peer:undefined};
      });
      if(scan)await this.pumpStage('turn_end:'+id,()=>this.turnEnds.scan(scan,()=>!this.producersPaused&&this.store.cooperationFor(id)?.membershipId===membership));
      await this.pumpStage('subagent_results:'+id,()=>this.observeCodexHistory(this.store.peer(id)));
      pending.delete(id);
      if(polled&&!this.producersPaused&&membership&&this.store.cooperationFor(id)?.membershipId===membership)
        await this.pumpStage('room_delivery:'+id,()=>this.roomServices?.runtime.poll({only:id}));
    });
    try{
      if(!this.producersPaused&&this.roomRuntime?.pump){
        await this.pumpStage('room_claude_approvals',()=>this.sweepRoomClaudeApprovals());
        await this.pumpStage('room_health_notices',()=>this.withNoticeObservation(()=>this.runtimeHealth.refreshRoomNotices()));
        await this.pumpStage('room_delivery',()=>{
          if(this.producersPaused)return;
          polled=true;
          return this.roomRuntime!.pump!(pending);
        });
      }
    }finally{await histories;}
  }

  private withNoticeObservation<T>(work:()=>T):T{
    return withRuntimeObservation(this.home,()=>this.store.withObservation(()=>
      this.runtimeHealth.withModelLogs(()=>this.codexHooks.withConfigObservation(work))));
  }
  private async pumpOnce(targets?:ReadonlySet<string>):Promise<void>{
    if(this.producersPaused)return;
    if(targets)this.traffic.targeted++;else this.traffic.patrols++;
    let scope:Set<string>|undefined,members:Set<string>|undefined;
    let recoveries:Map<string,Promise<boolean>>;
    if(targets){
      this.reloadConfiguration();
      const pairs=this.store.pairs().filter(pair=>!pair.paused&&(targets.has(pair.claude)||targets.has(pair.codex)));
      if(!pairs.length)return;
      scope=new Set(pairs.map(pair=>pair.id));
      members=new Set(pairs.flatMap(pair=>pairMemberIds(pair)));
      recoveries=new Map();
      for(const id of members)if(targets.has(id)&&this.queuedDelivery(id))recoveries.set(id,this.memberLifecycle.schedulePairedRecovery(id,true));
      if(!recoveries.size)return;
    }else{

      const modPatrol=this.pumpStage('mod_operations',()=>this.modOperations.patrol());
      try{
        this.providerPauses.tick();
        this.background('codex_hooks',()=>this.codexHooks.refresh());
        this.turnEnds.retryStartupChecks();
        for(const route of this.startupRoutes.status())if(this.store.faults.ready('handoff_catchup:'+route.memberId))
          void this.catchUpOwnedRoutes([route.memberId]);
        recoveries=this.schedulePairedRecoveries();
      }finally{await modPatrol;}
      if(this.producersPaused)return;
      await this.pumpStage('launch_preferences',()=>this.syncLaunchPreferences());
      await this.pumpStage('recycle_feedback',()=>pruneRecycleFeedback(this.store));
    }
    if(this.producersPaused)return;
    const foregroundReady=await this.pumpStage('codex_foreground',()=>this.codexForeground.sweep());
    const windowsReady=await this.pumpStage('window_recovery',()=>this.windowRecovery.retry((input,id)=>this.acceptRecoveredDraft(input,id)));
    const pendingReady=await this.pumpStage('pending_windows',()=>this.syncPendingWindows(members));
    if(!scope){
      await this.pumpRooms();
      if(this.producersPaused)return;
      await this.pumpStage('codex_subscriptions',()=>this.releaseIdleCodexSubscriptions(undefined,undefined,false));
      await this.pumpStage('retirement_schedule',()=>{if(!this.pairChanges)this.memberLifecycle.scheduleDueRetirements();});
      if(!this.pairChanges)this.background('claude_replacements',()=>this.claudeReplacements.tick());
      this.background('deleted_sessions',()=>this.deletedSessions.sweep());
    }
    if(this.producersPaused)return;
    const pairs=()=>this.store.pairs().filter(pair=>!scope||scope.has(pair.id));
    await this.pumpStage('claude_children',()=>this.syncClaudeChild(pairs()));
    await this.pumpStage('claude_auto_mode',()=>this.memberLifecycle.sweepClaudeAuto(scope));
    const {profiles,takeovers}=this.store.withObservation(()=>this.store.readSnapshot(()=>{
      const ids=pairs().flatMap(pair=>!pair.paused&&!this.startupBlocked(pair.codex)?pairMemberIds(pair):[]);
      if(!scope)for(const id of this.store.activeGroupMembers())if(!this.startupBlocked(id))ids.push(id);
      const profiles=ids.filter(id=>this.store.getPeer(id)?.owner==='nxbridge');
      const takeovers=[...(members??this.takeoverPermissions.patrolIds())].flatMap(id=>{
        const peer=this.store.getPeer(id);
        return peer?.host==='codex'&&(peer.owner==='nxbridge'||permissionWritePending(this.store,id))?[peer]:[];
      });
      return{profiles,takeovers};
    }));
    for(const id of profiles)if(!this.resumingClaudeDelivery.has(id))this.background('partner_profile:'+id,()=>this.syncPartnerProfile(id));
    for(const peer of takeovers){
      this.background('takeover_permission:'+peer.id,async()=>{
        await this.takeoverPermissions.synchronize(peer.id);
      });
    }
    if(this.producersPaused)return;
    const identitiesReady=await this.pumpStage('codex_identities',()=>this.checkCodexIdentities(scope));
    if(this.producersPaused)return;
    await this.pumpStage('claude_inbound',()=>this.claudeInbound.sweep());
    const ready=foregroundReady&&windowsReady&&pendingReady&&identitiesReady;
    const deliveries:Promise<boolean>[]=[];

    const pending=new Map<string,PendingMessageFacts[]>();
    const histories=this.store.withObservation(()=>this.store.readSnapshot(()=>{
      if(ready&&!targets)for(const message of this.store.pendingFacts()){
        const list=pending.get(message.to)??[];
        list.push(message);pending.set(message.to,list);
      }
      return new Map(pairs().map(pair=>[pair.codex,pair.id]));
    }));
    const observe=async(id:string)=>{
      await this.pumpStage('turn_end:'+id,()=>this.turnEnds.scan(this.store.peer(id),()=>!this.producersPaused));
      if(this.producersPaused)return;
      if(this.enabled(id))await this.pumpStage('subagent_results:'+id,()=>this.observeCodexHistory(this.store.peer(id)));
      if(!ready||this.producersPaused)return;
      this.store.withObservation(()=>{
        const pair=this.store.pairFor(id);
        if(!pair||pair.paused||pair.id!==histories.get(id))return;
        for(const member of pairMemberIds(pair)){
          if(targets&&!targets.has(member))continue;
          const messages=targets?this.store.pendingFacts(member):pending.get(member)??[];
          if(!messages.length&&(member!==id||!this.queuedDelivery(id,false)))continue;
          const recovery=recoveries.get(member)??this.memberLifecycle.schedulePairedRecovery(member,true);
          deliveries.push(this.deliverPair(member,messages,recovery));
        }
      });
    };
    try{await this.runHistories([...histories.keys()],observe);}
    finally{await Promise.all(deliveries);}
    if(this.producersPaused)return;
    const refreshPairNotices=(pair:Pair)=>{
      this.refreshSubagentHold(this.store.peer(pair.codex));this.runtimeHealth.refreshNoticeConditions(pair,'periodic_pump');
    };
    const noticePairs=this.store.withObservation(pairs);
    if(this.startupActive||this.acquiring||this.handoffInProgress()){
      for(const pair of noticePairs)await this.pumpStage('notice_conditions:'+pair.id,()=>refreshPairNotices(pair));
    }else this.withNoticeObservation(()=>{
      for(const pair of noticePairs)this.store.faults.sync('notice_conditions:'+pair.id,()=>refreshPairNotices(pair));
    });
    if(scope)return;

    for(const peer of this.store.patrolPeers('busy'))if(['root','fork'].includes(peer.kind)&&this.store.cooperationFor(peer.id)?.kind!=='pair'){
      if(peer.host==='agy'&&this.enabled(peer.id)&&!this.startupBlocked(peer.id))
        await this.pumpStage('agy_foreground_turn:'+peer.id,()=>{
          if(!this.producersPaused&&this.agyForeground?.reconcile(peer.id,this.runtimeHealth.patrolReads))
            this.roomServices?.replyDuties.ended(peer);
        });
      await this.pumpStage('cooperation_unpaired:'+peer.id,()=>this.communicationTips.cooperation.observe(peer.host==='agy'?this.store.peer(peer.id):peer));
    }
    await this.pumpStage('delivery_health',()=>this.runtimeHealth.checkDeliveryHealth());
    if(this.producersPaused)return;
    await this.pumpStage('turn_health',()=>this.runtimeHealth.checkTurnHealth());
    if(this.producersPaused)return;
    this.background('codex_turn_recovery',()=>this.turnRecovery.patrol());
    if(Date.now()-this.lastMaintenance>({...DEFAULT_RETENTION,...this.config.retention}).maintenanceIntervalMs)await this.pumpStage('maintenance',()=>this.maintain());
    if(!this.producersPaused&&Date.now()-this.lastReconcile>30000){
      this.lastReconcile=Date.now();

      const recovering=new Set([...this.startupCatchups.keys(),...this.restoringRoutes]);
      await this.pumpStage('reconcile',()=>this.reconcile(undefined,recovering));
    }
  }
  private deliverPair(id:string,messages:PendingMessageFacts[],recovery:Promise<boolean>):Promise<boolean>{
    return this.pumpStage('delivery:'+id,async()=>{
      if(this.startupBlocked(id)||this.restoringRoutes.has(id))return SKIPPED;

      const recovering=this.memberLifecycle.restoringWork(id);if(recovering)return this.memberLifecycle.deferRecoveryDelivery(id,recovering);
      if(!await recovery||this.producersPaused)return SKIPPED;

      const route=this.deliveryTarget(id,messages[0]?.id??null);if(!route)return SKIPPED;
      const {peer:target,endpoint}=route,member=this.store.cooperationFor(id),probe=carrierProbe(target,endpoint,member);
      const currentRoute=target.host==='codex'?this.memberLifecycle.observeCodexRoute(target,endpoint):undefined;
      const pairId=messages[0]?.pairId,effect=pairId?effectReader(this.store,pairId,id).capture():undefined;
      try{
        if(target.host==='claude'&&target.owner==='nxbridge')await this.memberLifecycle.verifyOwnedClaudeLaunch(id,false);
        if(endpoint.daemon)return this.signalCodexWake(target,endpoint);
        const availability=await this.runtimeHealth.probeRuntime(target);
        const latest=this.runtimeEndpoint(id);
        if(!this.enabled(id)||latest?.epoch!==endpoint.epoch||latest.address!==endpoint.address||this.store.peer(id).sessionId!==target.sessionId)return SKIPPED;
        if(availability.nativeState==='dead'||availability.deliveryIssue){
          this.memberLifecycle.delayRetry(id,5000);
          const current=this.store.cooperationFor(id);
          if(availability.nativeState==='dead'&&probe(this.store.peer(id),latest,current)){
            this.store.deactivate(id,endpoint.epoch);this.store.updatePeer(id,{state:'offline'});
            recordCarrierExit(this.store,target,endpoint,current);
          }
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
          if(assertedTakeover(this.store,id)||this.memberLifecycle.isRetiring(id)||this.memberLifecycle.isRestarting(id))break;
          const currentPair=this.store.pairFor(id),currentTarget=this.store.peer(id),binding=this.store.bindings.current(id);
          if(this.producersPaused||currentPair?.paused||currentPair?.id!==facts.pairId)break;
          if(binding?.transitioning||currentTarget.sessionId!==target.sessionId||['paused','needsHuman'].includes(currentTarget.state))break;
          const message=this.store.pendingMessage(facts);if(!message)continue;
          const body=this.deliveryBody(message);if(body===undefined)continue;
          const sender=this.store.peer(message.from),senderBinding=this.store.bindings.current(sender.id)?.epoch,targetBinding=binding?.epoch;
          if(this.memberLifecycle.isRestarting(id))break;
          const claim=this.store.claimPair(message.id,message.attempts,endpoint);if(!claim)continue;

          this.claudePreflights.set(message.id,claim);
          let releaseWrite:(()=>void)|undefined;
          const sameRoute=()=>this.store.pairFor(id)?.id===message.pairId&&this.enabled(sender.id)&&this.claudeDeliveryAllowed(target,endpoint);
          try{
            const control=this.pairControlDelivery(message);
            const replyFacts=message.replyExpected?this.store.pairReplyFacts(message):undefined;
            const replyExpected=message.replyExpected&&!replyFacts?.resolution;
            const delivery={...message,body,...(claim.nativeUuid?{nativeUuid:claim.nativeUuid}:{}),
              ...(message.replyExpected?{replyExpected}:{}),
              ...(control?{roomHeader:roomHeader(this.store,control.original,control.delivery)}:{}),
              ...(!control&&replyFacts&&replyExpected?{replyHint:roomReplyHint('claude',roomAlias(this.store,message.pairId,sender.id),
                shortRoomMessageId(this.store,message.pairId,message.id))}:{}),
              ...fileHintFields(body,target.cwd),senderSnapshot:()=>this.store.peer(sender.id),beforeSubmit:(deadline?:number)=>{
              if(this.claudePreflights.get(message.id)!==claim||this.producersPaused)return false;
              const currentTarget=this.store.peer(id),currentSender=this.store.peer(sender.id),pair=this.store.pairFor(id);
              const allowed=this.claudeDeliveryAllowed(target,endpoint)&&memberEnabled(this.store,currentSender)&&pair?.id===message.pairId&&!pair.paused&&!['paused','needsHuman'].includes(currentTarget.state)&&currentSender.sessionId===sender.sessionId&&this.store.bindings.current(sender.id)?.epoch===senderBinding&&this.store.bindings.current(id)?.epoch===targetBinding&&this.store.pairAttempt(message.id,claim)?.state==='sending';
              if(allowed&&control)delivery.roomHeader=roomHeader(this.store,control.original,control.delivery,undefined,{shortIds:false,omitReplyHint:this.roomServices?.instructions.adopted(this.store.peer(id))===true});
              if(allowed){
                this.claudePreflights.delete(message.id);
                releaseWrite=inboxWrites(this.store).submit(endpoint,deadline);
              }
              return allowed;
            }};
            const result=await this.adapters.claude.deliver(target,endpoint,delivery,sender);
            if(this.handoff==='sealed')return SKIPPED;

            const changed=this.store.settlePairAttempt(message.id,claim,result.state==='expired'?'accepted':result.state,result.evidence);
            if(!changed||!sameRoute())continue;
            if(result.state==='expired'){this.memberLifecycle.delayRetry(id,1000);break;}
          }catch(error){
            if(this.handoff==='sealed')return SKIPPED;
            const uncertain=!(error instanceof DeliveryError)||error.uncertain;
            if(!this.store.settlePairAttempt(message.id,claim,uncertain?'unknown':'accepted',undefined,describeError(error))||!sameRoute())continue;
            throw error;
          }finally{
            releaseWrite?.();
            if(this.claudePreflights.get(message.id)===claim)this.claudePreflights.delete(message.id);
          }
        }
      }catch(error){
        if(currentRoute&&!currentRoute())return SKIPPED;
        if(target.host==='codex'&&isCodexIdentityError(error)&&member){await this.identityFailure(target,endpoint,error,member);return;}
        if(error instanceof RuntimeRecoveryHold&&this.memberLifecycle.codexRecycle.noteHold(target,error))return SKIPPED;
        if(target.host!=='codex'){
          if(!pairId||effectReader(this.store,pairId,id).status(effect)!=='ready')return SKIPPED;
          this.incidents.failed(target,endpoint,error,messages.map(message=>message.id));
        }
        this.memberLifecycle.delayRetry(id,10000);
        this.store.event('delivery.blocked',{peerId:id,error:describeError(error)});
        if(!target.sessionId)this.store.updatePeer(id,{state:'offline'});
        throw error;
      }
    });
  }
  private async syncClaudeChild(pairs:Pair[]):Promise<void>{
    await Promise.allSettled(pairs.map(pair=>this.pumpStage('claude_child:'+pair.claude,()=>this.syncClaudePair(pair))));
  }
  private async syncClaudePair(pair:Pair):Promise<void>{
    if(!this.enabled(pair.claude))return;
    const peer=this.store.peer(pair.claude),child=this.runtimeHealth.observedClaudeChild(peer.id);if(!child)return;
    if(child.phase==='user'&&child.foreground&&child.handoffId){
      const lease=this.takeovers.get(peer.id);if(lease){await this.memberLifecycle.returnTakeover(peer.id,lease.id);return;}
      const {foreground,handoffId}=child,membership=this.store.cooperationFor(peer.id);
      if(membership?.id!==pair.id||this.memberLifecycle.assertedSession(peer.id,handoffId))return;
      if(await ownedProcessState(foreground)==='dead')this.store.transaction(()=>{
        if(this.takeovers.get(peer.id)||this.memberLifecycle.assertedSession(peer.id,handoffId)||!this.store.membershipMatches(peer.id,membership))return;
        this.memberLifecycle.returnClaudeChild(peer,child,handoffId);
        closeClaudeProcess(this.store,peer,membership?.membershipId,foreground);
        if(!this.store.activeEndpoints(peer.id).length)this.store.updatePeer(peer.id,{owner:'nxbridge',state:'offline'});
        this.store.event('claude.foreground.returned',{peerId:peer.id,sessionId:peer.sessionId,evidence:'前台 PID 与代次核验已退出'});
      });
      return;
    }
    if(peer.owner!=='nxbridge'||['handoff','user','released','stopped'].includes(child.phase))return;
    const workerDead=!!child.worker&&await ownedProcessState(child.worker)==='dead';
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
    | {kind:'history';context?:{sessionId:string|null;epoch?:string};expected?:PairClaim},
  ):void{
    if(!this.enabled(peer.id))return;
    const durable=origin.kind==='history',context=durable?origin.context:undefined;
    if(receipt.roomReceipt){

      if(this.roomServices?.runtime.observed(peer,receipt,{sessionId:context?.sessionId??peer.sessionId!,epoch:durable?context?.epoch:origin.endpoint.epoch,durable})
        &&receipt.turnId!=='persisted-history')this.memberLifecycle.codexRecycle.observeDeliveredTurn(peer,receipt.turnId,'received');
      return;
    }
    const expected=durable?origin.expected:undefined,sessionId=context?.sessionId??peer.sessionId;
    if(!sessionId)return;
    const evidence=`Codex ${source} 确认工具输出进入上下文，thread=${sessionId}，turn=${receipt.turnId}，item=${receipt.itemId}`;
    const attempt=this.store.pairAttempt(receipt.messageId,expected);
    if(!attempt){
      if(this.store.cooperationFor(peer.id)?.kind==='room'){
        const legacy=this.store.rooms.legacyCodexDeliveries(peer.id,receipt.messageId).find(entry=>entry.origin.sessionId===sessionId);
        if(legacy&&matchesPairCall(receipt,legacy.copy.attempts))this.store.rooms.observeLegacyCodexDelivery(peer.id,sessionId,receipt.messageId,evidence,expected);
      }
      return;
    }
    if(attempt.to!==peer.id||!this.enabled(attempt.from)||!matchesPairCall(receipt,attempt.attempts)||attempt.state==='accepted')return;
    const current=this.store.peer(peer.id),binding=this.store.bindings.current(peer.id),epoch=attempt.epoch;
    const lineage=this.store.pairOrigin(receipt.messageId,peer.id,attempt);
    if(!epoch||lineage?.sessionId!==sessionId)return;
    if(!durable&&epoch!==(origin.endpoint.bindingEpoch??origin.endpoint.epoch))return;
    const currentContext=current.sessionId===sessionId&&!binding?.transitioning&&(!context||context.epoch===binding?.epoch)&&
      epoch===(binding?.epoch??this.store.endpoint(peer.id)?.epoch)&&attempt.pairId===this.store.pairFor(peer.id)?.id;
    const message=this.store.message(receipt.messageId);
    this.store.observePairContext(message,attempt,evidence,currentContext);

    if(!currentContext)return;
    if(receipt.turnId!=='persisted-history'){
      this.memberLifecycle.codexRecycle.observeDeliveredTurn(peer,receipt.turnId,'received');
      if(!durable)this.turnEndEvidence.observedMessage(peer,origin.endpoint,receipt.turnId,message.id);
    }
    this.communicationTips.partnerReceived(current,message);
  }
  private codexDeliveryTransport(endpoint:Endpoint){
    return endpoint.daemon?this.daemons:this.adapters.codex;
  }
  private daemonWakeReady(peer:Peer,endpoint:Endpoint){
    return this.daemons.wakeReady(peer,endpoint,this.identities.watch(peer,endpoint));
  }
  async reconcile(peerId?:string,exclude?:ReadonlySet<string>):Promise<boolean>{
    if(this.stopped)return false;
    const roomResults=await Promise.allSettled((peerId?[peerId]:this.store.activeGroupMembers()).filter(id=>!exclude?.has(id)).map(id=>{
      const peer=this.store.getPeer(id);
      return (peer?.host==='codex'||peer?.host==='agy'||peer?.host==='claude')&&this.store.cooperationFor(id)?.kind==='room'
        ?this.roomServices?.runtime.reconcile(peer)??Promise.resolve(false):Promise.resolve(true);
    }));
    if(this.stopped)return false;
    const groups=new Map<string,{snapshot:Map<string,PairAttempt>;since:number}>();
    this.store.withObservation(()=>{
      for(const message of this.store.reconcilable(peerId,true)){
        if(exclude?.has(message.to)||!this.enabled(message.from))continue;
        const group=groups.get(message.to)??{snapshot:new Map<string,PairAttempt>(),since:message.createdAt};
        group.snapshot.set(message.id,message);group.since=Math.min(group.since,message.createdAt);groups.set(message.to,group);
      }
    });
    if(!peerId)for(const id of this.reconcileOffline.keys())if(!groups.has(id))this.reconcileOffline.delete(id);
    const results=await Promise.allSettled([...groups].map(([id,{snapshot,since}])=>{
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
          const watch=this.identities.watch(peer,endpoint);
          const receipts=await this.codexDeliveryTransport(endpoint).reconcile(peer,endpoint,{since}).catch(error=>{
            if(!watch?.(error))throw error;
            return;
          });
          if(!receipts||this.stopped||!this.enabled(id))return false;
          for(const receipt of receipts){
            const expected=snapshot.get(receipt.messageId);
            if(expected)this.observeCodexContext(peer,receipt,'thread/read',{kind:'history',context,expected});
          }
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
  private codexWakeAllowed(peer:Peer,endpoint:Endpoint,pairId:string,recheck?:(at:number)=>void):boolean{
    if(this.subagentCompletions.wakeHookPending(peer)){recheck?.(0);return false;}
    const hold=this.codexDelivery.hold(peer,endpoint,pairId);
    if(!hold)return true;
    if(['startup_route_pending','restart_in_progress','context_transition','hosting_transition','session_busy','subagent_active'].includes(hold.code))recheck?.(0);
    return false;
  }
  private hostingStatus(peer:Peer,incoming?:DeliveryCounts){return hostingStatus(this.store,peer,peer.host==='codex'?this.codexDelivery.hold(peer)??null:null,incoming);}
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
      if(hostingGate(this.store,peer)||this.incidents.current(peer,endpoint)||providerBlocked(health)||health?.state==='failed')return'runtime_unavailable';
      if(this.memberLifecycle.blocksDeliveryActivation(peer.id))return'runtime_unavailable';
      if(peer.id!==boundaryPeerId&&(peer.state!=='ready'||health&&health.state!=='ready'))return peer.id===foreground.id?'foreground_busy':'background_busy';
      if(peer.id===boundaryPeerId&&!['ready','busy'].includes(peer.state))return'runtime_unavailable';
      if(!health&&peer.id!==boundaryPeerId)return'native_state_unverified';
      if(peer.host==='claude'&&(!endpoint.modRevision||claudeAutoHolds(this.store,peer)||!this.memberLifecycle.ownedClaudeLaunchReady(peer)))return'native_state_unverified';
    }
    return;
  }
  private subagentContextAllowed(peer:Peer,synthetic:boolean):boolean{
    const current=this.store.peer(peer.id),room=this.store.cooperationFor(peer.id),endpoint=this.roomHookEndpoint(peer.id);
    const pair=room?.kind==='pair'?this.store.pairFor(peer.id):undefined;
    return !this.producersPaused&&!this.startupBlocked(peer.id)&&!!room&&!room.paused&&this.enabled(peer.id)
      &&(!pair||this.enabled(pair.claude))
      &&current.sessionId===peer.sessionId
      &&!hostingGate(this.store,current)&&!['paused','needsHuman','offline'].includes(current.state)
      &&!this.memberLifecycle.blocksDeliveryActivation(peer.id)
      &&!!endpoint?.active&&!endpoint.pendingContext&&!this.store.bindings.current(peer.id)?.transitioning
      &&!identityHold(this.store,current,endpoint,room)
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
  private async observeCodexWake(peer:Peer,endpoint=this.roomHookEndpoint(peer.id),patrol=false):Promise<void>{
    if(!endpoint||!peer.sessionId)return;
    const scope=this.codexWakeObservationScope(peer,endpoint);
    if(!scope)return;
    const turns=[...new Set([...this.codexWake.pendingTurnIds(peer.id,scope),...this.subagentCompletions.wakeTurns(peer,scope)])];
    const wake=this.codexWake.pending(peer.id);
    const candidate=wake?.scope===scope&&peer.owner==='nxbridge'?wake:undefined;
    if(!turns.length)this.codexWake.history.clear(peer.id);
    if(!turns.length&&!candidate)return;
    const current=()=>this.codexWakeObservationScope(peer,endpoint)===scope;
    const source=this.codexTranscript(peer);
    if(!source&&!this.codexWake.history.state(peer.id))return;
    const evidence=await this.codexWake.history.read(peer.id,scope,source,peer.sessionId,turns,current,patrol?'patrol':'reconcile',
      patrol?this.runtimeHealth.patrolReads:undefined);
    if(evidence.status==='supported'&&evidence.caughtUp&&current()){
      const health=this.health.get(endpoint.address,peer.sessionId);
      for(const turnId of evidence.completedTargets??[])
        if(health?.turnId!==turnId||health.state!=='failed'&&health.completion!=='interrupted')this.completeCodexWake(peer,scope,turnId);
      if(candidate&&evidence.latestStart)
        this.codexWake.supersede(peer.id,candidate,evidence.latestStart,()=>this.wakeTargetsSettled(peer,candidate));
    }
  }
  private wakeTargetsSettled(peer:Peer,wake:NonNullable<ReturnType<CodexWakeSignals['pending']>>,maintenance=false):boolean{
    const member=this.store.cooperationFor(peer.id);
    if(this.store.getPeer(peer.id)?.owner!=='nxbridge'||!member||member.paused&&!maintenance||this.codexWakeWork.has(peer.id)||this.subagentCompletions.blocked(peer)||
      !maintenance&&(this.subagentCompletions.pending(peer)||this.subagentCompletions.hasOpenSubmission(peer)))return false;
    const notice=this.deliveryHealth.currentNoticeState(member.id,peer.id,wake.anchor);
    if(notice&&notice!=='submitted'&&notice!=='denied')return false;


    return !this.store.unsettledWakeMessages(peer.id,member,wake.anchor,wake.after??0,wake.through,maintenance&&peer.kind!=='subagent');
  }
  private async observeCodexHistory(peer:Peer):Promise<void>{
    await this.codexInput.reconcile(peer,()=>this.background('codex_observe:'+peer.id,()=>this.observeActiveCodex(this.store.peer(peer.id))));
    if(this.producersPaused)return;
    const pending=this.subagentCompletions.status(peer);
    if(pending)this.syncSubagentWake(peer);
    const file=pending?this.codexTranscript(peer,true):undefined;
    await this.subagentCompletions.observe(peer,file,undefined,this.runtimeHealth.patrolReads);

    await this.observeCodexWake(peer,undefined,true);
  }
  private syncSubagentWake(peer:Peer){
    const wake=this.codexWake.status(peer.id);
    if(!wake)return;
    const view=this.subagentCompletions.refreshPairWake(peer,wake);
    if(wake.children||view?.exhaustedBatchId===wake.anchor&&wake.scope===view.scope)
      this.codexWake.settleRejectedBatch(peer.id,wake);
  }
  private refreshSubagentHold(peer:Peer):void{
    const pair=this.store.pairFor(peer.id);
    if(!pair)return;
    const view=this.subagentCompletions.refreshPairWake(peer,this.codexWake.status(peer.id));
    const health=view&&peer.state==='busy'?this.runtimeHealth.peerHealth(peer):undefined;
    if(this.recordSubagentHold(peer,this.currentSubagentHold(peer,view,health)))
      this.runtimeHealth.refreshNoticeConditions(pair,'subagent_completion_hold');
  }
  private recordSubagentHold(peer:Peer,hold:IntegrationEvidence['subagentHold']):boolean{
    const previous=this.pairAnomalies.evidence(peer).subagentHold;
    if(JSON.stringify(previous)===JSON.stringify(hold))return false;
    this.pairAnomalies.integration(peer,{subagentHold:hold??null});
    return true;
  }
  private childCompletionStatus(peer:Peer,health:TurnHealth|undefined){
    const view=this.subagentCompletions.holdStatus(peer);
    if(view)return{...view.children,hold:this.currentSubagentHold(peer,view,health)??null};
  }

  private currentSubagentHold(peer:Peer,snapshot:ReturnType<SubagentCompletions['holdStatus']>,health:TurnHealth|undefined):IntegrationEvidence['subagentHold']{
    if(!snapshot)return;
    const view=snapshot.children,member=this.store.cooperationFor(peer.id);
    if(!view.batchId||!member)return;
    const pair=member.kind==='pair'?this.store.pairFor(peer.id):undefined;
    const scanning=this.subagentCompletions.scanning(peer),needsWake=view.needsWake||scanning&&snapshot.unnotified;
    if(!needsWake&&!view.awaitingContext)return;
    const endpoint=this.store.endpoint(peer.id),observation=this.subagentCompletions.observation(peer);
    const unavailable=!endpoint||['offline','unknown','starting'].includes(peer.state),waiting=!!endpoint&&this.waitingOwnedCodexSubscription(peer,endpoint);
    const recentNative=observation.state!=='ended'&&peer.state==='busy'&&health&&!['ready','failed','needsHuman'].includes(health.state)
      &&health.progressEvidence!==false&&Date.now()-health.lastProgressAt<SUBAGENT_PROGRESS_STALE_MS;
    let reason:string|undefined,observing=false;
    const retry=needsWake?this.codexWake.status(peer.id):undefined;
    const wake=snapshot.wakeBatchId===view.batchId?view.wake:undefined;
    if(member.paused)reason=pair?'配对已暂停':'房间已暂停';
    else if(!this.enabled(peer.id)||pair&&!this.enabled(pair.claude))reason='nxbridge 已禁用';
    else if(peer.state==='paused')reason=peer.pauseReason==='interrupted'?'用户已中断主线程':'主线程已暂停';
    else if(peer.state==='needsHuman')reason='原生会话正在等待人工处理';
    else if(hostingGate(this.store,peer))reason='宿主交接尚未完成';
    else if(this.store.setting('managedSessionConflict:'+peer.id))reason='原生会话身份冲突，投递暂缓';
    else if(observation.state==='running'||recentNative){reason=subagentObservationReason('active');observing=true;}
    else if(observation.state==='checking'&&(unavailable||waiting)&&this.subagentCompletions.inStartupGrace()){reason=subagentObservationReason('checking');observing=true;}
    else if(unavailable)reason='当前原生会话不可达或尚未核验';
    else if(waiting)reason='后台 Codex 还没重新接上，Codex 子任务的完成提醒先保留，接上后自动送达';
    else if(endpoint.daemon&&(!daemonWakeAuthorized(this.store,member,peer)||daemonContextChanged(this.store,peer,endpoint)))reason='用户窗口没有当前上下文的主动唤醒授权';
    else if(endpoint.mode==='embedded'&&!endpoint.daemon&&this.config.compatibilityWake!=='notify')reason='此用户窗口未启用兼容唤醒';
    else if(snapshot.exhausted)reason='唤醒次数已用完，自动尝试已停止';
    else if(wake?.state==='unknown'||wake?.state==='submitting'&&!this.subagentCompletions.blocked(peer,'delivery'))reason='上次唤醒结果不明，未重复提交';
    else if(wake&&wake.state!=='submitting'&&Date.now()-wake.at>=CODEX_WAKE_RETRY_MS)reason=wake.state==='queued'?'提醒已入队，尚未观察到主线程消费':'原生已接受提醒，尚未确认主线程继续';
    else if(retry?.scope===snapshot.scope&&retry.anchor===view.batchId&&retry.error)reason='唤醒通道未通过核验：'+retry.error;
    else if(scanning||observation.state==='checking'&&peer.state==='busy'){reason=subagentObservationReason('checking');observing=true;}
    else if(observation.state==='stale'||peer.state==='busy'&&observation.state!=='ended')reason=subagentObservationReason('stale');

    else if(peer.state==='busy'&&observation.state==='ended'&&Date.now()-(observation.closedAt??Date.now())>=CODEX_WAKE_RETRY_MS)reason=subagentObservationReason('ended');
    if(!reason)return;
    const previous=observing?this.pairAnomalies.evidence(peer,false).subagentHold:undefined;
    return{batchId:view.batchId,reason,...(observing?{observing:true as const,
      at:previous?.batchId===view.batchId&&previous.observing?previous.at:Date.now()}:{})};
  }
  private waitingOwnedCodexSubscription(peer:Peer,endpoint:Endpoint):boolean{
    return peer.host==='codex'&&peer.owner==='nxbridge'&&endpoint.mode==='app-server'&&!endpoint.daemon
      &&!this.adapters.codex.hasSubscription(peer,endpoint);
  }
  private continuedCodexImages(peer:Peer,endpoint:Endpoint,turnId:string,submittedOnly=false):void{

    const record=this.codexDirect.status(peer.id),pending=record?.continuation,receipt=record?.imageReceipt;
    if(submittedOnly&&!receipt&&!pending?.imageScopes?.length)return;
    if((!pending||turnId===pending.baseline||submittedOnly&&!pending.attempts)&&(!receipt||turnId===receipt.baseline))return;
    const consume=()=>{
      this.roomServices?.runtime.nativeContinued(peer,endpoint,turnId,submittedOnly);
      const scopes=this.codexDirect.continued(peer,endpoint,turnId,submittedOnly);
      this.roomServices?.images.exposed(peer,endpoint,turnId,scopes);
      if(scopes.length)this.observeCodexImageFailure(peer,endpoint,turnId);
    };
    if(pending?.imageScopes?.length||receipt)this.store.transaction(consume);
    else consume();
  }
  private observeCodexImageFailure(peer:Peer,endpoint:Endpoint,turnId:string|undefined):void{
    if(!this.roomServices||!turnId||!peer.sessionId)return;
    const health=this.health.get(endpoint.address,peer.sessionId);
    if(health?.turnId===turnId&&health.state==='failed'&&this.roomServices.images.hasExposure(peer,endpoint,turnId))
      this.runtimeHealth.modelRequestHealth(peer,endpoint,health,'notice');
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
  private async submitCodexSignal(peer:Peer,channel:WakeChannel,guard:()=>boolean,submit:(authorize:()=>Promise<boolean>,writeAhead:()=>void)=>Promise<void|string|undefined>,queued=false,onReserved?:(id:string)=>void,admit?:()=>RoomWakeGrant|undefined):Promise<boolean>{
    let id:string|undefined;
    let grant:RoomWakeGrant|undefined;
    let result:void|string|undefined,writing=false;
    try{
      result=await submit(async()=>{
        if(!guard())return false;
        id=this.subagentCompletions.reserve(peer,channel);
        if(id&&admit&&!(grant=admit())){
          this.subagentCompletions.outcome(peer,id,'not_submitted');
          id=undefined;return false;
        }
        if(id)onReserved?.(id);
        return !!id;
      },()=>{writing=true;});
    }catch(error){

      const failure=queued&&!writing&&(error as {code?:string}|null)?.code!=='queue_result_unknown'
        ?preSubmitError(error,'thread/queue/add','enqueue'):error;
      const notSubmitted=(failure as {uncertain?:boolean}|null)?.uncertain===false;
      if(id)this.subagentCompletions.outcome(peer,id,notSubmitted?'not_submitted':'unknown');
      if(notSubmitted)grant?.unsent?.();else grant?.sent?.();
      throw failure;
    }

    const submitted=queued||result!==undefined,turnId=typeof result==='string'?result:undefined;
    if(id)this.subagentCompletions.outcome(peer,id,!submitted?'not_submitted':queued?'queued':'submitted',turnId);
    if(submitted)grant?.sent?.(turnId);else grant?.unsent?.();
    return !!id&&submitted;
  }
  private async signalRoomSubagentWake(peer:Peer,endpoint:Endpoint,guard:()=>boolean):Promise<void>{
    const scope=this.subagentCompletions.context(peer);
    if(!scope)return;
    await this.signalSubagentWake(peer,endpoint,scope,()=>guard()&&this.subagentContextAllowed(peer,true)
      &&this.subagentCompletions.context(peer)===scope&&this.store.peer(peer.id).state==='ready',true);
  }
  private async signalEmbeddedQueue(peer:Peer,endpoint:Endpoint,scope:string,guard:()=>boolean,submit:()=>Promise<boolean>,pair=false):Promise<boolean>{
    const home=endpoint.configHome??(pair?this.config.codexHome:undefined);
    if(this.config.compatibilityWake!=='notify'||!home||!peer.sessionId||!guard())return false;
    let submitted=false;
    const error=await this.wakeSignals.signal(peer.id,scope,home,peer.sessionId,async()=>{
      if(!guard())return false;
      try{submitted=await submit();}
      catch(error){

        if(error instanceof DeliveryError&&error.code==='room_wake_unneeded'&&!error.uncertain)return false;
        throw error;
      }
      if(!submitted)return false;
    },true);
    if(pair)this.pairAnomalies.integration(peer,{wakeQueueError:error});
    return submitted;
  }
  private async signalRoomCodexWake(peer:Peer,endpoint:Endpoint,guard:(anchor:string)=>boolean,anchors:readonly string[],admit:()=>RoomWakeGrant|undefined):Promise<boolean>{
    const scope=this.subagentCompletions.context(peer),room=this.store.cooperationFor(peer.id);
    const idle=()=>this.store.peer(peer.id).state==='ready'&&!this.subagentCompletions.blocked(peer,'delivery');
    if(!scope||!room||!idle())return true;
    const {anchor,hasBudget}=this.codexWake.roomChoice(peer.id,scope,anchors,id=>{
      const delivery=this.store.rooms.deliveryFor(id,peer.id);
      if(delivery&&delivery.membershipId===room.membershipId&&delivery.eligibility!=='cancelled')
        return ['accepted','sending','runtimeQueued','held','unknown'].includes(delivery.state);
      const notice=this.deliveryHealth.currentNoticeState(room.id,peer.id,id);
      return notice==='pending'||notice==='sending'||notice==='unknown';
    });
    if(!anchor)return hasBudget;
    const allowed=()=>guard(anchor)&&idle();
    if(!allowed())return true;
    const embedded=endpoint.mode==='embedded'&&!endpoint.daemon;
    if(embedded&&!this.wakeSignals.ready(peer.id,scope))return true;
    if(endpoint.daemon&&(!this.daemons.wakeMayAdvance(peer,endpoint)||!await this.daemonWakeReady(peer,endpoint)))return true;
    await this.codexWake.signalRoom(peer.id,scope,anchor,async accepted=>{
      if(!allowed())return false;
      const message=roomWakeNotice(endpoint);
      let reservation:string;
      if(embedded)return await this.signalEmbeddedQueue(peer,endpoint,scope,allowed,()=>this.submitCodexSignal(peer,'room_queue',allowed,
        (authorize,writeAhead)=>this.adapters.codex.queueWake(peer,endpoint,async()=>{
          if(!await authorize())throw new DeliveryError('room_wake_unneeded','原生收件范围已改变，未提交唤醒。');
        },writeAhead,message,()=>wakeReservationMarker(reservation)),true,id=>{reservation=id;},admit))?undefined:false;
      try{
        const submitted=await this.submitCodexSignal(peer,endpoint.daemon?'room_daemon':'native_existing',allowed,async authorize=>{
          if(!endpoint.daemon)return this.adapters.codex.wake(peer,endpoint,this.runtimeHealth.abortSignal,authorize,message,accepted);
          const turn=await this.daemons.wake(peer,endpoint,authorize,message);
          if(turn)accepted(turn);
          return turn;
        },false,undefined,admit);
        if(!submitted)return false;
      }catch(error){
        if(error instanceof DeliveryError&&!error.uncertain&&!allowed())return false;
        throw error;
      }
    });
    return true;
  }
  private async signalSubagentWake(peer:Peer,endpoint:Endpoint,scope:string,allowed:()=>boolean,room=false):Promise<void>{
    const batch=this.subagentCompletions.pairBatch(peer);
    if(!batch||this.subagentCompletions.blocked(peer))return;
    const anchor=typeof batch==='string'?batch:batch.anchor;
    const guard=()=>allowed()&&!this.subagentCompletions.blocked(peer);
    await this.codexWake.signal(peer.id,scope,batch,async accepted=>{
      if(!guard()||!this.subagentCompletions.prepareBatch(peer,anchor))return false;
      let reservation:string;
      const marker=()=>ownChildrenWakeMarker(reservation);
      const remember=(id:string)=>{reservation=id;};
      const message=()=>OWN_CHILDREN_WAKE_NOTICE+'\n'+marker();
      const queue=async(embedded:boolean)=>{
        const legacy=embedded&&!room;
        const submit=()=>this.submitCodexSignal(peer,{channel:'queue',batchId:anchor},guard,(authorize,writeAhead)=>this.adapters.codex.queueWake(peer,endpoint,async()=>{
          let conflict:BridgeError|undefined;
          const ready=embedded||await this.codexDeliveryTransport(endpoint).queueWakeReady(peer,endpoint,error=>{conflict=error;});
          if(conflict)throw preSubmitError(conflict,'thread/queue/add','enqueue');
          if(!ready||!await authorize())
            throw new DeliveryError(embedded?'room_wake_unneeded':'wake_unavailable','父会话已不再满足唤醒条件。');
        },writeAhead,legacy?HEALTH_WAKE_NOTICE:OWN_CHILDREN_WAKE_NOTICE,legacy?()=>wakeReservationMarker(reservation):marker),true,remember);
        if(!(await(embedded?this.signalEmbeddedQueue(peer,endpoint,scope,guard,submit,legacy):submit())))return false;
      };
      if(endpoint.mode==='embedded'&&!endpoint.daemon)return queue(true);
      try{
        return await this.submitCodexSignal(peer,{channel:'native',batchId:anchor},guard,async authorize=>{
          const turnId=await(endpoint.daemon?this.daemons.wake(peer,endpoint,authorize,message,'children'):this.adapters.codex.wakeSubagents(peer,endpoint,this.runtimeHealth.abortSignal,authorize,message));
          if(turnId)accepted(turnId);return turnId;
        },false,remember)?undefined:false;
      }catch(error){

        const safe=error instanceof DeliveryError&&!error.uncertain&&['attach_failed','disconnected','timeout','-32601','method_not_found','unsupported'].includes(error.code);
        if(!safe||!guard()||peer.owner==='nxbridge'&&!endpoint.daemon&&!this.adapters.codex.hasSubscription(peer,endpoint))throw error;
        this.store.event('subagent.wake.fallback',{peerId:peer.id,batchId:typeof batch==='string'?batch:batch.anchor,reason:error.code});
        return queue(false);
      }
    },'children').finally(()=>this.syncSubagentWake(peer));
  }
  private async signalEmbeddedWake(peer:Peer,endpoint:Endpoint):Promise<void>{
    try{await this.serialCodexWake(peer,()=>this.signalEmbeddedWakeInner(peer,endpoint));}finally{this.refreshSubagentHold(this.store.peer(peer.id));}
  }
  private wakeNotices(pair:Pair,peer:Peer):RuntimeNotice[]{return this.deliveryHealth.peek(pair.id,peer.id).filter(notice=>notice.wake===true&&(!notice.readyOnly||this.turnEnds.ready(pair)));}
  private async signalEmbeddedWakeInner(peer:Peer,endpoint:Endpoint):Promise<void>{
    this.requireEnabled(peer);
    const pair=this.store.pairFor(peer.id),current=this.store.peer(peer.id);
    if(!pair||endpoint.mode!=='embedded'||endpoint.daemon||!peer.sessionId||!this.codexWakeAllowed(peer,endpoint,pair.id)||this.subagentCompletions.blocked(peer,'delivery'))return;
    const config={...this.config,...(endpoint.configHome?{codexHome:endpoint.configHome}:{})},home=config.codexHome;
    if(!home)return;
    const scope=this.wakeScope(peer,endpoint,pair);
    if(!this.store.hasPendingPairMessage(peer.id)){
      const notices=this.wakeNotices(pair,peer);
      if(!notices.length){
        if(this.wakeSignals.ready(peer.id,scope))
          await this.signalSubagentWake(peer,endpoint,scope,()=>this.codexWakeAllowed(peer,endpoint,pair.id));
        return;
      }
      const completion=notices.find(n=>n.source==='background_completed');
      if(completion&&!this.subagentCompletions.pairBatch(peer)){
        await this.signalCompletionNotice(peer,endpoint,pair,completion.id,true);return;
      }
    }
    const error=await this.wakeSignals.signal(peer.id,scope,home,peer.sessionId,async()=>{
      if(!this.codexWakeAllowed(peer,endpoint,pair.id)||this.subagentCompletions.blocked(peer,'delivery'))return;
      const pending=this.store.hasPendingPairMessage(peer.id);
      if(!pending&&!this.wakeNotices(pair,peer).length)return;
      const message=pending?wakeNotice(endpoint):HEALTH_WAKE_NOTICE;
      const needed=()=>this.store.hasPendingPairMessage(peer.id)||this.wakeNotices(pair,peer).length>0;
      let reservation:string;
      await this.submitCodexSignal(peer,'embedded_queue',()=>this.codexWakeAllowed(peer,endpoint,pair.id)&&needed(),(authorize,writeAhead)=>this.adapters.codex.queueWake(peer,endpoint,async()=>{
        if(!await authorize())throw new DeliveryError('wake_unavailable','父会话已不再满足唤醒条件。');
      },writeAhead,message,()=>wakeReservationMarker(reservation)),true,id=>{reservation=id;});
    });
    this.pairAnomalies.integration(current,{wakeQueueError:error});
  }
  private async signalCodexWake(peer:Peer,endpoint:Endpoint):Promise<void|typeof SKIPPED>{
    return this.serialCodexWake(peer,async()=>{
      if(!this.incidents.canAttempt(peer,endpoint))return SKIPPED;
      const pair=this.store.pairFor(peer.id),effect=pair&&effectReader(this.store,pair.id,peer.id).capture();
      const watch=this.identities.watch(peer,endpoint);
      try{return await this.signalCodexWakeInner(peer,endpoint);}catch(error){
        if(watch?.(error))return SKIPPED;
        if(pair&&effectReader(this.store,pair.id,peer.id).status(effect)==='ready')
          this.incidents.failed(peer,endpoint,error,this.store.pendingFacts(peer.id).map(message=>message.id));
        throw error;
      }finally{this.refreshSubagentHold(this.store.peer(peer.id));}
    });
  }
  private async signalCodexWakeInner(peer:Peer,endpoint:Endpoint):Promise<void|typeof SKIPPED>{
    this.requireEnabled(peer);
    await this.codexForeground.sweep();
    if(hostingGate(this.store,peer))return SKIPPED;
    const pair=this.store.pairFor(peer.id),current=this.store.peer(peer.id);
    if(!pair||!peer.sessionId||!this.codexWakeAllowed(peer,endpoint,pair.id)||this.subagentCompletions.blocked(peer,'delivery'))return SKIPPED;
    if(endpoint.daemon&&!await this.daemonWakeReady(peer,endpoint))return SKIPPED;
    if(this.subagentWakeAnchor(peer,endpoint,pair))return this.signalSubagentWake(peer,endpoint,this.wakeScope(peer,endpoint,pair),()=>this.codexWakeAllowed(peer,endpoint,pair.id));
    if(localCodexEndpoint(this.home,endpoint.address)){
      const actor:Actor={host:'codex',memberId:peer.id,sessionId:peer.sessionId,callId:randomUUID()};
      const notices=this.wakeNotices(pair,peer).map(notice=>({id:notice.id,pairId:pair.id,from:pair.claude,to:peer.id,body:notice.message,callId:notice.id,state:'accepted' as const,createdAt:Date.now(),updatedAt:Date.now(),attempts:0,inReplyTo:null,via:null,evidence:null,error:null,notice:true}));
      const guard=()=>this.store.pairFor(peer.id)?.id===pair.id&&this.codexWakeAllowed(peer,endpoint,pair.id);
      await this.codexDirect.deliver(current,endpoint,[...this.store.pending(peer.id),...notices],async message=>{
        if(message.notice){const notice=(await this.runtimeHealth.prepareNotices(actor,[message.id],true,true,true))[0];return notice?{wire:JSON.stringify({messages:[],notices:[receivedNotice(notice)]}),noticeIds:[notice.id],noticeAttempts:{[notice.id]:notice.attemptId!},noticeOrdinal:notice.attempts}:undefined;}
        const body=this.deliveryBody(message);if(body===undefined)return;
        const text=JSON.stringify({messages:[{...this.receivedMessage(message,body),...fileHintFields(body,peer.cwd)}],status:'received'}),original=this.store.rooms.message(message.id);
        return this.roomServices&&original?{...await this.roomServices.renderCodex(current,endpoint,text,[original]),noticeIds:[]}:text;
      },guard,(receipt,expected,noticeAttempt)=>{
        this.observeCodexContext(peer,receipt,'原生持久历史',{kind:'history',expected,context:{sessionId:peer.sessionId,epoch:endpoint.bindingEpoch}});
        if(!expected)for(const notice of this.deliveryHealth.acknowledge(pair.id,peer.id,receipt.messageId,'submitted',undefined,noticeAttempt))this.turnEnds.entered(peer,notice.id);
      },(id,attempt)=>this.deliveryHealth.recordedCanWake(pair.id,peer.id,id,undefined,attempt??null),(turnId,scopes)=>{
        this.turnEnds.started(peer,turnId);this.roomServices?.images.exposed(peer,endpoint,turnId,scopes);
        this.observeCodexImageFailure(peer,endpoint,turnId);
      },(id,attempt)=>this.store.transaction(()=>this.turnEnds.notSubmitted(peer,this.deliveryHealth.acknowledge(pair.id,peer.id,id,'pending',undefined,attempt))),
      (id,attempt)=>this.deliveryHealth.submissionCurrent(pair.id,peer.id,id,attempt),
      (id,attempt)=>this.deliveryHealth.acknowledge(pair.id,peer.id,id,'unknown',undefined,attempt));
      if(this.subagentWakeAnchor(peer,endpoint,pair)&&!this.subagentCompletions.blocked(peer))
        await this.signalSubagentWake(peer,endpoint,this.wakeScope(peer,endpoint,pair),()=>this.codexWakeAllowed(peer,endpoint,pair.id));
      return;
    }
    const scope=this.wakeScope(peer,endpoint,pair),pickup=this.codexWake.pairPickup(peer.id,scope);
    if(!pickup&&this.store.hasPendingPairMessage(peer.id))return;
    const notices=pickup?undefined:this.wakeNotices(pair,peer);
    const completion=notices?.find(n=>n.source==='background_completed');
    if(completion)return this.signalCompletionNotice(peer,endpoint,pair,completion.id,false);
    const anchor=pickup?.anchor??notices?.[0]?.id;
    if(!anchor){this.codexWake.clearPickup(peer.id);return;}
    const needed=()=>pickup?.after?!!this.store.firstPendingId(peer.id,pickup.after):this.store.hasPendingPairMessage(peer.id)||this.wakeNotices(pair,peer).length>0;
    await this.codexWake.signal(peer.id,scope,anchor,async accepted=>{
      if(!await this.submitCodexSignal(peer,'native_existing',()=>this.codexWakeAllowed(peer,endpoint,pair.id)&&needed(),authorize=>this.adapters.codex.wake(peer,endpoint,this.runtimeHealth.abortSignal,authorize,wakeNotice(endpoint),accepted)))return false;
    },pickup?.after);
    const reservation=this.codexWake.status(peer.id);
    if(this.store.hasPendingPairMessage(peer.id)||this.wakeNotices(pair,peer).length)this.pairAnomalies.integration(current,{pickup:reservation??null});
  }
  private async signalCompletionNotice(peer:Peer,endpoint:Endpoint,pair:Pair,noticeId:string,queued:boolean):Promise<void>{
    const actor:Actor={host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId:randomUUID()};
    let prepared:RuntimeNotice|undefined,closed=false;
    const unsubmitted=(notice:RuntimeNotice)=>this.store.transaction(()=>this.turnEnds.notSubmitted(peer,this.deliveryHealth.acknowledge(pair.id,peer.id,notice.id,'pending',undefined,notice.attemptId)));
    const authorize=async()=>{
      if(!this.codexWakeAllowed(peer,endpoint,pair.id)||!this.turnEnds.ready(pair))return false;
      const fresh=(await this.runtimeHealth.prepareNotices(actor,[noticeId],true,true,true))[0];
      if(fresh&&(closed||this.runtimeHealth.abortSignal.aborted||!this.codexWakeAllowed(peer,endpoint,pair.id)||!this.deliveryHealth.submissionCurrent(pair.id,peer.id,fresh.id,fresh.attemptId)||!this.turnEnds.reservedReady(pair,noticeId))){unsubmitted(fresh);return false;}
      prepared=fresh;return !!prepared;
    };
    const context=()=>`[nxbridge completion_notice=${prepared!.interventionIds?.[0]??prepared!.interventionId??prepared!.id}]\n${runtimeNoticeText(prepared!)}`;
    const started=(turnId:string)=>{const id=prepared?.interventionIds?.[0]??prepared?.interventionId;if(id&&prepared&&this.deliveryHealth.submissionCurrent(pair.id,peer.id,prepared.id,prepared.attemptId)){this.turnEnds.entered(peer,id);this.turnEnds.started(peer,turnId,id);}};
    try{
      if(queued)await this.adapters.codex.queueWake(peer,endpoint,async()=>{if(!await authorize())throw new DeliveryError('wake_unavailable','完成提醒条件已变化，未入队。');},()=>{},HEALTH_WAKE_NOTICE,context);
      else{
        const message=()=>HEALTH_WAKE_NOTICE+'\n'+context();
        const turnId=await(endpoint.daemon?this.daemons.wake(peer,endpoint,authorize,message):
          this.adapters.codex.wake(peer,endpoint,this.runtimeHealth.abortSignal,authorize,message,started));
        if(!turnId){if(prepared)unsubmitted(prepared);return;}
        if(endpoint.daemon)started(turnId);
      }
      if(prepared)this.deliveryHealth.acknowledge(pair.id,peer.id,prepared.id,'submitted',undefined,prepared.attemptId);
    }catch(error){
      if(prepared)this.store.transaction(()=>{
        const known=(error as {uncertain?:boolean}).uncertain===false;
        const notices=this.deliveryHealth.acknowledge(pair.id,peer.id,prepared!.id,known?'pending':'unknown',undefined,prepared!.attemptId);
        if(known)this.turnEnds.notSubmitted(peer,notices);
      });
      throw error;
    }finally{closed=true;}
  }
  private turnRecoveryReceipt(request:TurnRecoveryNotice,observed:RuntimeNotice['state']|undefined,error?:string,uncertain=false){
    const {providerIssue,...facts}=request,failed=facts.action==='continue_failed';
    const state=observed==='submitted'?'submitted':observed==='unknown'||uncertain||!observed?'uncertain':observed==='denied'?'stopped':'pending';
    const prefix=failed?'没有中断或重放失败的那一轮。':'已中断卡住的这一轮。';
    const progress=state==='submitted'?'继续的指令已经发出，还在等后续进展。':
      state==='pending'?'继续的指令还在排队，会自动尝试投递，不用重发。':
      state==='uncertain'?'继续的指令是否送达暂时确认不了。为避免重复，不会自动重发。':
      '继续的指令没有送出，也不会再发。';
    const text=prefix+progress+'文件、后台命令和消息记录都已保留。';
    return {...facts,state,recovered:state==='submitted',text:text+(providerIssue?' 本次明确恢复只缩短原生重试等待，不会修复模型服务。':''),
      ...(state!=='submitted'&&error?{error}:{})};
  }
  private enqueueTurnRecovery(request:TurnRecoveryNotice,peer:Peer,pair?:Pair,health?:TurnHealth){
    const {notice_id:noticeId,turn_id:turnId}=request,failed=request.action==='continue_failed';
    this.deliveryHealth.enqueue(request.pair_id,peer.id,{id:noticeId,source:'turn_health',state:'pending',kind:pair?'explicit_recovery':'room:explicit_recovery',
      scope:pair?this.runtimeHealth.noticeScope(pair,peer):this.roomNoticeScope(peer),...(!pair?{wake:true}:{}),
      ...(failed?{factKey:'explicit_failed:'+peer.sessionId+':'+turnId}:{}),
      message:(failed?`The user explicitly requested recovery after failed native turn ${turnId}${health?.modelRequest?' ('+modelRequestText(health?.modelRequest)+')':''}. This does not repair the model provider. `:'Explicit recovery after a stalled turn. ')+'Continue the existing authorized task in this same session. First inspect partial file changes and existing command sessions; a command may still be running or may have completed. Do not rerun completed mutations/tests or resend prior messages. Report any uncertainty and continue from durable state.'});
    this.store.setSetting('codexRecovery:'+request.request_id,this.turnRecoveryReceipt(request,'pending'));
  }
  private async reconcileInterruptedTurn(fence:CodexRecoveryFence):Promise<void>{

    const key='codexRecovery:'+fence.requestId;
    const saved=this.store.setting<{request_id:string;peer_id:string;turn_id:string;session_id:string;pair_id:string;state:string}>(key);
    if(saved?.state!=='interrupting'||saved.request_id!==fence.requestId||saved.session_id!==fence.sessionId||
      saved.turn_id!==fence.turnId||saved.pair_id!==fence.pairId)return;
    const id=saved.peer_id,route=fence.route;
    const pending=()=>this.store.setting<{state:string}>(key)?.state==='interrupting'&&
      this.store.setting<CodexRecoveryFence>('codexRecoveryFence:'+id)?.requestId===saved.request_id;
    const authorized=()=>{
      const peer=this.store.getPeer(id),membership=this.store.cooperationFor(id),ep=this.store.endpoint(id);
      return peer?.owner==='nxbridge'&&peer.host==='codex'&&peer.sessionId===fence.sessionId&&this.enabled(id)&&
        membership?.id===fence.pairId&&membership.membershipId===fence.membershipId&&!membership.paused&&
        !this.producersPaused&&!this.takeovers.get(id)&&!this.memberLifecycle.isRestarting(id)&&!this.memberLifecycle.isRetiring(id)&&
        !['paused','needsHuman'].includes(peer.state)&&!this.store.bindings.current(id)?.transitioning&&
        ep?.active&&!ep.pendingContext&&route&&codexRuntimeEndpoint(ep,route,'route')&&
        (!fence.interruptScope||fence.interruptScope===codexInputScope(this.store,peer,ep))&&
        !this.store.questions(true).some(q=>q.from===id||q.to===id)&&
        !(membership.kind==='room'?this.store.rooms.hasPending(id,true):this.store.hasPendingPairMessage(id));
    };
    if(!pending())return;
    let state='uncertain';
    try{
      if(!fence.acknowledged||!route?.pid||!route.procStart||!authorized())return;
      const rpc=await this.adapters.codex.connect(route.address);
      const thread=await readCodexThread(rpc,fence.sessionId,{requireSummary:true,timeout:3000}),last=thread.turns?.at(-1);
      const health=this.health.get(route.address,fence.sessionId);
      if(!last)return;
      if(last.id!==fence.turnId||last.status!=='interrupted'||!codexThreadIdle(thread)||
        health&&(health.turnId!==last.id||health.tools.length||health.humanRequests?.length)){state='stopped';return;}
      this.store.transaction(()=>{
        if(!pending()||!authorized())return;
        const request:TurnRecoveryNotice={...saved,notice_id:randomUUID(),action:'interrupt_stalled',providerIssue:!!fence.providerIssue};
        this.enqueueTurnRecovery(request,this.store.peer(id),this.store.pairFor(id));
        this.store.updatePeer(id,{state:'ready'});
      });
      queueMicrotask(()=>void this.pump());
    }finally{
      if(pending())this.store.setSetting(key,{...saved,state});
    }
  }
  private async recoverTurn(turnId?:string,preview=false,requestId:string=randomUUID(),selector:TargetSelector&{expected_pair_id?:string}={}):Promise<unknown>{
    const peer=terminalControlMember(this.store,selector,'codex',()=>true,member=>`nxbridge recover codex --member ${member.id} --dry-run`);
    const target=turnTarget(this.store,peer),{endpoint,membership}=target,pair=this.store.pairFor(peer.id);
    this.requireEnabled(peer);
    if(membership.paused)throw new BridgeError('unowned_runtime','当前房间已暂停，未执行恢复。');
    if(selector.expected_membership_id&&selector.expected_membership_id!==membership.membershipId||
      selector.expected_pair_id&&selector.expected_pair_id!==membership.id)
      throw new BridgeError('session_changed','目标房间成员身份已变化，未执行恢复。');
    if(preview&&peer.kind!=='subagent'&&!selector.peer_id&&!selector.target_member_id&&!selector.session_id){
      const children=await this.turnRecovery.previews(peer,true);
      const matches=turnId?children.filter(row=>'turn_id' in row&&row.turn_id===turnId):[];
      const root=await this.recoverTurn(turnId,true,requestId,{peer_id:peer.id,expected_pair_id:membership.id,
        expected_membership_id:membership.membershipId??undefined}) as {health?:TurnHealth};
      if(matches.length>1||matches.length&&root.health?.turnId===turnId)
        throw new BridgeError('ambiguous_context','同一轮次编号匹配了多个线程，请使用 --member 指定目标。');
      if(matches.length)return matches[0];
      return children.length?{...root,codex_turns:children}:root;
    }
    if(peer.kind==='subagent'||peer.owner==='user'){
      if(preview)return this.turnRecovery.preview(target);
      if(!turnId)throw new BridgeError('turn_required','请指定当前轮次。');
      return this.turnRecovery.explicit(target,turnId,requestId,'CLI');
    }
    const noTakeover=()=>{if(this.takeovers.get(peer.id))throw new BridgeError('foreground_active','接管窗口仍在使用该会话，未中断或发送恢复输入。');};
    if(!preview)noTakeover();
    const before=this.health.get(endpoint.address,peer.sessionId!);
    const health=await this.runtimeHealth.probeTurnHealth(peer,endpoint);
    if(health?.state!=='failed'){
      if(preview&&this.takeovers.get(peer.id))return{peer_id:peer.id,health,recoveryCommand:null,recoveryBlocked:'foreground_active'};
      if(preview)return this.turnRecovery.preview(target);
      if(!turnId||turnId!==health?.turnId)throw new BridgeError('turn_changed','目标轮次已变化或无法核验。');
      if(health.state==='ready'||before?.turnId===turnId&&before.lastProgressAt!==health.lastProgressAt)
        throw new BridgeError('turn_recovered','原轮次已经结束或核验期间有了新进展。');
      return this.turnRecovery.explicit(target,turnId,requestId,'CLI');
    }
    const previous=this.turnRecovery.failedRequest(peer,health.turnId);
    const alreadyRequested=!!previous;
    const guard=()=>{
      const current=this.store.peer(peer.id),active=this.store.endpoint(peer.id);
      this.requireEnabled(current);
      noTakeover();
      if(this.stopped||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||!this.store.membershipMatches(peer.id,membership)||!active?.active||active.epoch!==endpoint.epoch||active.address!==endpoint.address)throw new BridgeError('session_changed','目标会话、房间或原生端点已经变化，未执行恢复。');
      if(this.store.cooperationFor(peer.id)?.paused||current.state==='paused'||active.pendingContext||this.store.bindings.current(peer.id)?.transitioning)throw new BridgeError('turn_waiting','目标已暂停或正在切换上下文，未执行恢复。');
      if(current.state==='needsHuman'||this.store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))throw new BridgeError('turn_waiting','目标正在等待问题或审批，未执行恢复；请先处理等待。');
    };
    if(preview){
      const eligible=health.progressEvidence!==false&&!health.tools.length&&!health.humanRequests?.length&&!this.memberLifecycle.isRestarting(peer.id)&&!alreadyRequested;
      let available=!!eligible;try{guard();}catch{available=false;}
      return{session_id:peer.sessionId,peer_id:peer.id,pair_id:membership.id,membership_id:membership.membershipId,runtime:endpoint.pid&&endpoint.procStart?{pid:endpoint.pid,procStart:endpoint.procStart}:undefined,health,...(this.takeovers.get(peer.id)?{recoveryBlocked:'foreground_active'}:alreadyRequested?{recoveryBlocked:'recovery_already_requested',notice_id:previous!.noticeId}:{}),recoveryCommand:available?`nxbridge recover codex --member ${peer.id} --turn ${health!.turnId}`:null};
    }
    if(!health||health.turnId!==turnId)throw new BridgeError('turn_changed',health?`原会话当前轮次已变为 ${health.turnId}，未中断。`:'暂时无法确认原会话的当前轮次，未中断。');
    if(health.progressEvidence===false)throw new BridgeError('progress_unverified','无法核验原生最新轮次，未执行恢复。');
    if(alreadyRequested)throw new BridgeError('recovery_already_requested','这一轮已有恢复请求，未重复中断或提交。');
    if(health.tools.length||health.humanRequests?.length)throw new BridgeError('turn_waiting','目标正在运行工具、等待问题或审批，未执行恢复。');
    guard();
    if(this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','目标正在恢复，请勿重复提交。');
    const releaseRestart=this.memberLifecycle.beginRestart(peer.id);
    const response={request_id:requestId,pair_id:membership.id,peer_id:peer.id,session_id:peer.sessionId,turn_id:turnId},resultKey='codexRecovery:'+requestId;
    let queued:TurnRecoveryNotice|undefined;
    try{
      this.store.setSetting(resultKey,{...response,state:'preparing'});
      const rpc=await this.adapters.codex.connect(endpoint.address);
      guard();
      const thread=await readCodexThread(rpc,peer.sessionId!,{timeout:3000}),latest=thread.turns?.at(-1);
      const fresh=this.runtimeHealth.modelRequestHealth(peer,endpoint,this.health.get(endpoint.address,peer.sessionId!));
      guard();
      if(latest?.id!==turnId||latest.status!=='failed'||!codexThreadIdle(thread)||fresh?.turnId!==turnId||fresh.state!=='failed'||
        fresh.tools.length||fresh.humanRequests?.length||fresh.progressEvidence===false)throw new BridgeError('turn_recovered','执行前复核发现最新失败轮次或原生空闲状态已改变，未追加继续指令。');
      const noticeId=randomUUID();
      const request:TurnRecoveryNotice={...response,notice_id:noticeId,action:'continue_failed',providerIssue:!!providerBlocked(health)};
      this.store.transaction(()=>{
        this.turnRecovery.claimFailed(peer,turnId,requestId,noticeId);
        this.enqueueTurnRecovery(request,peer,pair,health);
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
    this.requireNativeTarget(peer,this.nativeControls.epoch);
    if(!['root','fork'].includes(peer.kind))throw new BridgeError('invalid_restart_target','只能重启独立的 Codex 主会话或 fork，不能重启子代理。');
    return{pair,membership,peer,caller};
  }
  private async refreshCodexSubagents(root?:Peer,runtime?:Endpoint,address=runtime?.address,exclude?:ReadonlySet<string>):Promise<void>{
    const peers=this.store.peers(),endpoints=this.store.endpoints();

    const observations=new Map<string,(()=>Promise<boolean>)[]>();
    for(const peer of peers)if(peer.host==='codex'&&peer.kind==='subagent'&&this.enabled(peer.id))
      for(const endpoint of endpoints.filter(ep=>ep.peerId===peer.id&&ep.active&&ep.mode==='app-server'&&(!address||ep.address===address))){
        if(exclude?.has(endpoint.address)||this.adapters.codex.claimingHandoff?.(endpoint.address))continue;
        const current=()=>!this.stopped&&this.enabled(peer.id)&&this.store.getPeer(peer.id)?.sessionId===peer.sessionId
          &&this.store.endpoints(peer.id).some(ep=>ep.epoch===endpoint.epoch&&ep.active&&ep.address===endpoint.address&&ep.pid===endpoint.pid&&ep.procStart===endpoint.procStart&&ep.runtimeId===endpoint.runtimeId);
        let queue=observations.get(endpoint.address);
        if(!queue)observations.set(endpoint.address,queue=[]);
        queue.push(()=>this.pumpStage('subagent_observe:'+peer.id,async()=>{
        if(!current()||this.adapters.codex.claimingHandoff?.(endpoint.address))return;

        if((!runtime||!codexRuntimeEndpoint(endpoint,runtime))&&endpoint.pid&&endpoint.procStart&&await ownedProcessState({pid:endpoint.pid,startedAt:endpoint.procStart,generationFormat:endpoint.generationFormat})==='dead'){
          if(current()){this.store.deactivate(peer.id,endpoint.epoch);if(!this.store.endpoint(peer.id))this.store.updatePeer(peer.id,{state:'offline'});}
          return;
        }
        if(root&&(!runtime||!codexRuntimeEndpoint(endpoint,runtime)||!codexRuntimeChild(root,peer,runtime,peers,endpoints)))return;
        if(current())await this.adapters.codex.observe(peer,endpoint);
        }));
      }
    await Promise.all([...observations.values()].map(async tasks=>{
      const queue=tasks.values();
      const worker=async()=>{for(const observe of queue)await observe();};
      await Promise.all(Array.from({length:Math.min(4,tasks.length)},worker));
    }));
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

  private async priorWakeProof(peer:Peer,endpoint:Endpoint,maintenance=false):Promise<PriorWakeProof|undefined>{
    if(peer.owner!=='nxbridge'||endpoint.daemon)return;
    const scope=this.codexWakeObservationScope(peer,endpoint),member=this.store.cooperationFor(peer.id);
    if(!scope||!member)return;
    const prior=this.codexWake.refreshReservations(peer.id).filter(item=>scope!==item.scope);
    if(!prior.length)return;

    const dead=new Map<string,Endpoint>();
    for(const old of this.store.endpoints(peer.id)){
      const key=priorWakeScope(peer,endpoint,member,old),native=old.native??old;
      if(!key||!prior.some(item=>item.scope===key))continue;
      if(await ownedProcessState({pid:native.pid!,startedAt:native.procStart!,generationFormat:native.generationFormat})==='dead')dead.set(key,old);
    }
    if(!dead.size)return;
    return wake=>{
      const old=dead.get(wake.scope);
      if(!old||!prior.some(item=>isDeepStrictEqual(item,wake))||this.codexWakeObservationScope(peer,endpoint)!==scope)return false;
      const native=old.native??old;
      return this.store.endpoints(peer.id).some(e=>!e.active&&codexRuntimeEndpoint(e,old,'route')&&
        (e.native??e).pid===native.pid&&(e.native??e).procStart===native.procStart)&&this.wakeTargetsSettled(peer,wake,maintenance);
    };
  }
  private restartWakeCandidate(peer:Peer,endpoint:Endpoint,verifiedUnknown?:ReadonlyMap<string,{attempts:number;updatedAt:number}>){
    const room=this.store.cooperationFor(peer.id);
    if(!room||room.paused||endpoint.daemon||this.codexWakeWork.has(peer.id)||!endpoint.pid||!endpoint.procStart)return;
    const scope=this.codexWakeObservationScope(peer,endpoint),wake=scope&&this.codexWake.restartCandidate(peer.id,scope);
    if(!wake)return;
    const pending=room.kind==='room'?this.store.rooms.hasPending(peer.id,true):this.store.hasPendingPairMessage(peer.id);

    if(pending||this.store.restartUnsettled(peer.id,undefined,{checkUnknown:verifiedUnknown!==undefined,verifiedUnknown})||
      this.subagentCompletions.pending(peer)||this.subagentCompletions.blocked(peer)||this.subagentCompletions.hasOpenSubmission(peer))return;
    const visible=room.kind==='room'?this.roomNoticeView(peer,false)?.visible:undefined;
    if(this.deliveryHealth.hasPending(room.id,peer.id,visible))return;
    return wake;
  }
  private refreshRisk(peer:Peer,endpoint:Endpoint){
    const children=this.codexRestartChildren(peer,endpoint).sort((a,b)=>a.id.localeCompare(b.id));
    return this.refreshDelivery().risk([peer,...children]);
  }
  private refreshDelivery(priorWake?:PriorWakeProof,accepted=false,maintenance=false){
    return new CodexRefreshDelivery(this.store,{
      direct:this.codexDirect,wake:this.codexWake,notices:this.deliveryHealth,
      delivering:id=>this.codexWakeWork.has(id)||!!this.roomServices?.runtime.delivering(id),
      children:peer=>this.subagentCompletions.requiresSettlement(peer),
      wakeScope:(peer,endpoint)=>this.codexWakeObservationScope(peer,endpoint),
      wakeSettled:(peer,wake)=>this.wakeTargetsSettled(peer,wake,true),
      pendingNotice:peer=>{
        const room=this.store.cooperationFor(peer.id);
        return !!room&&this.deliveryHealth.hasPending(room.id,peer.id,room.kind==='room'?this.roomNoticeView(peer,false)?.visible:undefined);
      },
      history:(peer,thread,guard,tail,copies)=>this.verifyCodexRestartHistory(peer,thread,guard,tail,undefined,copies),
    },priorWake,accepted,maintenance&&!accepted?this.subagentCompletions:undefined);
  }
  private codexHookChildren(root:Peer,endpoint:Endpoint,processWait=false):Peer[]{

    const routes=(processWait?this.store.appServerCandidates(endpoint):this.store.activeEndpoints()).filter(item=>item.peerId!==root.id&&codexRuntimeEndpoint(item,endpoint));
    const children=[...new Set(routes.map(item=>item.peerId))].flatMap(id=>{
      const child=this.store.getPeer(id);
      return child?.kind==='subagent'?[child]:[];
    });
    return processWait?children.filter(child=>codexRuntimeChild(root,child,endpoint,children,routes)):children;
  }
  private codexHookConditions(peer:Peer,processWait=false):unknown[]{
    const pair=this.store.cooperationFor(peer.id),pending=this.store.refreshCopies(peer),
      direct=this.codexDirect.status(peer.id),children=this.subagentCompletions.status(peer);


    const state=processWait&&peer.state==='offline'?'ready':peer.state;
    return[state,peer.pauseReason,pair?.id,pair?.membershipId,pair?.paused,this.takeovers.get(peer.id)?.id,
      this.takeoverPermissions.blocksControl(peer.id),hostingRecord(this.store,peer)?.phase,this.profiles.intent(peer)?.status,
      processWait?pending.map(copy=>copy.id).sort():pending.map(copy=>[copy.id,copy.state,copy.attempts,copy.updatedAt]),
      this.codexWake.refreshReservations(peer.id).map(wakeReservationKey),processWait?undefined:this.codexWake.history.state(peer.id),direct?.attempts.map(item=>item.callId),
      direct?.continuation?.anchor,direct?.continuation?.at,children?.unconfirmed,
      processWait?[children?.batchId,children?.awaitingContext,children?.wake]:this.subagentCompletions.refreshWait(peer),
      pair&&this.deliveryHealth.hasPending(pair.id,peer.id,!processWait&&pair.kind==='room'?this.roomNoticeView(peer,false)?.visible:undefined),
      this.store.questions(true).filter(question=>question.from===peer.id||question.to===peer.id).map(question=>[question.id,question.status])];
  }
  private requireRestartEndpoint(endpoint:Endpoint|undefined,expected?:CodexRuntimeRoute):asserts endpoint is Endpoint{
    if(!endpoint||endpoint.mode!=='app-server')throw new BridgeError('unowned_runtime','目标没有可核验的独立 App Server，未执行重启；请通过原生方式恢复原会话。');
    if(expected&&!codexRuntimeEndpoint(endpoint,expected,'route'))throw new BridgeError('session_changed','预检后的后台代次已经改变，未执行重启。');
  }
  private restartGuard(peer:Peer,endpoint:Endpoint,pair:Pair|undefined,checkDelivery=true,selector?:RestartSelector,options:{refresh?:CodexRefreshDelivery;priorWake?:PriorWakeProof;identityMigration?:boolean;beforeReconcile?:boolean;beforeWakeVerification?:boolean;absent?:ReadonlySet<string>;verifiedUnknown?:ReadonlyMap<string,{attempts:number;updatedAt:number}>;verifiedChildren?:ReadonlyMap<string,{sessionId:string|null;membership:CooperationMembership|undefined;copies:ReadonlyMap<string,{attempts:number;updatedAt:number}>}>;membership?:CooperationMembership;caller?:Peer}={}):void{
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
    if(options.refresh){
      if(!beforeReconcile)options.refresh.guard(peer,checkDelivery);
    }else if(this.subagentCompletions.hasOpenSubmission(peer,membership&&codexWakeScope(peer,endpoint,membership))){
      throw new BridgeError('delivery_unsettled','原生投递或唤醒仍在提交或等待回执，未执行重启。');
    }else if(!identityMigration){
      const direct=this.codexDirect.status(peer.id),wake=this.codexWake.pending(peer.id);
      if(direct?.attempts.length||direct?.continuation?.uncertain||this.codexWakeWork.has(peer.id)||this.codexWake.inFlight(peer.id))
        throw new BridgeError('delivery_unsettled','原生投递或唤醒仍在提交或等待回执，未执行重启。');
      if(wake?.attempts&&!options.priorWake?.(wake)&&!(beforeWakeVerification&&this.restartWakeCandidate(peer,endpoint)))
        throw new BridgeError('delivery_unsettled',wake.scope===this.codexWakeObservationScope(peer,endpoint)
          ?'唤醒的轮次或取件证据不足，未执行重启。':'唤醒与当前绑定不符，未能核验旧进程退出和取件状态，未执行重启。');
    }
    const current=this.store.peer(peer.id);
    if(this.stopped||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId)throw new BridgeError('session_changed','会话归属或身份已经变化，未执行重启。');
    if(membership?!this.store.membershipMatches(peer.id,membership):pair&&this.store.pairFor(peer.id)?.id!==pair.id)
      throw new BridgeError('session_changed','目标房间已经切换或解除，未执行重启。');

    const currentEndpoint=this.store.endpoint(peer.id)??(identityMigration?this.store.endpoints(peer.id).filter(value=>value.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0]:undefined);
    if(!codexRuntimeEndpoint(currentEndpoint,endpoint,'route')||this.store.endpoints(peer.id).some(e=>e.active&&e.mode==='embedded'))throw new BridgeError('session_changed','目标端点已经变化或接入用户窗口，未执行重启。');

    if(identityMigration?['paused','needsHuman'].includes(current.state):!codexOpenRestartEligible(current,{allowPaused:!selector?.preserve_pause}))throw new BridgeError('session_busy','目标未处于空闲状态，未执行重启；不会中断任务、问题或审批。');
    const questions=this.store.questions(true);
    if(questions.some(q=>q.from===peer.id||q.to===peer.id))throw new BridgeError('question_pending','目标有挂起问题，未执行重启；请先回答或升级当前问题。');
    const unsettled=!options.refresh&&!selector?.partner&&(checkDelivery||!identityMigration&&!beforeReconcile)?this.store.restartUnsettled(peer.id,identityMigration?absent:undefined,{verifiedUnknown,checkUnknown:checkDelivery}):undefined;
    if(unsettled)throw new BridgeError('delivery_unsettled',`消息 ${unsettled.id} 仍为 ${unsettled.state}，未执行重启；先核对宿主接收状态，不会自动重发。`);
    for(const child of this.codexRestartChildren(peer,endpoint)){
      if(this.store.endpoints(child.id).some(ep=>ep.active&&codexRuntimeEndpoint(ep,endpoint))&&!['ready','paused','offline'].includes(child.state))
        throw new BridgeError('subagent_active','Codex 还有子代理在运行，未执行重启；等它们结束后再试一次。');
      if(questions.some(question=>question.from===child.id||question.to===child.id))throw new BridgeError('question_pending','子代理有挂起问题，未执行重启；请先处理当前问题。');
      if(options.refresh){
        if(!beforeReconcile)options.refresh.guard(child,checkDelivery);
        continue;
      }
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
    const epoch=this.nativeControls.epoch;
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
    const priorWake=await this.priorWakeProof(peer,endpoint,selector.hooks_refresh);
    const refresh=selector.hooks_refresh?this.refreshDelivery(priorWake,!!selector.accept_unconfirmed,true):undefined;
    const roomGuard={membership,caller,priorWake,refresh};
    const guard=(checkDelivery=true,beforeReconcile=false)=>timeCodexRestart('guard',()=>this.restartGuard(peer,endpoint,pair,checkDelivery,selector,{...roomGuard,verifiedUnknown,verifiedChildren,beforeReconcile,beforeWakeVerification:!checkDelivery}));
    let wake:ReturnType<Broker['restartWakeCandidate']>;
    const verifyCopies=(target:Peer,member:CooperationMembership|undefined,thread:CodexThread,proof:Map<string,{attempts:number;updatedAt:number}>,confirmTailTurn?:ConfirmCodexTailTurn)=>
      this.verifyUnknownCopies(target,member,thread,proof,()=>guard(false),confirmTailTurn);
    const verifyDelivery:VerifyCodexRestartDeliveries=async(thread,childThreads=[],confirmTailTurn,loadedIds)=>{
      await this.reconcileCodexRestartFamily(peer,endpoint);guard(false);
      if(refresh){
        const current=()=>guard(false);
        const before=selector.accept_unconfirmed?undefined:this.refreshRisk(peer,endpoint);
        try{
          const copies=await refresh.verify(peer,endpoint,thread,loadedIds,current,confirmTailTurn);
          for(const [id,copy] of copies)verifiedUnknown.set(id,copy);
          for(const child of this.codexRestartChildren(peer,endpoint)){
            if(!refresh.needsThread(child))continue;
            const snapshot=childThreads.find(value=>value.id===child.sessionId);
            if(!snapshot)throw new BridgeError('session_busy','子代理缺少同一次原生空闲核验，未停止运行时。');
            const childEndpoint=this.store.endpoint(child.id)??endpoint;
            const verified=await refresh.verify(child,childEndpoint,snapshot,loadedIds,current,confirmTailTurn);
            verifiedChildren.set(child.id,{sessionId:child.sessionId,membership:this.store.cooperationFor(child.id),copies:verified});
          }
          return guard();
        }catch(error){
          if(error instanceof BridgeError&&['delivery_unsettled','wake_turn_unverified','history_read_unverified'].includes(error.code))
            this.codexHooks.deliveryFailed(selector.request_id,before,error.code,error.code==='history_read_unverified'||error instanceof RuntimeRecoveryHold);
          throw error;
        }
      }
      await verifyCopies(peer,membership,thread,verifiedUnknown,confirmTailTurn);
      for(const child of this.codexRestartChildren(peer,endpoint)){
        if(!this.unknownCopies(child,this.store.cooperationFor(child.id)).length)continue;
        const snapshot=childThreads.find(value=>value.id===child.sessionId);
        if(!snapshot)throw new BridgeError('delivery_unsettled','子代理缺少同一次原生空闲核验，未停止运行时。');
        const proof={sessionId:child.sessionId,membership:this.store.cooperationFor(child.id),copies:new Map<string,{attempts:number;updatedAt:number}>()};
        await verifyCopies(child,proof.membership,snapshot,proof.copies,confirmTailTurn);
        verifiedChildren.set(child.id,proof);
      }

      if(!wake)return guard(false);
      if(wake.turnId)await verifyWakeTurn(thread,wake.turnId,!!selector.hooks_refresh);

      this.restartGuard(peer,endpoint,pair,true,selector,{...roomGuard,verifiedUnknown,verifiedChildren,beforeWakeVerification:true});
      if(thread.id===peer.sessionId&&this.restartWakeCandidate(peer,endpoint,verifiedUnknown)){
        if(this.codexWake.settleQuiesced(peer.id,wake,wake.turnId))this.pairAnomalies.integration(peer,{pickup:null});
      }
    };

    await timeCodexRestart('refresh_children',()=>this.refreshCodexSubagents(peer,endpoint));
    await timeCodexRestart('wake_history',()=>this.observeCodexRestartWakes(peer,endpoint));guard(false,true);
    if(this.memberLifecycle.isRestarting(peer.id)||this.memberLifecycle.isRestartChecking(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请勿重复提交。');
    const reservation=transport?undefined:this.memberLifecycle.prepareRestart(peer.id);
    const releaseRestart=reservation?.release??this.memberLifecycle.beginRestart(peer.id);
    const recordCleanup=(cleanup:McpCleanupReceipt[]|undefined)=>{
      if(cleanup&&this.store.getPeer(peer.id)?.sessionId===peer.sessionId)this.store.faults.sync('mcp_cleanup_record:'+peer.id,()=>recordMcpCleanup(this.store,peer,cleanup.flatMap(receipt=>receipt.survivors)));
    };
    try{

      if(!selector.hooks_refresh)reservation?.hold();
      await timeCodexRestart('wait_pump',()=>this.pumping);
      await timeCodexRestart('wait_preparation',()=>this.memberLifecycle.waitForRestartPreparation(peer.id,!!reservation));guard(false,true);
      await timeCodexRestart('reconcile',()=>this.reconcileCodexRestartFamily(peer,endpoint));guard(false);if(!refresh)wake=this.restartWakeCandidate(peer,endpoint);
      const custody=()=>{
        const current=this.store.peer(peer.id),currentRoom=this.store.cooperationFor(peer.id);
        if(this.stopped||current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||!this.store.membershipMatches(peer.id,membership)||currentRoom?.paused&&!selector.preserve_pause||!this.enabled(peer.id)||pair&&!this.enabled(pair.claude)||this.takeovers.get(peer.id)||this.memberLifecycle.isRetiring(peer.id))throw new BridgeError('session_changed','原生进程退出后房间、会话或归属已改变，未继续自动启动。');
      };
      const stopGuard=(stage?:'prepare')=>timeCodexRestart('guard',()=>this.restartGuard(peer,endpoint,pair,stage!=='prepare',selector,{...roomGuard,verifiedUnknown,verifiedChildren,beforeWakeVerification:stage==='prepare'}));
      const result=await this.adapters.codex.restart(peer,endpoint,stopGuard,{...transport?.options,
        claimStop:()=>{
          this.requireNativeTarget(peer,epoch);
          if(refresh)this.codexHooks.checkRequest(selector.request_id,selector);
          transport?.options.claimStop?.();
        },
        wakeTurnId:wake?.turnId,refreshHooks:selector.hooks_refresh,deliveryTurns:refresh?.deliveryTurns(peer),
        deliveryChildren:this.codexRestartChildren(peer,endpoint).filter(child=>refresh?refresh.needsThread(child):this.unknownCopies(child,this.store.cooperationFor(child.id)).length>0).flatMap(child=>child.sessionId?[child.sessionId]:[]),
        profileReadGuard:()=>guard(false),
        onStopSubmitted:()=>{
          transport?.options.onStopSubmitted?.();
          if(!selector.hooks_refresh)this.subagentCompletions.cancelRestart(peer,endpoint);
          if(selector.hooks_refresh&&selector.request_id){
            this.subagentCompletions.prepareRestart(peer,endpoint);
            this.codexHooks.stopping(selector.request_id);
          }
          onStopSubmitted();
        },
        requesterSession:codexRequester(this.store,peer),verifyDelivery,...(selector.hooks_refresh&&reservation?{
          beforeCommit:async()=>{
            reservation.hold();
            await timeCodexRestart('wait_commit_pump',()=>this.pumping);
            await timeCodexRestart('wait_commit_preparation',()=>this.memberLifecycle.waitForRestartPreparation(peer.id));guard(false,true);
            this.requireNativeTarget(peer,epoch);
            this.codexHooks.checkRequest(selector.request_id,selector);
            this.codexHooks.committing(selector.request_id!);
          },
          beforeStop:()=>this.codexHooks.guard(peer,endpoint),beforeLaunch:custody,
        }:{}),...(transport?{beforeLaunch:async()=>{custody();await transport.options.beforeLaunch?.();custody();}}:membership?.kind==='room'?{beforeLaunch:custody}:{})});
      recordCleanup(result.mcpCleanup);
      traceCodexRestartReplacement(undefined,result.pid);
      if(transport)custody();
      return timeCodexRestart('broker_post_ack',()=>this.store.transaction(()=>{
        const current=this.store.peer(peer.id);
        if(current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||this.takeovers.get(peer.id)||
          !this.store.membershipMatches(peer.id,membership))throw new BridgeError('session_changed','新后台已返回，原成员资格或会话归属已经改变，请核对会话状态。');
        refresh?.completed();
        this.store.recordLegacyCodexRetirement(peer,endpoint,verifiedUnknown);
        for(const [id,proof] of verifiedChildren){
          const child=this.store.getPeer(id);
          if(child?.sessionId===proof.sessionId&&this.store.membershipMatches(id,proof.membership))this.store.recordLegacyCodexRetirement(child,endpoint,proof.copies,peer);
        }
        if(!selector.preserve_pause&&current.state==='paused'&&current.pauseReason!=='interrupted')this.store.updatePeer(peer.id,{state:'ready'});
        this.store.deactivate(peer.id,endpoint.epoch);
        this.pairAnomalies.restarted(this.store.peer(peer.id));if(pair)this.runtimeHealth.refreshNoticeConditions(pair,'codex_restarted');
        this.memberLifecycle.clearBackoff(peer.id);
        this.codexHooks.completed(peer,selector.request_id);
        this.store.event('codex.restarted',{peerId:peer.id,sessionId:peer.sessionId,oldPid:result.oldPid,pid:result.pid});
        return{restarted:true,session_id:peer.sessionId,old_pid:result.oldPid,pid:result.pid,notes:result.notes??[],...(result.mcpCleanup?{mcp_cleanup:result.mcpCleanup}:{}),text:`Codex 已用新运行时恢复原会话 ${peer.sessionId}（进程 ${result.oldPid} → ${result.pid}）。历史、模型 ${result.resumed.model} 和推理强度 ${result.resumed.reasoningEffort??'默认'} 保持；后续调用加载当前 MCP、插件和技能。`+(result.notes?.length?'\n'+result.notes.join('\n'):'')};
      }));
    }catch(error){
      recordCleanup((error as {mcpCleanup?:McpCleanupReceipt[]}|null)?.mcpCleanup);
      if(selector.hooks_refresh&&this.store.endpoint(peer.id)?.epoch===endpoint.epoch)
        this.subagentCompletions.cancelRestart(peer,endpoint);
      if(error instanceof BridgeError&&error.code==='restart_incomplete')this.pauseIncompleteRestart(peer,membership,selector.preserve_pause,!!transport);
      if(!(error instanceof BridgeError))throw new BridgeError('restart_verification_failed','重启过程中出错，没能确认结果（原会话是否已停止以 nxbridge status 为准）。原因：'+describeError(error));
      throw error;
    }finally{releaseRestart();queueMicrotask(()=>void this.pump());}
  }
  async dispatch(method:string,raw:unknown,context?:{connected?:()=>boolean;connection?:object}):Promise<unknown>{

    if(method==='native-user.answer'&&this.producersPaused)throw nativeRequestReattaching();
    if(this.stopped)throw new BridgeError('stopping','协调器正在关闭，请等待新实例就绪。');
    const startup=this.startupActive&&this.startupServing&&STARTUP_SERVING_METHODS.has(method);
    if(this.startupActive&&!startup)throw new BridgeError('starting','协调器正在恢复，请稍后重试。');

    const receipt=this.handoff==='draining'&&method==='hook.client.ack'&&(raw as {receipt?:string}|null)?.receipt;
    if(this.producersPaused&&!startup&&!(receipt&&this.hookReceipts.has(receipt)))throw new BridgeError(this.stopped?'stopping':'handoff_retry','协调器暂不接受新请求，请重连后重试。');

    if(method==='perf.snapshot')return this.perf.snapshot();
    return this.dispatchAdmitted(method,raw,false,context);
  }
  private dispatchAdmitted(method:string,raw:unknown,deferRoomPickup=false,context?:DispatchContext):Promise<unknown>{
    return this.perf.measure('ipc',ipcOperation(method,raw),()=>this.track(async()=>{
      try{const result=await this.store.withObservation(()=>this.dispatchRequest(method,raw,deferRoomPickup,context));if(this.handoff!=='sealed')this.recordModCall(method,raw);return result;}
      catch(error){
        if(this.handoff==='sealed')throw error;
        if(error instanceof BridgeError&&error.code==='foreground_active')
          error=await this.takeovers.detached.explain(error);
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
        this.recordModCall(method,raw,error);
        if(['register','mcp.register','hook'].includes(method)&&hookRecoveryHeld(error))
          throw Object.assign(error as DeliveryError,{operation:'hook_recovery_hold'});
        if(['hook',CLAUDE_SESSION_END_METHOD,CLAUDE_MOD_END_METHOD].includes(method))this.recordHookFailure(raw,error);
        else if(['hook.client','hook.client.mcp','hook.client.claude'].includes(method)&&!(error instanceof DeliveryError&&error.code==='hook_execution_failed'))
          this.recordHookFailure(raw,error,false);
        throw error;
      }
    },method==='question.wait'));
  }
  private hookFailureEvent(type:string,fact:Record<string,unknown>,nativeEntries?:unknown):void{
    const key=JSON.stringify([type,fact.peerId,fact.sessionId,fact.code,fact.cause,fact.runtimeId,fact.epoch]),now=Date.now();
    if(now-(this.hookFailureTimes.get(key)??-Infinity)<60000)return;
    try{
      if(fact.cause==='unknown'||fact.cause==='execution_failed')fact.localErrorShape=nativeHookErrorShape(nativeEntries);
      this.store.event(type,fact);
      this.hookFailureTimes.delete(key);
      this.hookFailureTimes.set(key,now);
      if(this.hookFailureTimes.size>256)this.hookFailureTimes.delete(this.hookFailureTimes.keys().next().value!);
    }catch{                       }
  }
  private recordHookFailure(raw:unknown,error:unknown,identified=true):void{
    try{this.recordHookDiagnostic(raw,error,identified);}
    catch{                                   }
  }
  private recordHookDiagnostic(raw:unknown,error:unknown,identified:boolean):void{
    if(!raw||typeof raw!=='object')return;
    const input=raw as Record<string,unknown>,event=(identified?input:input.input??input) as Record<string,unknown>;
    if(typeof event.session_id!=='string')return;
    const code=String((error as {code?:unknown})?.code??'hook_failed').slice(0,80);
    if(['hook_identity_unavailable','process_identity_unknown','native_identity_unavailable','stopping','handoff_retry'].includes(code))return;
    const sessionId=event.session_id.slice(0,256),detail=redactDiagnosticText(describeError(error)).slice(0,1200);
    const race=(error as {operation?:string})?.operation==='registration_race';
    const key=!race&&identified&&sessionId===event.session_id&&typeof event.context_key==='string'?event.context_key:undefined;
    const candidates=key?this.store.peersForSession('codex',sessionId).filter(peer=>this.store.activeEndpoints(peer.id).some(endpoint=>{
      const native=endpoint.native??endpoint;
      return !!native.pid&&!!native.procStart&&hookContextMatches(key,sessionId,{pid:native.pid,procStart:native.procStart});
    })):[];
    const fact={sessionId,event:typeof event.hook_event_name==='string'?event.hook_event_name.slice(0,64):undefined,code,detail};

    if(!candidates.length)return this.hookFailureEvent('hook.broker.failed',fact);
    for(const peer of candidates){
      const key='hookCallFailure:'+peer.id,previous=this.store.setting<{at:number;error:string;code?:string}>(key);
      if(!previous||previous.code!==code||previous.error!==detail||Date.now()-previous.at>=60000){
        this.store.setSetting(key,{at:Date.now(),error:detail,code});
        this.hookFailureEvent('hook.broker.failed',{peerId:peer.id,...fact});
        process.stderr.write(`nxbridge hook failed (${peer.id}, ${code}): ${detail}\n`);
      }
      this.pairAnomalies.integration(peer,{hookError:detail});
    }
  }

  private recordModCall(method:string,raw:unknown,error?:unknown):void{
    if(!raw||typeof raw!=='object')return;
    const input=raw as Record<string,unknown>;
    const reported=input.mod_diagnostics===undefined?undefined:modDiagnosticsSchema.safeParse(input.mod_diagnostics);
    const read=input.mod_read_diagnostics===undefined?undefined:modReadDiagnosticsSchema.safeParse(input.mod_read_diagnostics);
    const questions=method==='register'&&input.question_diagnostics!==undefined?questionDiagnosticsSchema.safeParse(input.question_diagnostics):undefined;
    let operation=method==='observe'?'observe':method==='peer.state'?'state':method==='register'&&['observe','state'].includes(String(input.mod_operation))?String(input.mod_operation):undefined;
    if(!(error&&operation)&&!reported?.success&&!read?.success&&!questions?.success)return;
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
    if(read?.success){
      const key=peerId?'modReadDiagnostic:'+peerId:undefined,previous=key?this.store.setting<{diagnostic:z.infer<typeof modReadDiagnosticsSchema>}>(key):undefined,last=previous?.diagnostic.last_error;
      if(!last||last.at!==read.data.last_error.at||last.op!==read.data.last_error.op||last.code!==read.data.last_error.code)this.store.event('mod.read.failure',{...context,diagnostic:read.data});
      if(key)this.store.setSetting(key,{...context,diagnostic:read.data,reportedAt:Date.now()});
    }
    if(questions?.success&&questions.data.length)this.store.event('mod.question_source',{...context,trace:questions.data});
    if(reported?.success){
      const key=peerId?'modReceiptDiagnostic:'+peerId:undefined,old=key?this.store.setting<{diagnostic:z.infer<typeof modDiagnosticsSchema>}>(key):undefined,last=old?.diagnostic.last_error;
      if(!last||last.at!==reported.data.last_error.at||last.op!==reported.data.last_error.op||last.code!==reported.data.last_error.code){
        this.store.event('mod.receipt.failure',{...context,diagnostic:reported.data});
      }
      if(key)this.store.setSetting(key,{...context,diagnostic:reported.data,reportedAt:Date.now()});
    }
    if(error&&operation)this.store.event('mod.rpc.rejected',{...context,method,operation,code:error instanceof BridgeError?error.code:error instanceof Error?error.name:'unknown'});
  }
  private async dispatchRequest(method:string,raw:unknown,deferRoomPickup=false,context?:DispatchContext):Promise<unknown>{
    if(method===CLAUDE_SESSION_END_METHOD)return this.claudeSessionEnd(raw);
    if(method===CLAUDE_MOD_END_METHOD)return this.claudeSessionEnd(raw,CLAUDE_MOD_END_REQUEST_MS);

    if(method==='hook.client.claude'&&(raw as {input?:{hook_event_name?:unknown}}|undefined)?.input?.hook_event_name==='SessionEnd')return this.clientHook(raw,'claude');

    if(method==='mod.reload.attempt')return this.modOperations.reload(raw);
    if(method==='mod.compact')return this.modOperations.compaction(raw);
    const actor=(raw as {actor?:Actor}|undefined)?.actor;
    if(actor&&!['status','member.switch','config.model','config.human','config.human.refused'].includes(method)){
      const peer=this.store.resolve(actor);if(peer&&!this.enabled(peer.id)){
        const input=raw as Record<string,unknown>;
        if(method==='hook'){
          const blocked=disabledHookPrompt(actor.host,input);if(blocked)return blocked;
        }
        if(!QUIET_OFF_METHODS.has(method))requireHostEnabled(this.config,peer.host);
        return{...this.offResult(peer),...(method==='receive'?{messages:[]}:{})};
      }
    }

    if(method!=='status'&&method!=='room.status'&&this.store.hasWaitingQuestions()){
      const reader=method==='recovery.facts'&&actor?this.store.resolve(actor):undefined;
      if(!reader||this.store.cooperationFor(reader.id)?.kind!=='room')this.questions.sweep();
    }
    const preferred=this.store.pairedUserSessions();
    if(preferred!==this.launchPreferences)this.syncLaunchPreferences(preferred);
    if(method.startsWith('room.formation.')){
      if(!this.roomFormation)throw new BridgeError('formation_unavailable','当前协调器未启用统一组队。');
      return this.roomFormation.dispatch(method,raw);
    }
    switch(method){
      case'claude.mcp.authorize':{
        const p=z.object({origin:z.object({sessionId:text,pid:z.number().int().positive(),procStart:text}),input:z.object({
          tool_use_id:z.string().max(256).optional(),tool_name:text,tool_input:z.unknown().optional(),
          agent_id:z.unknown().optional(),agent_transcript_path:z.unknown().optional(),
        })}).parse(raw);
        const peer=this.store.find('claude',p.origin.sessionId),endpoint=peer&&this.store.endpoint(peer.id);
        if(!endpoint||endpoint.pid!==p.origin.pid||endpoint.procStart!==p.origin.procStart)throw new BridgeError('root_tool_unverified','原生主会话的进程代次已改变。');
        return{authorized:this.claudeMcpAuthority.issue(p.origin,p.input)};
      }
      case'claude.mcp.consume':{
        const p=z.object({origin:z.object({sessionId:text,pid:z.number().int().positive(),procStart:text}),tool_use_id:z.string().max(256).optional(),
          tool:z.enum([...CLAUDE_ROOT_TOOLS,'send_message','choose_partner']),input:z.unknown()}).parse(raw);
        this.claudeMcpAuthority.consume(p.origin,p.tool_use_id,p.tool,p.input);
        return{authorized:true};
      }
      case'agy.foreground.formation':{
        if(!this.agyPrompts)throw new BridgeError('formation_unavailable','当前协调器未启用 Gemini 前台。');
        const {actor,plan_id,version}=z.object({actor:actorSchema,plan_id:z.string().uuid(),version:z.number().int().positive()}).strict().parse(raw);
        return this.agyPrompts.plan(this.actor(actor),actor,plan_id,version);
      }
      case'agy.foreground.hook':{
        if(!this.agyForeground||!this.roomServices)return{};
        const verified=await this.agyForeground.hook(raw,context?.connected);
        if(!verified)return{};
        const {peer,actor,input}=verified;
        if(input.model_name)this.profiles.adoptObserved(peer,{model:input.model_name},input.started_at,false,undefined,verified.transcriptRoot);
        this.traffic.record(peer.id,'hook');
        if(verified.explicitInput&&actor.turnId){
          this.turnEnds.human(peer,actor.turnId,input.started_at);
          this.rememberQuestionHumanTurn(peer,actor.turnId,input.started_at);
        }
        const typed=await this.agyPrompts?.hook(verified);
        if(typed?.terminate)return{typed};
        const delivery=await this.roomServices.agyForeground.hookEvent(verified,context?.connected);
        return typed?{...delivery,typed}:delivery;
      }
      case'agy.foreground.mcp':{
        if(!this.agyForeground)throw new BridgeError('agy_mcp_unverified','当前协调器未启用 Gemini 前台。');
        return this.agyForeground.mcp(raw);
      }
      case'agy.mcp.listed':{
        this.roomServices?.agy.mcpListed(z.object({token:text}).parse(raw).token);
        return{};
      }
      case'agy.mcp.identity':{
        const p=z.object({token:text,bridge_pid:z.number().int().positive(),bridge_proc_start:text}).parse(raw);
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
          monotonic_start_ms:hookClientSchema.shape.monotonic_start_ms,
        }).parse(raw);
        if(!this.roomServices)throw new BridgeError('agy_mcp_unverified','当前协调器未启用 AGY 房间宿主。');
        return this.roomServices.agy.hookEvent(p,context?.connected);
      }
      case'room.status':{
        const p=z.object({actor:actorSchema}).parse(raw);
        return this.readStatus(()=>this.roomStatus(p.actor));
      }
      case'room.send':{
        const input=roomSendSchema.parse(raw),sender=this.partnerActor(input.actor);
        this.traffic.record(sender.id,'send');
        const replay=this.store.selections.replayLineageDraft(sender,input,this.config,()=>roomRequestFingerprint(input));
        if(replay)return replay;
        const formationReplay=this.roomFormation?.formation.replayDraft(sender,input);if(formationReplay)return formationReplay;
        return this.sendRoom(input,sender);
      }
      case'image.capture':{
        const p=z.object({actor:actorSchema,credential:z.unknown(),input:imageCaptureSchema}).parse(raw);
        const receipt=bindModReadReceipt(this.home,p.credential,p.actor.sessionId,p.actor.binding),{peer,endpoint}=this.modReadPeer(p.actor,receipt);
        if(p.actor.via||!this.roomServices)throw new BridgeError('image_capture_unavailable','当前入口不支持原生用户图片采集。');
        const result=await this.roomServices.images.captureClaude(peer,p.actor,p.input);
        this.modReadPeer(p.actor,receipt,endpoint.epoch);
        return result;
      }
      case'native-user.unapplied':{

        const p=z.object({actor:actorSchema,request_id:z.string().min(1).max(256),feedback_scope:text,
          kind:z.enum(['permission','form']),reason:z.enum(['expired','changed'])}).parse(raw);
        const peer=this.actor(p.actor),membership=this.store.cooperationFor(peer.id);
        if(p.actor.via||peer.owner!=='user'||p.actor.sessionId!==peer.sessionId||!membership||
          (membership.membershipId??membership.id)!==p.feedback_scope||
          this.store.bindings.current(peer.id)?.epoch!==p.actor.binding?.epoch)return{queued:false};
        this.enqueueRoomNotice(peer.id,'unapplied:'+p.request_id,nativeDecisionEnded(p.kind,p.reason,false).en,'native_withdrawn',false);
        return{queued:true};
      }
      case'native-user.status':case'native-user.claim':case'native-user.answer':case'native-user.release':{
        const p=z.object({actor:actorSchema,request_id:text.optional(),lease:z.string().uuid().optional(),
          source:z.enum(['mod','mcp']).default('mcp'),credential:z.unknown().optional(),feedback_id:z.string().uuid().optional(),feedback_check:z.string().uuid().optional(),
          turnScope:z.string().optional(),
          reason:z.literal('unrenderable').optional(),
          action:z.enum(['accept','decline','cancel']).optional(),content:z.record(z.string(),z.unknown()).optional(),
          annotations:z.record(z.string(),z.unknown()).optional()}).parse(raw);
        const native=this.roomServices?.nativeUser;
        if(method==='native-user.status'&&p.source==='mod'&&(p.feedback_id||p.feedback_check)){

          const read=()=>{
            const owner=this.actor(p.actor);
            if(!this.composerVerified(p.actor,p.credential))throw new BridgeError('composer_unverified','原生反馈只能由当前窗口领取。');
            if(!this.enabled(owner.id))return{};
            const window=recycleFeedbackWindow(this.store,owner);
            if(p.feedback_check)return{feedback_current:window&&recycleFeedback(this.store,owner.id).some(row=>
              row.toast?.id===p.feedback_check&&!row.toast?.line)};
            const feedback=window?consumeRecycleFeedback(this.store,owner.id,p.feedback_id!):undefined;
            return feedback??{user_text:native?.takeFeedback(owner.id,p.feedback_id!)};
          };
          return p.feedback_check?this.store.readSnapshot(read):this.store.transaction(read);
        }
        const peer=this.actor(p.actor);
        if(!native)throw new BridgeError('native_request_unavailable','当前协调器未启用原生用户请求。');

        if(p.source==='mod'&&!this.composerVerified(p.actor,p.credential))throw new BridgeError('composer_unverified','原生用户请求只能由当前窗口的用户表单处理。');
        if(method==='native-user.status'){
          const requests=native.status(peer.id),origin=p.source==='mod'?this.localQuestionOrigin(peer):undefined;
          const claimed=new Set(requests.filter(request=>request.claimed).map(request=>request.request_id));
          const forwarded_forms=origin?this.questions.forwardedForms(origin).filter(form=>!form.form_id||!claimed.has(form.form_id)).map(form=>form.request_id):[];

          const inputAdmission=p.source==='mod'&&p.turnScope!==undefined?this.claudeInputAdmission(peer,p.actor,p.turnScope):undefined;
          return{requests,...(forwarded_forms.length?{forwarded_forms}:{}),...(inputAdmission?{inputAdmission}:{})};
        }
        const id=text.parse(p.request_id);
        const answer=method==='native-user.answer'?{request_id:id,lease:z.string().uuid().parse(p.lease),
          action:z.enum(['accept','decline','cancel']).parse(p.action),content:p.content,
          annotations:p.source==='mod'?p.annotations:undefined}:undefined;
        if(!native.hasRequest(id)){
          if(answer){
            const held=this.roomServices!.agy.saveSuspendedApproval(peer.id,p.actor,answer,p.source);
            if(held)return held;
          }else if(method==='native-user.release'&&p.lease){
            const released=this.roomServices!.agy.releaseSuspendedApproval(peer.id,p.actor,id,p.lease,p.reason)??
              this.questions.releaseInterruptedForm(peer,p.actor,id,p.lease,p.reason);
            if(released)return released;
          }
          await this.roomServices!.agy.reconnectApproval(peer.id,id,p.lease);
          if(this.producersPaused)throw nativeRequestReattaching();
          if(this.actor(p.actor).id!==peer.id||p.source==='mod'&&!this.composerVerified(p.actor,p.credential))
            throw new BridgeError('native_request_expired','原窗口已改变，未提交这次回答。');
        }
        if(method==='native-user.claim')return native.claim(p.actor,id);
        if(!answer)return native.release(p.actor,id,z.string().uuid().parse(p.lease),p.reason);
        try{
          const receipt=native.answer(p.actor,answer);
          if(answer.action!=='cancel')this.questionUserReturned(peer);
          return receipt;
        }
        catch(error){
          if(error instanceof BridgeError&&error.code==='native_request_expired'&&answer.action!=='cancel'){
            const recovered=this.questions.recoverFormAnswer(peer,p.actor,id,answer.lease,answer.action,answer.content??{},answer.annotations,p.source==='mod');
            if(recovered){this.questionUserReturned(peer);return recovered;}
          }
          throw error;
        }
      }
      case'room.read':{
        const p=roomReadSchema.parse(raw);
        const result=this.requireRooms().read(p.actor,p);
        this.checkHistoryPickup(this.actor(p.actor),result);return result;
      }
      case'room.topic.follow':{
        const p=z.object({actor:actorSchema,topic_id:text}).parse(raw);
        return this.requireRooms().follow(p.actor,p.topic_id);
      }
      case'room.create':case'room.join':case'room.leave':case'room.pause':case'room.resume':case'room.archive':{
        const proof=z.object({actor:actorSchema.optional(),composer_credential:z.unknown().optional()});
        const current=proof.extend({room_id:text,revision:z.number().int().positive()});
        const rooms=this.requireRooms();
        if(method==='room.create'){
          const p=proof.extend({peer_ids:z.array(text).min(2)}).parse(raw);
          return rooms.roster({action:'create',peerIds:p.peer_ids},p.actor,p);
        }
        if(method==='room.join'||method==='room.leave'){
          const p=current.extend({peer_id:text}).parse(raw);
          return rooms.roster({action:method==='room.join'?'join':'leave',roomId:p.room_id,peerId:p.peer_id,revision:p.revision},p.actor,p);
        }
        const p=current.parse(raw);
        const action=method==='room.pause'?'pause':method==='room.resume'?'resume':'archive';
        return rooms.roster({action,roomId:p.room_id,revision:p.revision},p.actor,p);
      }
      case'hosting.status':{const p=memberControlTargetSchema.extend({host:z.enum(['codex','agy']).optional(),home:text.optional(),cwd:text.optional()}).parse(raw??{}),peer=await this.hostingTarget(p);return{hosting:this.hostingStatus(peer)};}
      case'hosting.adopt':case'hosting.release':{
        const epoch=this.nativeControls.epoch;
        const p=memberControlTargetSchema.extend({host:z.enum(['codex','agy']).optional(),home:text.optional(),cwd:text.optional(),terminal_origin:terminalOriginSchema.optional(),agy_gate:z.boolean().optional(),window_gate:z.boolean().optional()}).parse(raw??{});
        const releaseGuard=method==='hosting.release'&&p.host==='agy'?windowTransferGuard(this.store):undefined;
        if(releaseGuard)requireHostEnabled(this.config,'agy');
        const peer=await this.hostingTarget(p,method==='hosting.adopt');this.requireEnabled(peer);
        releaseGuard?.();
        if(peer.host==='codex')this.requireNativeTarget(peer,epoch);
        if(peer.host==='agy'&&method==='hosting.release'&&peer.owner==='nxbridge'){
          this.memberLifecycle.assertWindowAvailable(peer);
          if(this.deletedSessions.availability.held(peer.id)){
            await this.reviewOpenHistory(peer);
            releaseGuard?.();
          }
          const release=this.takeovers.reserveOpen(peer.id);
          try{
            const old=this.takeovers.get(peer.id),check=old&&windowTransferGuard(this.store,peer.id);
            const open=!old||await this.memberLifecycle.returnTakeover(peer.id,old.id);
            check?.();
            if(open){
              this.requireNativeTarget(peer,epoch);
              if(!p.agy_gate)throw await outdatedWindowLauncher(this.home,'release',peer,p);
              if(!p.terminal_origin?.tty)throw new BridgeError('user_terminal_required','需要在交互终端中打开 Gemini 窗口。请在能输入命令的终端中重新运行 nxbridge release agy --member '+peer.id+'。');
              return{window:await this.prepareAgyWindow(peer,{...p.terminal_origin,generationFormat},false,p.window_gate,true)};
            }
          }finally{release();}
        }
        const result=method==='hosting.adopt'?await this.transfers.adopt(peer,p):await this.transfers.release(peer);queueMicrotask(()=>void this.pump());return result;
      }
      case'member.switch':{
        const p=z.object({actor:actorSchema,...memberControlFields,host:host.optional(),enabled:z.boolean(),user_requested:z.literal(true),origin:z.literal('composer').optional(),composer_credential:z.unknown().optional()}).parse(raw),peer=this.actor(p.actor);
        if(p.actor.via||peer.sessionId!==p.actor.sessionId||!['root','fork'].includes(peer.kind))throw new BridgeError('subagent_denied','开关只接受用户明确要求的原生根窗口操作。');
        const target=roomControlMember(this.store,peer,p,{host:p.host});
        if(p.enabled&&p.origin==='composer'&&p.actor.host==='claude')this.requireComposer(p.actor,p.composer_credential,peer);
        return{...this.switchMember(target,p.enabled,target.id===peer.id),self:target.id===peer.id};
      }
      case'member.switch.terminal':{
        const p=memberControlTargetSchema.extend({host:host.optional(),enabled:z.boolean()}).parse(raw);
        return this.switchMember(terminalControlMember(this.store,p,p.host,undefined,member=>`nxbridge ${p.enabled?'on':'off'} ${member.host} --member ${member.id}`),p.enabled,false);
      }
      case'launch.status':return launchStatus(this.home,this.config);
      case'launch.capture':{
        const capture=z.object({host,sessionId:text,nativePid:z.number().int().positive(),nativeGeneration:text,sourcePid:z.number().int().positive(),sourceGeneration:text,env:z.record(z.string(),z.string()),force:z.boolean().optional()}).parse(raw);
        const matches=this.store.peersForSession(capture.host,capture.sessionId).filter(p=>this.store.endpoints(p.id).some(e=>{const native=e.native??e;return native.pid===capture.nativePid&&native.procStart===capture.nativeGeneration;})),peer=matches.length===1?matches[0]:undefined;if(!peer||!this.enabled(peer.id)||!['root','fork'].includes(peer.kind))return{captured:false};

        const owned=peer.owner==='nxbridge'||ownedProcesses(this.home).records.some(record=>ownedRecordMatchesGeneration(record,{pid:capture.nativePid,startedAt:capture.nativeGeneration}))||nativeOwnershipRecords(this.home).some(record=>record.native?.pid===capture.nativePid&&record.native.startedAt===capture.nativeGeneration);
        const guard=()=>{if(this.stopped)throw new BridgeError('stopping','协调器已关闭，未改写启动记录。');};
        const endpoint=this.store.endpoint(peer.id);if(endpoint?.daemon){const observation=await captureDaemonLaunch(this.home,peer,endpoint,{guard});this.memberLifecycle.launchInputsChanged(peer.id);if(observation)queueMicrotask(()=>void this.pump());return{captured:!!observation,kind:'daemon'};}
        const result=await this.captureLaunch(this.home,capture,peer,endpoint?.pid,{owned,guard});

        const current=this.store.endpoint(peer.id);
        if(this.enabled(peer.id)&&endpoint&&current?.epoch===endpoint.epoch&&current.bindingEpoch===endpoint.bindingEpoch&&this.store.peer(peer.id).sessionId===peer.sessionId)this.store.saveEndpoint({...current,configHome:result.configHome,...(result.profile?{launchProfileId:result.profile.id}:{})});
        if(!result.cached){this.memberLifecycle.launchInputsChanged(peer.id);this.store.event('launch.capture',{peerId:peer.id,owned:result.owned,profile:result.profile?profileMetadata(result.profile):null});queueMicrotask(()=>void this.pump());}
        return{captured:!!result.profile,owned:result.owned};
      }
      case'ping':{const routes=this.startupStatus();if(this.stopped)throw new BridgeError('stopping','协调器正在关闭，请等待新实例就绪。');return{...(routes.length?{routeRecovery:routes}:{}),version:VERSION,pid:process.pid,...(this.roomCoordinator?{capabilities:this.roomCoordinator.capabilities}:{}),...(this.store.faults.status().some(row=>row.degraded)?{degraded:this.store.faults.status().filter(row=>row.degraded)}:{}),...(this.origin?{origin:this.origin}:{}),...(this.runtime?{runtime:this.runtime}:{})};}
      case'config.model':{const p=z.object({actor:actorSchema,input:modelConfigurationSchema}).parse(raw),session=this.configurationSession(p.actor);return this.configuration.model(session,p.input);}
      case'config.human.refused':{
        const p=z.object({actor:actorSchema,origin:z.string().max(64),surfaces:z.array(z.string().max(64)).max(8),command:z.enum(['config','pair','switch']).optional()}).parse(raw),peer=this.actor(p.actor);
        this.store.event('config.human.refused',{peerId:peer.id,sessionId:peer.sessionId,origin:p.origin,surfaces:p.surfaces,command:p.command??'config'});return{recorded:true};
      }
      case'config.human':{
        const p=z.object({actor:actorSchema,origin:z.literal('composer'),args:z.array(z.string()),composer_credential:z.unknown().optional()}).parse(raw);
        if(p.actor.host!=='claude')throw new BridgeError('config_human_origin_required','此入口仅接受 Claude 原生输入框命令。');
        this.requireComposer(p.actor,p.composer_credential);
        const session=this.configurationSession(p.actor);return this.configuration.human(session,p.args);
      }
      case'register':{
        const input=registerSchema.extend(profileSchema.shape).extend({ownedLaunch:z.object({peerId:z.string().uuid(),launchId:z.string().uuid()}).optional(),endpoint:registerSchema.shape.endpoint.extend({nativeHealth:modReceiverSchema.shape.nativeHealth,manualReload:modReceiverSchema.shape.manual_reload,modVersion:z.string().min(1).max(100).optional(),modRevision:z.string().min(1).max(128).optional(),nativePermission:z.object({permission:z.enum(['prompting','bypass','unknown']),mode:z.string().max(64).optional(),modeObservedAt:z.number().finite().nonnegative().optional(),observedAt:z.number().finite().nonnegative()}).optional(),nativeDecision:nativeDecisionSchema.optional(),nativeAutoMode:nativeAutoModeSchema.optional(),nativeBackground:modReceiverSchema.shape.nativeBackground,nativeInbound:nativeInboundSchema.extend({permission:z.enum(['prompting','bypass','unknown']).optional()}).optional(),nativeProfile:modReceiverSchema.shape.nativeProfile}),expectedBinding:actorSchema.shape.binding,expectedContextRecovery:modContextRecoverySchema.optional(),boundaryStartedAt:z.number().finite().optional(),mcpInteraction:z.literal(true).optional()}).parse(raw);
        if(input.host==='agy')throw new BridgeError('agy_mcp_unverified','Gemini 只接受已核验的原生会话登记。');
        const fromMod=input.host==='claude'&&!input.mcpInteraction&&typeof (raw as {mod_operation?:unknown}).mod_operation==='string';
        if(!fromMod)delete input.endpoint.manualReload;
        try{
          const {latchProtocol,expectedTurnScope}=raw as {latchProtocol?:unknown;expectedTurnScope?:unknown};

          if(input.host==='claude'&&expectedTurnScope!==undefined){
            const actor:Actor={host:'claude',sessionId:input.sessionId,binding:input.expectedBinding,callId:'turn-receipt'};
            const turnScope=actor.binding&&this.claudeTurnScope(this.actor(actor));
            if(!turnScope||expectedTurnScope!==turnScope)return{stale:true,binding:input.expectedBinding,turnScope};
          }
          const peer=await this.register(input);
          this.registeredLaunch(peer,input);
          if(fromMod)
            return {...peer,compactProtocol:1,...(latchProtocol===1&&peer.binding?{turnScope:this.claudeTurnScope(peer)}:{})};
          if(input.mcpInteraction&&peer.host==='claude'&&this.enabled(peer.id)){this.pairAnomalies.integration(peer,{mcp:true});const pair=this.store.pairFor(peer.id);if(pair)this.pairAnomalies.observe(pair,peer,this.runtimeHealth.peerHealth(peer),this.communicationTips.syncReminder(peer,this.config.syncTipMinutes),'mcp_register');}return peer;
        }catch(error){
          if(error instanceof BridgeError&&error.code==='stale_context'&&input.contextStart&&fromMod)
            throw this.claudeContextFault(input,error,(raw as {contextRecoveryCredential?:unknown}).contextRecoveryCredential);
          throw error;
        }
      }
      case'mod.read.open':{
        const p=z.object({actor:actorSchema,credential:z.unknown()}).parse(raw);
        const receipt=bindModReadReceipt(this.home,p.credential,p.actor.sessionId,p.actor.binding),{peer,endpoint}=this.modReadPeer(p.actor,receipt);
        const opened=this.modReads.open(receipt,{...p.actor,memberId:peer.id},endpoint.epoch);
        queueMicrotask(()=>void this.pump());return opened;
      }
      case'window.pending':{
        const p=z.object({window:windowProcessSchema.extend({host:z.literal('codex'),configHome:text,configHomeExplicit:z.boolean().optional()}),cwd:text,sessionId:z.string().uuid().optional(),bridge:windowProcessSchema,roomCapability:z.literal(1).optional().catch(undefined),mcpNamespace:z.enum(['nxbridge','claude']).optional(),mcpForm:z.boolean().optional()}).parse(raw);
        const disabled=disabledMember(this.home,{...p.window,sessionId:p.sessionId});if(disabled)return memberOffResultFor({host:disabled.host,id:disabled.peerId});
        if((await probeProcesses([p.window]))[0]!=='alive')throw new BridgeError('process_identity_unknown','启动窗口的进程代次尚未核验，未加入候选。');
        registrationGuard(context)?.();
        return registerPendingCodex(this.store,p);
      }
      case'mcp.register':{
        const {context_key,...registration}=mcpRegisterSchema.parse(raw),input:RegisterInput={...registration,...(context_key?{hookContextKey:context_key}:{})};
        if(input.host==='agy')throw new BridgeError('agy_mcp_unverified','Gemini 只接受已核验的原生会话登记。');

        const sessionPeers=this.store.peersForSession(input.host,input.sessionId);
        if(input.host==='codex'){
          if(!context_key&&input.endpoint.mode==='embedded')input.memberRulesProducer=true;
          const child=sessionPeers.find(peer=>peer.kind==='subagent');
          if(child){input.kind='subagent';input.parentId=child.parentId??undefined;}
        }
        const registered=<T extends Peer>(peer:T):T=>{
          this.registeredLaunch(peer,input);
          if(context_key&&input.contextStart&&input.boundaryStartedAt!==undefined&&peer.sessionId===input.sessionId&&
            ['root','fork'].includes(peer.kind)&&this.enabled(peer.id))this.roomServices?.instructions.codexBoundary(peer,input.boundaryStartedAt);
          return peer;
        };
        const disabled=this.disabledRegistration(input,sessionPeers);if(disabled)return disabled;
        const established=this.windowRecovery.establishedWindow(input);
        const guard=input.host==='codex'?registrationGuard(context):undefined;
        guard?.();
        const owned=await managedCodexRegistration(this.store,this.home,input,(runtime,id)=>this.adapters.codex.inspectThread(runtime,id),guard);if(owned)return registered(owned);
        const managedCodexChecked=input.host==='codex';
        if(input.endpoint.daemon){
          const endpoint=input.endpoint;
          if(input.host!=='codex'||!endpoint.configHome||!endpoint.pid||!endpoint.procStart)throw new BridgeError('unverified_identity','daemon 登记缺少原生进程与配置目录。');
          const prior=this.store.bindings.get(windowKey({host:'codex',configHome:endpoint.configHome,pid:endpoint.pid,procStart:endpoint.procStart,threadId:input.sessionId}));
          const verified=await this.daemons.registration(endpoint.configHome,{pid:endpoint.pid,procStart:endpoint.procStart},input.sessionId,input.contextStart,endpoint.configHomeExplicit,guard,context?.hookDeadline);
          guard?.();
          return registered(await this.register({...verified,permission:input.permission,replyContract:input.replyContract,hookContextKey:context_key,
            memberRulesProducer:input.memberRulesProducer,...(prior?.active?{boundaryStartedAt:input.boundaryStartedAt}:{}),contextStart:input.contextStart,contextReason:input.contextReason,
            endpoint:{...verified.endpoint,roomCapability:endpoint.roomCapability,mcpNamespace:endpoint.mcpNamespace,mcpForm:endpoint.mcpForm,
              neutralRulesCapability:endpoint.neutralRulesCapability,neutralRulesRevision:endpoint.neutralRulesRevision,
              neutralRulesGap:endpoint.neutralRulesGap,
              ...(endpoint.codexPermission?{codexPermission:endpoint.codexPermission}:{}),daemon:{...verified.endpoint.daemon!,...(endpoint.daemon!.sandbox?{sandbox:endpoint.daemon!.sandbox}:{}),...(endpoint.daemon!.approval?{approval:endpoint.daemon!.approval}:{}),...(endpoint.daemon!.autoReview===undefined?{}:{autoReview:endpoint.daemon!.autoReview})},...(endpoint.bridge?{bridge:endpoint.bridge}:{})}},
            {daemonForkParent:verified.endpoint.daemon?.forkedFromId,afterReturn:guard}));
        }
        const sameSession=this.store.peersForSession(input.host,input.sessionId);
        await this.restoreOwnedCodexIngress(input,sameSession,'register',guard);
        guard?.();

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

          if(input.host==='codex'&&input.endpoint.mode==='embedded'&&input.endpoint.pid&&input.endpoint.procStart){
            const native=endpoint.native??endpoint,sameNative=native.pid===input.endpoint.pid&&native.procStart===input.endpoint.procStart;
            if(!sameNative&&assertedTakeover(this.store,existing.id))throw new BridgeError('foreground_active','原会话窗口仍待核验，未替换后台进程。');
            this.configurationWindows.set(existing.id,{epoch:endpoint.epoch,pid:input.endpoint.pid,procStart:input.endpoint.procStart});
            const rules=registeredNeutralRules(input.endpoint,sameNative?endpoint:undefined,input.memberRulesProducer===true);
            this.saveCodexNative(existing,endpoint,observeCodexPermission({...endpoint,...rules,mcpNamespace:input.endpoint.mcpNamespace??(sameNative?endpoint.mcpNamespace:undefined),roomCapability:input.endpoint.roomCapability??(sameNative?endpoint.roomCapability:undefined),mcpForm:input.endpoint.mcpForm??(sameNative?endpoint.mcpForm:undefined),
              native:{pid:input.endpoint.pid,procStart:input.endpoint.procStart,generationFormat:sameNative?native.generationFormat??input.endpoint.generationFormat:input.endpoint.generationFormat},...(input.endpoint.bridge?{bridge:input.endpoint.bridge}:{})},existing.sessionId,input.endpoint.codexPermission??{},'mcp'));
          }
          if(input.replyContract===1)this.store.adoptReplyContract(existing.id,'mcp');
          if(input.endpoint.codexPermission&&input.endpoint.pid&&input.endpoint.procStart){const permission=daemonPermission(this.store.endpoint(existing.id)!.codexPermission??{});if(permission!=='unknown')this.store.updatePeer(existing.id,{permission});}
          else if(input.permission&&input.permission!=='unknown')this.store.updatePeer(existing.id,{permission:input.permission});return registered(this.store.peer(existing.id));
        }
        return registered(await this.register(input,{managedCodexChecked,established,afterReturn:guard}));
      }
      case'context.end':{const p=z.object({actor:actorSchema,reason:z.enum(['reset','switch','fork','unknown']).optional()}).parse(raw);const ended=this.store.endContext(p.actor,p.reason);if(ended&&p.actor.binding)this.modReads.revoke(p.actor.binding);return{ended};}
      case'context.lookup':{
        const p=z.object({host,configHome:text,pid:z.number().int().positive(),procStart:text,session_id:text,threadId:text.optional(),boundary_started_at:z.number().finite()}).parse(raw),binding=this.store.bindings.get(windowKey(p));
        if(!binding?.active||binding.transitioning||binding.sessionId!==p.session_id||!this.store.bindings.acceptsBoundary(binding,p.session_id,p.boundary_started_at))return{};
        return{binding:{key:binding.key,epoch:binding.epoch}};
      }
      case'peer.state':return this.peerState(z.object({actor:actorSchema,turnSeq:nativeHealthSchema.shape.turnSeq,turnFloor:nativeHealthSchema.shape.turnFloor,turnScope:text.optional(),waitRevision:nativeHealthSchema.shape.waitRevision,state:z.enum(['ready','busy','needsHuman','offline','paused'])}).extend(profileSchema.shape).parse(raw));
      case'peer.prompt':{
        const base=z.object({actor:actorSchema,turnSeq:nativeHealthSchema.shape.turnSeq,turnFloor:nativeHealthSchema.shape.turnFloor,turnScope:text.optional()});
        const p=(raw as {sdk_user_prompt?:unknown})?.sdk_user_prompt!==undefined?base.extend(claudeSdkPromptSchema.shape).parse(raw):
          base.extend(claudeHumanPromptSchema.partial().shape).extend({sdk_user_prompt:z.undefined().optional(),composer_credential:z.unknown().optional()}).parse(raw);
        const peer=this.actor(p.actor);
        if(p.actor.via||p.actor.sessionId!==peer.sessionId)throw new BridgeError('subagent_denied','子代理不能恢复根会话。');
        if(p.sdk_user_prompt&&peer.host!=='claude')return{resumed:false,stale:true};
        let sdk:SdkQuestionTurn|undefined;

        const {human_turn_id,human_input_at}=p;
        const attested=peer.host==='claude'&&p.human_origin&&human_turn_id&&human_input_at!==undefined&&p.composer_credential!==undefined;
        if(attested&&!this.composerVerified(p.actor,p.composer_credential))
          throw new BridgeError('composer_unverified','本轮输入凭据已失效，请重新核验窗口。');
        let state:PeerState='busy';
        if(peer.host==='claude'){
          const endpoint=this.store.endpoint(peer.id);
          if(peer.pauseReason==='restart_incomplete'||claudeAutoHolds(this.store,peer)||
            p.turnScope!==undefined&&(p.turnSeq===undefined||p.turnScope!==this.claudeTurnScope(peer,endpoint)))return{resumed:false,stale:true};
          if(p.turnSeq===undefined)this.invalidateClaudeTurn(endpoint);
          else{
            const health=currentClaudeTurn(endpoint,p.actor,p.turnSeq,p.turnFloor);
            if(!health)return{resumed:false,stale:true};

            if(p.sdk_user_prompt&&this.config.claudeSdkUserPrompt===true&&peer.owner==='user'&&
              p.actor.turnId===p.human_turn_id&&p.turnFloor!==undefined&&p.turnScope&&!health.terminal&&endpoint?.claudeTurnSettled!==p.turnSeq)
              sdk={turnSeq:p.turnSeq,turnFloor:p.turnFloor,turnScope:p.turnScope};

            const terminal=claudeTerminal(health);
            if(health.terminal&&!terminal)return{resumed:false,stale:true};
            state=terminal??(health.state==='needsHuman'?'needsHuman':'busy');
          }
        }
        const current=this.store.updatePeer(peer.id,{state,activityAt:Date.now(),...(state==='paused'?{pauseReason:'interrupted'}:{})});
        if(attested){
          this.rememberQuestionHumanTurn(current,human_turn_id,human_input_at);
          this.turnEnds.human(peer,human_turn_id,human_input_at);
        }else if(p.sdk_user_prompt&&sdk)this.rememberQuestionHumanTurn(current,p.human_turn_id,p.human_input_at,sdk);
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
        this.modOperations.completed(peer,p.turn_id,p.completed_at);
        this.roomServices?.replyDuties.ended(peer,p.turn_id,p.stats);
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
      case'mod.context-recovery.check':return this.modContextRecovery(raw);
      case'ref.capture':{const p=z.object({actor:actorSchema,agent_id:text,text}).parse(raw),peer=this.actor(p.actor);if(p.actor.via||peer.sessionId!==p.actor.sessionId)throw new BridgeError('subagent_denied','最终答案必须由根会话登记。');this.references.capture(peer,p.agent_id,p.text);return{recorded:true};}
      case'question.peer':case'question.create':{
        const p=z.object({actor:actorSchema,questions:z.unknown(),turn_id:z.string().optional(),tool_use_id:z.string().optional(),
          task_message_id:z.string().optional(),task_message_ids:z.array(text).max(128).optional(),to:text.optional()}).parse(raw),peer=this.partnerActor(p.actor);
        const explicit=method==='question.peer';
        if(this.startupBlocked(peer.id))throw new BridgeError('starting','目标会话正在恢复，暂时不能发起问题。');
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
            const resolved=resolveVisibleRoomMessageId(this.store,room.id,member.id,taskId);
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
        const protocol=raw as {version?:unknown;replaces_request_id?:unknown;withdraw?:unknown}|null;
        if(protocol?.version!==undefined||protocol?.replaces_request_id!==undefined||protocol?.withdraw!==undefined){
          const p=base.extend({version:z.union([z.literal(1),z.literal(2)]),form_supported:z.boolean().optional(),local_only:z.literal(true).optional(),
            replaces_request_id:text.optional(),withdraw:z.boolean().optional(),
            task_message_ids:z.array(text).max(128).optional()}).parse(raw),peer=this.partnerActor(p.actor);
          if(p.request_id||(p.version===2)!==!!p.replaces_request_id||p.replaces_request_id&&(p.task_message_id||p.local_only)||p.withdraw&&!p.replaces_request_id||
            (p.withdraw?p.questions!==undefined:p.questions===undefined))throw new BridgeError('invalid_question','重新提问请提供原问题编号和新题目，撤回时只提供编号和撤回标记。');
          const membership=this.store.cooperationFor(peer.id);
          if(!membership)throw new BridgeError('not_paired','当前成员不属于房间或配对。');
          this.requireEnabled(peer);
          this.requireRooms();
          const actor={...p.actor,turnId:p.actor.turnId??p.turn_id};
          if(actor.via||actor.sessionId!==peer.sessionId)throw new BridgeError('subagent_denied','用户提问只接受当前根窗口。');
          const typed=peer.host==='agy'&&this.agyPrompts;
          if(p.replaces_request_id){

            const input={...p,replaces_request_id:p.replaces_request_id,questions:p.questions,turn_id:actor.turnId};
            const value=this.store.transaction(()=>{
              const receipt=this.questions.replaceUser(peer,actor,input,origin=>
                this.questionDestination(peer,actor,membership.id,{kind:'unique',origin},!!typed||p.form_supported===true,false));
              return typed&&receipt.inline_form?typed.question(peer,actor,receipt):receipt;
            });
            queueMicrotask(()=>void this.pump());return value;
          }
          await this.catchUpCodexQuestionContext(peer,actor);
          const provenance=this.questionProvenance(peer,actor,p.task_message_id,p.task_message_ids);
          const destination=this.questionDestination(peer,actor,membership.id,provenance.user,!!typed||p.form_supported===true,p.local_only===true);
          const route=membership.kind==='room'?{room:this.store.rooms.room(membership.id)!,
            respondentId:destination.mode==='forward'?destination.origin.peerId:peer.id}:this.store.pairFor(peer.id)!;
          const request=()=>{
            const receipt=this.questions.requestUser(route,peer,actor,{...p,questions:p.questions,turn_id:actor.turnId,task_message_id:provenance.giver?.id},destination);
            return typed&&receipt.inline_form?typed.question(peer,actor,receipt):receipt;
          };
          const value=typed&&destination.mode==='inline'?this.store.transaction(request):request();
          queueMicrotask(()=>void this.pump());return value;
        }

        const p=base.parse(raw),peer=this.partnerActor(p.actor),actor={...p.actor,turnId:p.actor.turnId??p.turn_id};
        if(p.request_id){
          const previous=this.questions.view(peer,p.request_id);
          if(p.questions===undefined||!['pending','awaiting_user'].includes(String(previous.status))||previous.user_routed===true)return previous;
        }else{
          if(peer.host==='claude'&&this.questionHumanOrigin(peer,actor))return{native_allowed:true};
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
          reason:z.enum(['form_shape_unsupported','window_form_unavailable']).optional()}).parse(raw),peer=this.partnerActor(p.actor);
        const {actor,...input}=p;

        if(peer.host==='agy')throw new BridgeError('obsolete_form','请直接在 Gemini 窗口回答。');
        return this.questions.submitInline(peer,actor,input,origin=>{
          const current=this.localQuestionOrigin(peer,false,true);
          return !!current&&sameUserOrigin(current,origin)&&!actor.via&&actor.sessionId===peer.sessionId&&actor.binding?.epoch===origin.bindingEpoch;
        });
      }
      case'question.origin':{
        const p=z.object({actor:actorSchema,message_id:text.optional(),message_ids:z.array(text).min(1).max(128).optional()}).parse(raw),peer=this.actor(p.actor);
        return p.message_ids?{messages:p.message_ids.map(id=>this.questionOrigin(peer,id))}:this.questionOrigin(peer,text.parse(p.message_id));
      }
      case'question.get':case'question.wait':case'question.cancel':{
        const p=z.object({actor:actorSchema,request_id:text,form_lease:text.optional(),handoff:z.literal(1).optional(),
          stop_on_user_routing:z.literal(true).optional(),suspend_on_disable:z.literal(true).optional()}).parse(raw);
        const peer=method==='question.cancel'?this.partnerActor(p.actor):this.actor(p.actor);
        return method==='question.wait'?this.questions.wait(peer,p.request_id,p.handoff===1,p.stop_on_user_routing,p.suspend_on_disable===true):
          method==='question.cancel'?this.questions.cancel(peer,p.request_id,p.form_lease):this.questions.view(peer,p.request_id);
      }
      case'question.cancel_turn':{const p=z.object({actor:actorSchema,turn_id:text.optional(),form_lease:text.optional()}).parse(raw);this.questions.cancelTurn(this.partnerActor(p.actor),p.turn_id,p.form_lease);return{cancelled:true};}
      case'question.answer':case'question.answer_user':{
        const p=z.object({actor:actorSchema,input:z.unknown(),form_lease:text.optional(),tool_form:z.literal(true).optional()}).parse(raw);
        const peer=this.partnerActor(p.actor),endpoint=p.tool_form&&peer.host==='claude'?currentMemberEndpoint(this.store,peer):undefined;
        const localForm=!!endpoint&&!!p.actor.turnId&&
          !p.actor.via&&peer.sessionId===p.actor.sessionId&&p.actor.binding?.epoch===endpoint.bindingEpoch&&peer.owner==='user'&&
          this.modReads.composer(peer.id,endpoint.epoch);
        const value=this.questions.answer(peer,p.actor,p.input,method==='question.answer_user',p.form_lease,localForm,
          localForm&&!!this.questionHumanOrigin(peer,p.actor));
        if(method==='question.answer_user'&&!p.actor.via)this.questionUserReturned(peer);
        queueMicrotask(()=>void this.pump());return value;
      }
      case'send':return this.runtimeHealth.trackHealth(this.sendWithHealth(roomSendSchema.extend({auto_reply_to:z.string().optional(),auto_reply_text:z.string().optional()}).parse(raw),undefined,context?.modSend));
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
      case'pair.restore':{const p=z.object({pair_id:text}).parse(raw);return this.restoreLostPair(p.pair_id);}
      case'health.monitor':return this.runtimeHealth.trackHealth(this.monitorSession(raw).catch(error=>{throw preSubmitError(error,'health.monitor','prepare');}));
      case'status':{
        const p=z.object({actor:actorSchema.optional(),model_view:z.boolean().optional(),heartbeat:z.literal(true).optional(),
          provider_notes:z.boolean().optional(),inspect_agy_plugin:z.literal(true).optional()}).parse(raw??{});
        const actor=p.actor;
        if(p.inspect_agy_plugin&&!actor&&!p.model_view&&!p.heartbeat)await this.agyPluginSync?.inspectStatus();
        if(p.heartbeat&&!p.model_view&&actor?.host==='claude'&&actor.binding)this.claudeHeartbeat(actor,this.actor(actor));
        if(p.model_view&&actor){

          const rulePeer=()=>{
            if(!this.roomServices||actor.host!=='codex'||actor.via||!actor.memberId&&!actor.binding)return;
            const peer=this.store.resolve(actor);
            if(peer&&['root','fork'].includes(peer.kind)&&this.enabled(peer.id))return peer;
          };
          const before=rulePeer();
          if(before)await this.store.faults.run('codex_rule_pull:'+before.id,()=>this.reconcileCodexRulePull(before));
          const status=this.readStatus(()=>this.statusSnapshot(actor,{modelView:true},'model'));
          const view=modelStatus(status),peer=before&&rulePeer();
          const project=(value:Record<string,unknown>)=>peer&&peer.id===before?.id&&this.roomServices?
            this.roomServices.instructions.codexStatus(peer,value):value;
          return p.provider_notes&&!p.heartbeat?roomProviderStatus(this.store,actor,view,project):project(view);
        }
        if(!actor&&!this.startupActive&&!this.startupRoutes.status().length){
          const [retirements,launches,processes]=await Promise.all([retirementViews(this.home,this.memberLifecycle.retirements()),verifiedLaunchStatus(this.home,this.config),processOwnershipSummary(this.home)]);

          const status=this.readStatus(()=>this.statusSnapshot(undefined,{retirements})) as Record<string,unknown>;
          return{...status,launches,processes};
        }
        return this.status(actor,{heartbeat:p.heartbeat&&actor?.host==='claude'});
      }
      case'receive':{
        const {result_format,...actor}=actorSchema.extend({result_format:z.enum(['mcp','claude-mod']).optional()}).parse(raw),result=this.receive(actor) as Record<string,unknown>;
        if(result.reason==='takeover_unverified')return result;
        const receiver=this.actor(actor);
        const deliver=async(value:unknown)=>result_format&&this.roomServices?
          this.withImageHint(actor,await this.roomServices.result(actor,value,result_format,undefined,context)):value;
        if(this.store.cooperationFor(receiver.id)?.kind==='room')return deliver(result);
        if(result.status==='paused'||result.status==='automatic'||result.status==='held'&&result.partner_profile)return result;
        const notices=await this.runtimeHealth.prepareNotices(actor);
        if(!this.store.hasPendingPairMessage(receiver.id)){this.codexWake.clearPickup(receiver.id);this.pairAnomalies.integration(receiver,{pickup:null});}
        const value={...result,...(notices.length?{notices:notices.map(receivedNotice)}:{})};
        return deliver(value);
      }
      case'checkpoint':{const p=z.object({actor:actorSchema,input:z.unknown()}).parse(raw);return this.recovery.checkpoint(p.actor,p.input);}
      case'messages.pending-hint':{
        const {hint_deadline,...actor}=actorSchema.extend({hint_deadline:z.number().finite().optional()}).parse(raw);
        return this.messagePendingHint(actor,hint_deadline);
      }
      case'recovery.facts':{const p=z.object({actor:actorSchema,include_messages:z.boolean().optional(),message_ids:z.array(z.string().min(1).max(128)).optional()}).parse(raw);return this.recovery.facts(p.actor,{includeMessages:p.include_messages,messageIds:p.message_ids});}
      case'messages.read':{
        const p=readMessagesSchema.extend({actor:actorSchema,image_refs:z.array(text).max(8).optional(),result_format:z.enum(['mcp','claude-mod']).optional()}).parse(raw),peer=this.store.resolve(p.actor);
        if(peer)this.traffic.record(peer.id,'read');
        if(!peer)throw new BridgeError('unregistered','当前会话尚未登记。');
        if(peer.kind==='unknown')throw new BridgeError('unverified_identity','尚未核验独立主会话身份，不能读取历史消息。');
        if(!['root','fork'].includes(peer.kind)||p.actor.via)throw new BridgeError('subagent_denied','历史消息入口只接受当前根窗口。');
        const membership=this.store.cooperationFor(peer.id);
        const result=membership?.kind==='room'?this.requireRooms().read(p.actor,{message_ids:p.message_ids}):readMessages(this.store,peer,{message_ids:p.message_ids});
        this.checkHistoryPickup(peer,result);

        let output:unknown=p.result_format&&'room_id'in result?modelRoomHistory(result):result;
        if(p.result_format&&this.roomServices){
          output=await this.roomServices.result(p.actor,output,p.result_format,p.image_refs,context);
          this.checkHistoryPickup(peer,result);
        }

        if(context?.connected?.()!==false&&this.enabled(peer.id))this.store.transaction(()=>{
          const evidence='收件人通过 read_messages 主动读取原文';
          if('room_id'in result){
            const membershipId=membership?.membershipId;
            if(membershipId){
              for(const {id} of result.messages)this.store.rooms.transition({messageId:id,membershipId},'contextObserved',{evidence});
              if(peer.host==='agy')this.roomServices?.agy.noteHistoryRead(peer,membershipId,result.messages);
            }
          }else{
            for(const row of result.messages)if(row.direction==='incoming')this.store.readPairMessage(row.message_id,peer.id,evidence);
          }
        });
        return this.withImageHint(p.actor,output);
      }
      case'events':{
        const p=z.object({after:z.number().int().nonnegative().default(0)}).parse(raw??{}),events=this.store.events(p.after);
        for(const {type,data} of events)if(type==='hook.native.failed'&&data&&typeof data==='object'&&'localErrorShape' in data)delete data.localErrorShape;
        return redactDiagnosticView(events);
      }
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
            const lease=this.takeovers.get(peer.id);
            if(lease&&!lease.detached||hostingGate(this.store,peer)||this.store.bindings.current(peer.id)?.transitioning||this.store.setting('managedSessionConflict:'+peer.id))
              throw this.store.windowAcquisitionError?.(peer.id)??new BridgeError('foreground_active','所选后台的会话归属仍在核验，配对没有改变。');
          }
          if(operation.kind==='explicit-pair'&&!sameDirectory(members[0]!.cwd,members[1]!.cwd))
            throw new BridgeError('cwd_mismatch','所选成员属于不同项目，配对没有改变。');
        };
        validateSelection(selected);
        await verifyOwnedPartnerHistories(this.store,restoring,undefined,replacing);
        for(const peer of restoring)await this.memberLifecycle.assertNoLiveSessionHolder(peer);
        const result=await this.takeovers.detached.acquire([p.claude,p.codex],()=>this.store.transaction(()=>{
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
        }));
        this.background('retirements',()=>this.memberLifecycle.releaseOwned(result.release));
        if(restoring.length)await this.resumeRestoredPair(result.pair);
        let delivery:unknown={...result.pair,...(restoring.length?{restored_members:restoring.map(peer=>({member_id:peer.id,host:peer.host,name:peer.name,session_id:peer.sessionId}))}:{}),cancelled_message_ids:result.cancelled_message_ids,uncertain_message_ids:result.uncertain_message_ids,...(result.release.length?{releasePending:result.release}:{})};
        for(const id of pairMemberIds(result.pair)){const peer=this.store.peer(id);if(peer.owner==='nxbridge')delivery=await this.selectionDelivery(delivery,peer);}return delivery;
      },scope,[p.claude,p.codex]);}
      case'pause':{const pair=this.targetPair(raw);this.store.setPaused(true,pair.id);this.questions.sweep();return{paused:true,pair_id:pair.id};}
      case'reload':{this.configurationReload.apply(()=>this.applyConfiguration());return{reloaded:true};}
      case'runtime.repair':{
        const {peer_id,apply}=z.object({peer_id:z.string().uuid(),apply:z.boolean().default(false)}).parse(raw),peer=this.store.peer(peer_id);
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
        const {peer_id}=z.object({peer_id:z.string().uuid()}).parse(raw);
        let peer=this.store.peer(peer_id);
        const inUse=this.store.cooperationFor(peer.id);

        if(peer.owner!=='nxbridge'||inUse)throw Object.assign(new BridgeError('runtime_in_use','只允许回收已离开房间、由 nxbridge 启动的成员；协作中的成员或用户窗口保持运行。'),
          peer.owner==='nxbridge'&&inUse?.kind==='room'?{room_params:{room_id:inUse.id,member_id:peer.id}}:{});
        if(!['codex','claude'].includes(peer.host))throw new BridgeError('runtime_room_managed','该宿主的回收由房间生命周期管理。');
        this.requireEnabled(peer);
        const replacement=peer.host==='claude'&&this.claudeReplacements.manages(peer.id);
        if(replacement){
          const result=await this.claudeReplacements.withdraw(peer.id);
          const current=this.store.peer(peer.id);
          if(current.owner!=='nxbridge'||this.store.cooperationFor(peer.id)||peer.sessionId&&peer.sessionId!==current.sessionId)
            throw new BridgeError('runtime_in_use','回收期间成员归属已改变，未回收。');
          peer=current;
          if(result==='finished')return{released:true,notes:[]};
          if(result==='waiting')return{released:false,notes:['后台启动或退出情况仍在核验，已保留回收记录。']};
        }
        const held=()=>this.memberLifecycle.retirementHeld(peer.id);
        const waiting={released:false,notes:['接管窗口退出情况尚未核实，保留回收请求。确认原进程退出前不会停止后台。']};
        const verifyRelease=()=>{
          const current=this.store.peer(peer.id);
          this.requireEnabled(current);
          if(current.owner!=='nxbridge'||current.sessionId!==peer.sessionId||this.store.cooperationFor(peer.id))
            throw new BridgeError('runtime_in_use','回收期间成员归属、会话或房间已经改变，未继续回收。');
        };
        if(held()){this.memberLifecycle.queueRetirements([peer.id]);return waiting;}
        this.memberLifecycle.resetRetirement(peer.id);
        const notes=await this.memberLifecycle.releaseOwned([peer.id]);
        verifyRelease();if(held())return waiting;
        if(replacement){
          await this.claudeReplacements.releases.tick(peer.id);
          const released=!this.memberLifecycle.retirements()[peer.id]&&!this.store.activeEndpoints(peer.id).length&&this.store.peer(peer.id).state==='offline';
          return{released,notes:released||notes.length?notes:['Claude 原生退役仍待核验。']};
        }
        if(this.memberLifecycle.submittedLaunchPending(peer.id))return{released:false,notes:notes.length?notes:[implicitPartnerPending().message]};
        const pending=this.memberLifecycle.retirements()[peer.id];
        if(peer.host==='claude'&&pending&&(pending.claudeNative||pending.code==='claude_native_retirement_waiting'))
          return{released:false,notes:notes.length?notes:['Claude 原生退役仍待核验。']};
        if(!notes.length)return{released:true,notes};
        const protectedMembers=()=>this.store.peers().filter(value=>value.owner==='user'||!!this.store.cooperationFor(value.id)||this.memberLifecycle.retirementHeld(value.id));
        const protectedPeers=protectedMembers();
        const retired=await retireUnconfirmedContainers(this.home,{peerId:peer.id,protectedPeers:protectedPeers.map(value=>value.id),protectedEndpoints:protectedPeers.flatMap(value=>this.store.endpoints(value.id)),guard:(ids,endpoints)=>{verifyRelease();if(held()||protectedMembers().some(value=>ids.includes(value.id)||this.store.endpoints(value.id).some(endpoint=>endpoint.active&&endpoints.includes(endpoint.address))))throw new BridgeError('runtime_in_use','成员已经重新配对或交给用户窗口，未撤销容器归属。');}});
        verifyRelease();if(held())return waiting;
        if(retired.peerIds.includes(peer.id)){
          this.memberLifecycle.cancelRetirements([peer.id]);this.store.deactivate(peer.id);this.store.updatePeer(peer.id,{state:'offline'});this.store.event('release.unconfirmed_retired',{peerId:peer.id});return{released:true,unconfirmedContainersRetired:true,notes:retired.notes};
        }
        return{released:false,notes:[...notes,...retired.notes]};
      }
      case'resume':{const pair=this.targetPair(raw);this.store.setPaused(false,pair.id);for(const id of pairMemberIds(pair)){const p=this.store.peer(id);if(p.state==='paused'||(!p.sessionId&&p.host==='claude'&&p.owner==='nxbridge'))this.store.updatePeer(id,{state:p.sessionId?'ready':'starting'});}void this.pump();return{paused:false,pair_id:pair.id};}
      case'unpair':{if(this.dismissLostPair(raw))return{unpaired:true,dismissed:true};const selected=this.targetPair(raw);return this.changePair(async()=>{const result=this.store.transaction(()=>{const changes=settleChangedPair(this.store,selected),pair=this.store.unpair(selected.id);if(pair)for(const id of pairMemberIds(pair))this.questions.cancelPeer(id);return{...changes,release:this.memberLifecycle.queueRetirements(pair?pairMemberIds(pair):[])};});this.background('retirements',()=>this.memberLifecycle.releaseOwned(result.release));return{unpaired:true,cancelled_message_ids:result.cancelled_message_ids,uncertain_message_ids:result.uncertain_message_ids,...(result.release.length?{releasePending:result.release}:{})};},selected.id,pairMemberIds(selected));}
      case'retry':{
        const {message_id}=z.object({message_id:text}).strict().parse(raw);
        return this.store.transaction(()=>{
          if(this.store.getMessage(message_id)){
            this.store.retryPair(message_id);
            return{queued:true};
          }
          if(!z.string().uuid().safeParse(message_id).success)
            throw new BridgeError('invalid_arguments','请提供完整的消息 ID，不能使用缩写。');
          const room=this.store.roomForMessage(message_id);
          if(!room||room.kind!=='room')throw new BridgeError('message_missing','未找到原消息，请核对完整消息 ID。');
          return retryRoom(this.store,this.deliveryHealth,room,message_id,id=>this.enabled(id),
            peer=>this.groupNoticesHeld(peer)||assertedTakeover(this.store,peer.id)||this.providerPauses.waiting(peer),
            (peer,id,message)=>this.enqueueRoomNotice(peer.id,id,message,'retry_pickup',true,{retainUntilReconciled:true}));
        });
      }
      case'doctor.current':return this.diagnosticContext(raw);
      case'hosting.resolve':{
        const p=z.object({session_id:text,home:text,loaded_only:z.boolean().optional()}).parse(raw),runtime=p.loaded_only?await this.adapters.codex.loadedRuntime(p.session_id,p.home):undefined;
        if(p.loaded_only&&!runtime)return{};
        if(runtime?.peerId&&(!this.store.cooperationFor(runtime.peerId)||this.memberLifecycle.isRetiring(runtime.peerId)||this.memberLifecycle.retirements()[runtime.peerId]))return{unavailable:'此会话刚离开房间或仍在后台收尾，尚不能打开。请稍等几秒再运行 codex resume '+p.session_id+'，或用 nxbridge status 查看状态。'};
        const matches=this.store.peersForSession('codex',p.session_id).filter(peer=>this.store.cooperationFor(peer.id)&&this.store.endpoints(peer.id).some(ep=>ep.configHome&&sameDirectory(ep.configHome,p.home)&&(!runtime||ep.address===runtime.endpoint)));
        if(matches.length>1)throw new BridgeError('ambiguous_context','同一会话有多个活动成员，请用 nxbridge open/release --member 指定。');const peer=matches[0];return{...(runtime?{endpoint:runtime.endpoint}:{}),...(peer?{member_id:peer.id,owner:peer.owner,cwd:peer.cwd,hosting:this.hostingStatus(peer)}:{})};
      }
      case'codex.endpoint':{const p=z.object({cwd:text.optional(),session_id:text.optional(),home:text.optional()}).parse(raw??{});return{endpoint:await this.adapters.codex.ensureEndpoint(p.cwd,undefined,undefined,p.session_id,p.home)};}
      case'codex.foreground.started':{
        const p=z.object({endpoint:text,session_id:text.optional(),foreground:windowProcessSchema}).parse(raw);
        await this.codexSubscriptionChecks.reopening(p.endpoint,p.session_id,async()=>{
          await prepareWindowScope();
          const runtimeId=runtimeFor(this.home,{endpoint:p.endpoint})?.value.id;
          this.codexForeground.register({endpoint:p.endpoint,sessionId:p.session_id,runtimeId,foreground:p.foreground});
          if(p.session_id)await this.takeovers.remoteWindow(p.session_id,p.endpoint,p.foreground,runtimeId);
        });
        return{registered:true};
      }
      case'codex.foreground.prepare':{
        const p=z.object({endpoint:text,session_id:text,cwd:text,home:text}).parse(raw);
        await this.codexSubscriptionChecks.reopening(p.endpoint,p.session_id,()=>this.adapters.codex.resumeForeground(p.endpoint,p.home));
        return{ready:true};
      }
      case'codex.foreground.end':{
        const p=z.object({endpoint:text,session_id:text.optional(),foreground:windowProcessSchema}).parse(raw);

        await this.codexForeground.end({endpoint:p.endpoint,sessionId:p.session_id,foreground:p.foreground});await Promise.all(this.codexSubscriptionChecks.values());
        return{closed:true};
      }
      case'codex.connect':{const p=z.object({endpoint:text,bearerToken:z.string().optional()}).parse(raw);await this.adapters.codex.connect(p.endpoint,p.bearerToken);return{connected:true};}
      case'codex.restart.accept':
      case'codex.restart':{
        const controls={request_id:text.optional(),broker_pid:z.number().int().positive().optional(),broker_generation:text.optional()};
        const consent=method==='codex.restart.accept'?refreshConsentSchema.extend({...controls,request_id:z.string().uuid(),
          pair_id:text,session_id:text,expected_membership_id:text.optional(),terminal_origin:processSchema}).strict().parse(raw):undefined;
        if(consent)await requireRestartProcess(consent.terminal_origin);
        const p:RestartRequest&{broker_pid?:number;broker_generation?:string}=consent??
          restartSchema.extend({...controls,accept_unconfirmed:z.never().optional()}).parse(raw??{});
        const requestId=p.request_id;
        if(p.hooks_refresh)this.codexHooks.checkRequest(requestId,p);
        if(requestId&&(this.restartRequests.has(requestId)||this.store.restartRequest(requestId)))throw new BridgeError('restart_request_exists','原请求已登记，请按请求 ID 查询结果。');
        const identity=consent&&this.identityConsent.select(consent.peer_id,consent.accept_unconfirmed);
        let grant:IdentityGrant|undefined;
        if(consent){
          const target=identity??this.codexHooks.consent(consent.peer_id,consent.accept_unconfirmed);
          if(target.session_id!==consent.session_id||target.pair_id!==consent.pair_id||target.expected_membership_id!==consent.expected_membership_id||
            (p.broker_generation!==undefined||identity&&this.runtime)&&(p.broker_pid!==process.pid||p.broker_generation!==this.runtime?.generation))throw this.codexHooks.staleConsent(consent.peer_id);
          Object.assign(p,identity??this.codexHooks.consent(consent.peer_id,consent.accept_unconfirmed,requestId));
          if(identity)grant=this.identityConsent.reserve(consent.peer_id,consent.accept_unconfirmed,consent.request_id,consent.terminal_origin);
        }
        let failure:unknown;
        return withCodexRestartTiming({kind:'command',requestId,brokerGeneration:this.runtime?.generation},timing=>this.store.event('codex.restart.timing',timing),async()=>{
          if(requestId)timeCodexRestart('request_admission',()=>{
            this.store.event('codex.restart.requested',{requestId,brokerPid:process.pid,brokerGeneration:this.runtime?.generation,peerId:p.peer_id,sessionId:p.session_id,expectedRuntime:p.expected_runtime,hooksRefresh:p.hooks_refresh===true});
            if(!grant)this.codexHooks.requested(requestId);
            this.restartRequests.add(requestId);
          });
          try{
            let response:unknown;
            try{
              if((p.broker_pid!==undefined||p.broker_generation!==undefined)&&(p.broker_pid!==process.pid||p.broker_generation!==this.runtime?.generation))throw Object.assign(new BridgeError('broker_changed','协调器在核验后发生变化，未停止 Codex。请重新运行命令。'),{restartPhase:'before_stop'});
              response=grant?await this.acceptCodexIdentity(grant):await this.restartCodexInner(p);
            }catch(error){
              failure=error;
              if(consent&&!grant&&error instanceof BridgeError&&['session_changed','hooks_refresh_changed','handoff_retry','delivery_unsettled'].includes(error.code)&&
                (error as {restartPhase?:string}).restartPhase==='before_stop'){
                this.codexHooks.finishConsent(consent.request_id,error);
                error=Object.assign(this.codexHooks.staleConsent(consent.peer_id),{restartPhase:'before_stop'});
              }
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
        }).finally(()=>{
          if(grant)this.identityConsent.finish(grant,(failure as {restartPhase?:string})?.restartPhase==='before_stop');
          else if(consent)this.codexHooks.finishConsent(consent.request_id,failure);
        });
      }
      case'codex.restart.accept.target':
      case'codex.restart.target':{
        const consent=method==='codex.restart.accept.target'?refreshConsentSchema.extend({terminal_origin:processSchema}).strict().parse(raw):undefined;
        if(consent)await requireRestartProcess(consent.terminal_origin);
        const identity=consent&&this.identityConsent.select(consent.peer_id,consent.accept_unconfirmed);
        const p:RestartSelector=consent?identity??this.codexHooks.consent(consent.peer_id,consent.accept_unconfirmed):
          restartSchema.extend({accept_unconfirmed:z.never().optional()}).parse(raw??{});
        const {pair,membership,peer,caller}=this.restartTarget(p);
        if(identity){
          this.requireRestartEndpoint(this.store.endpoint(peer.id),identity.expected_runtime);
          if(this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请勿重复提交。');
          this.identityConsent.preflight(peer.id,consent!.terminal_origin);
        }else if(peer.owner==='nxbridge'){
          if(this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请勿重复提交。');
          const endpoint=this.store.endpoint(peer.id);this.requireRestartEndpoint(endpoint,p.expected_runtime);

          await this.refreshCodexSubagents(peer,endpoint);
          await this.reconcileCodexRestartFamily(peer,endpoint);
          const priorWake=await this.priorWakeProof(peer,endpoint,p.hooks_refresh);
          if(consent)this.codexHooks.consent(consent.peer_id,consent.accept_unconfirmed);
          this.restartGuard(peer,endpoint,pair,false,p,{beforeWakeVerification:true,membership,caller,priorWake,refresh:p.hooks_refresh?this.refreshDelivery(priorWake,!!consent,true):undefined});
        }
        const endpoint=this.store.endpoint(peer.id);
        return{owner:peer.owner,session_id:peer.sessionId,peer_id:peer.id,pair_id:membership?.id,
          ...(membership?.membershipId?{membership_id:membership.membershipId}:{}),
          runtime:endpoint?.pid&&endpoint.procStart?{pid:endpoint.pid,procStart:endpoint.procStart}:undefined,broker:{pid:process.pid,generation:this.runtime?.generation,windowsIndependent:this.runtime?.windowsIndependent},...(peer.owner==='user'?{text:manualCodexRestart(peer)}:{})};
      }
      case'codex.restart.result':{
        const p=z.object({request_id:text}).parse(raw),outcome=this.store.restartRequest(p.request_id);
        if(outcome?.type==='codex.restart.result'&&outcome.error)
          throw Object.assign(new DeliveryError(outcome.error.code,outcome.error.message,outcome.error.uncertain),{operation:'codex.restart',...(outcome.error.restartPhase?{restartPhase:outcome.error.restartPhase}:{}),...(outcome.error.restartMaintenanceResumeSubmitted?{restartMaintenanceResumeSubmitted:true}:{}),...(outcome.error.restartBlocker?{restartBlocker:outcome.error.restartBlocker}:{}),...(outcome.error.nativeWorkBlocker?{nativeWorkBlocker:outcome.error.nativeWorkBlocker}:{})});
        if(outcome?.type==='codex.restart.result'&&Object.hasOwn(outcome,'response'))return outcome.response;
        if(this.restartRequests.has(p.request_id))return{request_id:p.request_id,state:'pending'};
        if(outcome)throw new DeliveryError('restart_result_unknown','请求已登记，但当前协调器没有其完成回执。',true);
        throw new BridgeError('restart_result_missing','没有此请求的完成记录；未自动重复重启，请先检查 status。');
      }
      case'codex.recover':{
        const p=memberControlTargetSchema.extend({turn_id:text.optional(),preview:z.boolean().default(false),request_id:text.optional(),
          expected_membership_id:text.optional(),expected_pair_id:text.optional(),
          recycle:z.literal(true).optional(),incident_id:text.optional(),evidence_revision:text.optional(),reason:z.string().trim().min(1).max(800).optional()}).parse(raw??{});
        if(!p.recycle){
          const result=await this.recoverTurn(p.turn_id,p.preview,p.request_id,p);
          if(p.preview&&result&&typeof result==='object'&&'peer_id' in result&&typeof result.peer_id==='string'){
            const peer=this.store.getPeer(result.peer_id);
            const recovery=peer&&this.memberLifecycle.recoveryStatus(peer);
            if(recovery)return{...result,recovery};
          }
          return result;
        }
        if(p.turn_id)throw new BridgeError('invalid_arguments','专用后台回收与轮次恢复须分别指定。');
        const {peer}=this.restartTarget(p);
        let message:string|undefined;
        if(!p.preview){
          if(!p.incident_id||!p.evidence_revision||!p.reason)throw new BridgeError('invalid_arguments','回收需要当前事件、证据版本及原因。');
          if(this.managedRecovery.get(peer.id)?.id!==p.incident_id)throw new BridgeError('incident_changed','恢复事件已改变，请重新查看状态。');
          message=await this.memberLifecycle.acceptCodexRecycle(peer,{incidentId:p.incident_id,evidenceRevision:p.evidence_revision,reason:p.reason,by:'user'});
          queueMicrotask(()=>void this.pump());
        }
        return{peer_id:peer.id,incident:publicRecycleIncident(this.managedRecovery.get(peer.id)),recovery:this.memberLifecycle.recoveryStatus(this.store.peer(peer.id)),...(message?{message}:{})};
      }
      case'partner.recover':{
        const p=recoverPartnerSchema.extend({actor:actorSchema}).parse(raw),caller=this.partnerActor(p.actor),room=this.store.cooperationFor(caller.id);
        if(p.actor.via)throw new BridgeError('subagent_denied','仅当前房间的主会话可申请成员恢复。');
        if(!room)throw new BridgeError('unpaired','当前窗口没有可恢复的活动成员。');
        if(room.paused){
          const resumeCmd=room.kind==='room'?`nxbridge room resume --room ${room.id}`:`nxbridge resume --member ${caller.id}`;

          throw Object.assign(new BridgeError('paused',`${room.kind==='room'?'房间':'配对'}已暂停。请先运行 ${resumeCmd}，再重试恢复这个成员。`),room.kind==='room'?{room_params:{room_id:room.id}}:{});
        }
        const peer=roomControlMember(this.store,caller,p,{otherOnly:true});this.requireEnabled(caller);this.requireEnabled(peer);
        if(p.action==='recover_turn'&&(peer.host!=='codex'||!p.thread_id||!p.turn_id||!p.reason))
          throw new BridgeError('invalid_arguments','恢复 Codex 轮次需要线程、轮次和原因。');
        if(peer.host==='agy'){
          const agy=this.roomServices?.agy;
          if(p.action==='confirm_stop'||p.action==='recycle'||p.action==='retry'&&(!agy||!p.incident_id))
            throw new BridgeError('recovery_unsupported','仅在预览提供 Gemini 恢复事件编号时可以重试一次，不支持强制回收。');
          if(p.action==='retry'){
            if(!p.reason)throw new BridgeError('invalid_arguments','重试恢复需要记录原因。');
            agy!.retryHeld(room.id,p.incident_id!,caller.id,p.reason);
          }
          const recovery=agy?.status(room.id,caller);
          return{member_id:peer.id,incident:recovery?.retryIncidentId?{incident_id:recovery.retryIncidentId}:null,recovery};
        }
        const membership=this.store.cooperationFor(peer.id);
        const scopeCurrent=()=>{
          const origin=this.store.cooperationFor(caller.id),target=this.store.getPeer(peer.id);
          return origin?.kind===room.kind&&origin.id===room.id&&origin.membershipId===room.membershipId&&
            this.store.getPeer(caller.id)?.sessionId===caller.sessionId&&target?.sessionId===peer.sessionId&&
            target.owner===peer.owner&&this.store.membershipMatches(peer.id,membership);
        };
        const freshTurns=async()=>{
          const codex_turns=await this.turnRecovery.previews(peer);
          if(!scopeCurrent()||!this.enabled(caller.id))throw new BridgeError('session_changed','核验期间成员身份已改变。');
          return{codex_turns};
        };
        if(p.action==='recover_turn'){
          const targets=await this.turnRecovery.targets(peer,p.thread_id!);
          if(targets.length===1){
            try{return await this.turnRecovery.explicit(targets[0]!,p.turn_id!,randomUUID(),p.reason!,()=>scopeCurrent()&&this.enabled(caller.id));}
            catch(error){if((error as {code?:string}).code!=='turn_changed')throw error;}
          }
          return{member_id:peer.id,recoveryBlocked:'turn_changed',...await freshTurns()};
        }
        const turnFacts=peer.host==='codex'&&p.action==='preview'?await freshTurns():{};
        if(peer.host==='claude'&&p.action!=='confirm_stop'&&p.action!=='recycle'){
          const revision=room.kind==='room'?this.store.rooms.room(room.id)?.revision:undefined;
          const result=await this.memberLifecycle.idleClaudeRecovery(peer,p,()=>
            scopeCurrent()&&this.enabled(caller.id)&&(room.kind!=='room'||this.store.rooms.room(room.id)?.revision===revision));
          if(!scopeCurrent())throw new BridgeError('incident_changed','核验期间房间、成员或会话已经改变，请重新查看状态。');
          if(result)return result;
        }
        let incident=this.managedRecovery.get(peer.id);
        if(incident?.state==='closed'&&!p.incident_id&&(p.action==='retry'||!currentRecoveryScope(incident,membership)))incident=undefined;
        if(p.incident_id&&p.incident_id!==incident?.id)throw new BridgeError('incident_changed','恢复事件已经改变，请重新查看状态。');
        if(!incident&&p.action==='confirm_stop')return{member_id:peer.id,confirmed_stop:{status:'waiting',message:'No verified sustained stall yet. nxbridge keeps watching.'}};
        if(!incident&&p.action!=='retry')return{member_id:peer.id,incident:null,owner:peer.owner,state:peer.state,...turnFacts};
        if(incident&&(!currentRecoveryScope(incident,membership)||incident.sessionId!==peer.sessionId))
          throw new BridgeError('incident_changed','房间或恢复事件已经改变，请重新查看状态。');
        let message:string|undefined;
        if(p.action==='confirm_stop'){
          if(!incident||!p.incident_id||!p.evidence_revision||peer.host!=='claude'||peer.owner!=='nxbridge')
            throw new BridgeError('invalid_arguments','停止卡住的托管 Claude 需要当前事件和证据版本。');
          const confirmed_stop=this.memberLifecycle.stopQuestions.ask(peer,incident,p.evidence_revision,caller,p.actor);
          return{member_id:peer.id,confirmed_stop};
        }else if(p.action==='retry'){
          if(claudeAutoHolds(this.store,peer))throw new BridgeError('claude_start_pending','权限恢复尚未结算，未用托管恢复覆盖原生副本启动记录。');
          if(!p.reason)throw new BridgeError('invalid_arguments','重试恢复需要记录原因。');
          if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','用户窗口只能由用户恢复。');
          if(!peer.sessionId)throw new BridgeError('session_missing','恢复需要原会话 ID，未创建新会话。');
          if(incident&&incident.state!=='closed'&&incident.attempts.filter(row=>!row.extra&&!row.user).length>=3&&!p.incident_id)
            throw new BridgeError('invalid_arguments','额外恢复需要当前事件 ID 和记录原因。');
          if(!incident||incident.state==='closed'||!incident.attempts.some(row=>row.extra))await this.memberLifecycle.recover(peer,{reason:p.reason,incidentId:p.incident_id});
        }else if(p.action==='recycle'){
          if(!incident)throw new BridgeError('incident_changed','当前没有可回收的恢复事件，请重新查看状态。');
          if(!p.incident_id||!p.evidence_revision||!p.reason)throw new BridgeError('invalid_arguments','回收需要当前事件、证据版本及原因。');
          if(peer.host!=='codex'||peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','只有 nxbridge 专用的 Codex 后台支持回收。');
          message=await this.memberLifecycle.acceptCodexRecycle(peer,{incidentId:p.incident_id,evidenceRevision:p.evidence_revision,reason:p.reason,by:'partner',
            requester:{memberId:caller.id,sessionId:caller.sessionId!,membershipId:room.membershipId}});
          queueMicrotask(()=>void this.pump());
        }
        if((p.action==='retry'||p.action==='recycle')&&!scopeCurrent())throw new BridgeError('incident_changed','恢复期间房间、成员或会话已经改变，请重新查看状态。');
        const stored=this.managedRecovery.get(peer.id),current=stored&&stored.sessionId===peer.sessionId&&currentRecoveryScope(stored,membership)&&(stored.state!=='closed'||p.action==='result')?
          this.memberLifecycle.publicRecoveryIncident(peer,stored):undefined;
        const facts=current&&room.kind==='room'?{id:current.id,peerId:current.peerId,state:current.state,sessionId:current.sessionId,
          openedAt:current.openedAt,updatedAt:current.updatedAt,nextAt:current.nextAt,attempts:current.attempts}:
          current?.claudeStopRequest?{...current,claudeStopRequest:undefined}:publicRecycleIncident(current);
        return{member_id:peer.id,incident:facts,recovery:this.memberLifecycle.recoveryStatus(this.store.peer(peer.id),true),...turnFacts,...(message?{message}:{})};
      }
      case'codex.recover.result':{

        const p=z.object({request_id:text}).parse(raw),saved=this.store.setting<{request_id:string}>('codexRecovery:'+p.request_id);
        if(saved?.request_id!==p.request_id)throw new BridgeError('recovery_result_missing','找不到这次恢复请求的记录，无法确认执行结果。没有重复中断，请勿重发。');
        return saved;
      }
      case'open.candidates':{
        const p=z.object({cwd:text,host:host.optional(),include_all:z.boolean().optional()}).parse(raw);
        const targetHost=p.host??'codex';
        const partnerTag=(member:Peer)=>`${hostLabel(member.host)}「${member.name}」`;
        const collect=(predicate:(peer:Peer,endpoint:Endpoint|undefined)=>boolean,requireEnabledPartner:boolean)=>{
          const pairRows=targetHost==='agy'?[]:this.store.pairs().flatMap(pair=>{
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
        const p=memberControlTargetSchema.extend({host:host.optional(),interrupt:z.boolean().default(false),request_id:text.optional(),expected_membership_id:text.optional(),terminal_origin:terminalOriginSchema.optional(),controller:windowProcessSchema.optional(),window_gate:z.boolean().optional(),
          agy_gate:z.boolean().optional(),hook_restart_refused:runtimeRouteSchema.optional()}).parse(raw);
        const openCommand=(member:Peer)=>`nxbridge open ${member.host} --member ${member.id}${member.host!=='codex'&&p.interrupt?' --interrupt':''}`;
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
          const hostMatches=scope.filter(member=>member.kind!=='subagent'&&(!p.host||member.host===p.host));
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
              if(bgOwned.length===1)this.assertOpenHistory(bgOwned[0]!.id);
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
        const pair=this.store.cooperationFor(peer.id);
        if(p.expected_membership_id&&pair?.membershipId!==p.expected_membership_id)
          throw new BridgeError('session_changed','预检后的房间成员资格已经改变。');
        if(!pair||p.pair_id&&p.pair_id!==pair.id||p.session_id&&peer.sessionId!==p.session_id)throw new BridgeError('unpaired','目标需要属于所选活动房间。');
        const openHost=peer.host,openEpoch=this.nativeControls.epoch;
        this.requireEnabled(peer);
        this.requireNativeTarget(peer,openEpoch);
        this.memberLifecycle.assertWindowAvailable(peer);
        if(hasExplicitMember&&this.deletedSessions.availability.held(peer.id))await this.reviewOpenHistory(peer);
        if(p.hook_restart_refused&&!codexRuntimeEndpoint(this.store.endpoint(peer.id),p.hook_restart_refused,'route'))throw new BridgeError('session_changed','原接管后台已经改变，未接入其他代次。');
        if(peer.owner==='nxbridge'&&(openHost==='agy'?!p.agy_gate:!p.window_gate))
          throw await outdatedWindowLauncher(this.home,'open',peer,p);
        const releaseOpen=this.takeovers.reserveOpen(peer.id);
        let releaseRestart:(()=>void)|undefined;
        try{
        if(p.window_gate&&(!p.controller||(await probeProcesses([p.controller]))[0]!=='alive'))
          throw new BridgeError('process_identity_unknown','无法核实打开窗口的进程。请在交互终端重新运行 '+openCommand(peer)+'。');
        if(openHost==='codex')await this.memberLifecycle.requireOpenAllowed(peer);
        if(openHost!=='claude'&&this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请稍后打开。');
        if(openHost==='claude')releaseRestart=await this.memberLifecycle.beginClaudeOpen(peer,pair);
        const old=this.takeovers.get(peer.id);if(old&&!await this.memberLifecycle.returnTakeover(peer.id,old.id))throw new BridgeError('foreground_active','已有接管窗口，请返回该窗口。');
        const selected=this.store.peer(peer.id);
        this.requireEnabled(selected);this.requireNativeTarget(selected,openEpoch);
        if(selected.sessionId!==peer.sessionId||selected.owner!==peer.owner||!this.store.membershipMatches(peer.id,pair))
          throw new BridgeError('session_changed','打开期间原会话、归属或房间已改变。');
        if(openHost==='agy')return await this.prepareAgyWindow(peer,p.controller,p.interrupt,p.window_gate);
        if(openHost==='claude')await this.memberLifecycle.claudeResume.open(peer);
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

          const authorization=p.window_gate&&!p.actor?this.managedRecovery.authorize(peer.id,p.request_id??randomUUID()):undefined;
          await this.memberLifecycle.prepare(peer,{authorization,...(releaseRestart?{openingClaude:true as const}:{})},pair.kind==='room'?pair:undefined);
        }
        peer=this.store.peer(peer.id);
        if(!this.store.membershipMatches(peer.id,pair))throw new BridgeError('session_changed','打开期间房间已改变，未接管。');
        if(p.hook_restart_refused&&!codexRuntimeEndpoint(this.store.endpoint(peer.id),p.hook_restart_refused,'route'))throw new BridgeError('session_changed','原接管后台已经改变，未接入其他代次。');
        this.requireNativeTarget(peer,openEpoch);
        if(openHost==='claude'&&claudeChild(this.home,peer.id))return await this.openClaudeChild(peer,p.interrupt,pair,p.controller,p.window_gate);
        const result={peer,endpoint:this.store.endpoint(peer.id),...(openHost==='claude'&&peer.sessionId?{handle:await this.adapters.claude.handle(peer.sessionId)}:{})};
        if(openHost==='codex')this.memberLifecycle.assertOpenAllowed(peer);
        let permission:TakeoverPermissionEvidence|undefined;
        if(peer.owner==='nxbridge'&&openHost==='codex'&&result.endpoint?.mode==='app-server'&&!result.endpoint.daemon){
          if(this.memberLifecycle.isRestarting(peer.id))throw new BridgeError('restart_in_progress','目标会话正在重启，请稍后打开。');
          const release=this.memberLifecycle.beginRestart(peer.id);
          try{
            const endpoint:Endpoint=result.endpoint;
            await this.takeoverPermissions.prepareOpen(peer.id);
            try{permission=await this.adapters.codex.captureTakeoverPermission(peer,endpoint);}
            catch(error){
              this.requireNativeTarget(peer,openEpoch);
              if((error as {code?:string}).code==='handoff_retry')throw error;
              this.store.event('takeover.permission.unverified',{peerId:peer.id,sessionId:peer.sessionId,error:describeError(error)});
            }
            const current=this.store.peer(peer.id),route=this.store.endpoint(peer.id);
            if(current.sessionId!==peer.sessionId||current.owner!==peer.owner||!this.store.membershipMatches(peer.id,pair)
              ||!codexRuntimeEndpoint(route,endpoint,'route'))
              throw new BridgeError('session_changed','打开期间原会话或后台已改变。');
          }finally{release();}
        }
        const current=this.store.peer(peer.id),route=this.store.endpoint(peer.id);
        if(!this.store.membershipMatches(peer.id,pair)||current.sessionId!==peer.sessionId||current.owner!==peer.owner||
          (result.endpoint?!route||!sameNativeEndpoint(route,result.endpoint):!!route))
          throw new BridgeError('session_changed','打开期间原会话或后台已改变。');
        this.requireEnabled(current);this.requireNativeTarget(current,openEpoch);
        if(current.owner==='user')this.memberLifecycle.assertWindowAvailable(current);
        const lease=peer.owner==='nxbridge'?this.takeovers.begin(peer,result.endpoint,undefined,p.controller,result.handle,permission,undefined,p.window_gate):undefined;
        if(lease&&openHost==='codex')this.nativeControls.claimed(peer.id);
        return{...result,...(lease?{leaseId:lease.id,window_gate:p.window_gate}:{})};
        }finally{releaseRestart?.();releaseOpen();}
      }
      case'open.claim':{
        const p=z.object({peer_id:text,session_id:text,handoff_id:text.optional(),lease_id:text.optional(),foreground:windowProcessSchema.optional(),
          window_mode:z.enum(['direct','sync','opaque']).optional(),
          windows_job:z.object({name:z.string().regex(/^Global\\nxbridge-job-[a-f0-9]{32}$/),holder:z.object({pid:z.number().int().positive(),startedAt:text})}).optional()}).parse(raw),peer=this.store.peer(p.peer_id);
        const lease=this.takeovers.get(peer.id);
        if(p.lease_id){
          const epoch=this.nativeControls.epoch;
          if(!p.foreground||!lease||lease.id!==p.lease_id||lease.sessionId!==p.session_id||lease.handoffId!==p.handoff_id||
            lease.assertedAt!==undefined||lease.adopted)
            throw new BridgeError('session_changed','接管租约已经改变。');
          const authorize=()=>{
            const current=this.store.peer(peer.id),latest=this.takeovers.get(peer.id);
            this.requireEnabled(current);this.requireNativeTarget(current,epoch);
            const endpoint=this.store.endpoint(peer.id);
            if(latest?.id!==lease.id||latest.assertedAt!==undefined||latest.passive||this.memberLifecycle.isRetiring(peer.id)||
              current.owner!=='nxbridge'||current.sessionId!==lease.sessionId||
              (lease.kind==='remote'&&lease.endpoint?(!endpoint||!sameNativeEndpoint(endpoint,lease.endpoint)):
                lease.kind==='child'&&!!this.store.activeEndpoints(peer.id).length&&
                  !(latest.window?.protocol==='legacy'&&latest.window.natives.length&&originalHolders(this.store,latest,current))))
              throw new BridgeError('session_changed','窗口放行前出现了新的原生持有者，未接管。');
          };
          if(lease.window?.protocol==='gated'&&!lease.window.legacy){
            if(!p.window_mode)throw new BridgeError('window_gate_failed','接管启动器没有报告启动方式，未放行窗口。');
            await this.takeovers.admit(lease,{...p,foreground:p.foreground},authorize);
            if(process.platform!=='win32'&&lease.kind==='remote'&&p.window_mode==='opaque')
              this.background('takeover_window:'+peer.id,()=>this.takeovers.watchRemote(peer.id,lease.id,
                this.runtimeHealth.abortSignal,()=>this.producersPaused||!!this.handoff));
          }else if(peer.host==='agy')await this.takeovers.claimAgy(peer.id,p.lease_id,p.foreground,p.windows_job,authorize);
          else await this.takeovers.claimLegacy(lease,p.foreground,authorize);
        }
        else if(peer.sessionId!==p.session_id)throw new BridgeError('session_changed','接管会话已经改变。');
        else if(lease||peer.owner==='nxbridge')throw new BridgeError('takeover_required','接管需要本次临时控制记录，未永久转交后台归属。');
        if(p.handoff_id){
          const current=this.takeovers.get(peer.id);
          if(p.lease_id&&(current?.id!==p.lease_id||current.handoffId!==p.handoff_id||
            !this.takeovers.canLaunch(current,this.store.peer(peer.id))))
            throw new BridgeError('handoff_changed','前台登记后原交接已经改变。');
          childHandoff(this.home,peer.id,'user',p.handoff_id,undefined,current?.claude?.target);
        }
        return this.store.peer(peer.id);
      }
      case'open.confirm-closed':{
        const p=z.object({peer_id:text,lease_token:z.string().uuid(),terminal_origin:terminalOriginSchema.optional()}).strict().parse(raw);

        const epoch=this.nativeControls.epoch,wait=this.takeovers.wait(p.peer_id),peer=this.store.getPeer(p.peer_id);
        if(detachedModToken(p.lease_token))return this.memberLifecycle.detachedMod.confirm(p.peer_id,p.lease_token,()=>this.nativeControls.check(epoch));
        const window=peer&&wait?.token===p.lease_token?
            wait.reason==='foreign'?(wait.includeOriginal?(wait.window?takeoverWindowText(peer.name,wait.window).zh:'原来的窗口')+'和':'')+
              peer.name+'（'+hostLabel(peer.host)+'）后来打开的外部窗口':
          wait.window?takeoverWindowText(peer.name,wait.window).zh:peer.name+'（'+hostLabel(peer.host)+'）的接管窗口':undefined;
        const result=await this.takeovers.confirmClosed(p.peer_id,p.lease_token,()=>this.nativeControls.check(epoch));
        return window?{...result,window}:result;
      }
      case'open.confirmation-status':{
        const p=z.object({peer_id:text,receipt:z.string().uuid()}).strict().parse(raw);
        return this.takeovers.detached.status(p.peer_id,p.receipt);
      }
      case'open.return':{
        const p=z.object({peer_id:text,session_id:text,handoff_id:text.optional(),lease_id:text,foreground_ended:z.boolean().optional(),
          window_report:windowReportSchema.optional(),foreground_outcome:z.enum(['ended','not_started']).optional()}).parse(raw);
        const lease=this.takeovers.get(p.peer_id);
        const session=lease?.id===p.lease_id?lease.sessionId:detachedArchive(this.store,p.peer_id,p.lease_id)?.sessionId;
        if(session&&session!==p.session_id)return{returned:false};
        const hint={};
        const returned=await this.memberLifecycle.returnTakeover(p.peer_id,p.lease_id,
          p.window_report??p.foreground_outcome??(p.foreground_ended?'ended':undefined),hint);
        return{returned,...hint};
      }
      case'hook.client':return this.clientHook(raw,'codex',false,context?.connected);
      case'hook.client.mcp':return this.clientHook(raw,'codex',true,context?.connected,context?.connection);
      case'hook.client.claude':return this.clientHook(raw,'claude',false,context?.connected);
      case'hook.client.ack':{
        const {receipt}=z.object({receipt:z.string().uuid()}).parse(raw),pending=this.hookReceipts.get(receipt);
        if(pending){this.hookReceipts.delete(receipt);clearTimeout(pending.timer);await pending.ack();}return{};
      }
      case'hook':return this.hook(z.record(z.string(),z.unknown()).parse(raw),deferRoomPickup,context?.hookDeadline,context?.codexHookScope);
      case'observe':{
        const p=z.object({actor:actorSchema,message_id:text,message_ids:z.array(text).min(1).max(16).optional(),room_receipt:roomReceiptSchema.optional(),
          credential:z.unknown().optional(),turn_id:text.optional(),item_id:text.optional(),receipt_token:text.optional(),state:z.enum(['observed','runtimeQueued','contextObserved','held','refused']),admission:z.literal('approval_required').optional()}).parse(raw),peer=this.actor(p.actor);
        const cooperation=this.store.cooperationFor(peer.id),room=cooperation?.kind==='room'?cooperation:undefined;

        const ids=p.message_ids??[p.message_id];
        const grouped=peer.host==='claude'&&(p.room_receipt||ids.length!==1||ids[0]!==p.message_id);
        const m=room||grouped?undefined:this.store.getMessage(p.message_id);
        if(room||!m&&peer.host==='claude'&&this.roomServices){
          const contextObserved=p.state==='contextObserved',membershipId=room?.membershipId??undefined;
          if(peer.host!=='claude'||p.actor.via||ids.at(-1)!==p.message_id||!membershipId&&!contextObserved)return{recorded:false};
          if(contextObserved&&!z.string().uuid().safeParse(p.item_id).success)return{recorded:false};
          const receipt=bindModReadReceipt(this.home,p.credential,p.actor.sessionId,p.actor.binding),{endpoint}=this.modReadPeer(p.actor,receipt);
          const runtime=this.roomServices?.runtime;
          const deferred=room&&runtime&&endpoint.nativeSession?.transcriptPath&&endpoint.configHome?runtime:undefined;
          let token=p.room_receipt,outOfBand=false;
          if(!token){
            if(contextObserved){

              const directId=z.string().uuid().safeParse(p.receipt_token).success?p.receipt_token!:p.item_id!;
              token=resolveRoomReceiptByToken(this.store,directId,membershipId,{peer,endpoint});
              if(!token&&directId!==p.item_id)token=resolveRoomReceiptByToken(this.store,p.item_id!,membershipId,{peer,endpoint});

              if(!token&&ids.length===1&&endpoint.modRevision===MOD_REVISION&&!endpoint.pendingContext&&
                endpoint.bindingEpoch&&endpoint.bindingEpoch===p.actor.binding?.epoch){
                const original=this.store.rooms.legacyClaudeDelivery(peer.id,p.actor.sessionId,endpoint.bindingEpoch,p.message_id);
                if(original){
                  const {copy,senderId}=original;
                  const expected=copy.attempts===1?copy.messageId:this.store.setting<string>('pairEnvelope:'+copy.messageId);
                  if(expected===(p.receipt_token??p.item_id)&&this.enabled(senderId))
                    this.store.rooms.transition(copy,'contextObserved',{expected:copy,evidence:'原配对目标宿主插件追加回执',historyOnly:true});
                  return{recorded:false};
                }
              }
              if(!token&&deferred){
                void deferred.reconcile(peer);
                return{recorded:false,pending:true};
              }
              outOfBand=true;
            }else if(room&&p.state==='observed'&&p.admission==='approval_required'){

              this.store.event('room.inbound.approval_required',{roomId:room.id,peerId:peer.id,messageIds:ids});
              return{recorded:false};
            }
          }
          const firstMatches=!!token&&(ids[0]===token.anchor||!!ids[0]&&ids[0].length>=SHORT_MESSAGE_ID_MIN&&token.anchor.startsWith(ids[0]));
          if(!token||!firstMatches)return{recorded:false};

          if(contextObserved&&endpoint.modRevision!==MOD_REVISION){
            const origin=roomReceiptMembership(this.store,token)??membershipId;
            if(!origin||!runtime?.claudePickupReceipt(peer,endpoint,origin,token)){
              if(!deferred||origin!==membershipId)return{recorded:false};
              void deferred.reconcile(peer);
              return{recorded:false,pending:true};
            }
          }
          const state=p.state==='observed'?(p.admission==='approval_required'?'held':'runtimeQueued'):p.state;
          return{recorded:runtime?.observed(peer,{messageId:token.anchor,roomReceipt:token,turnId:p.turn_id,itemId:p.item_id},
            {sessionId:p.actor.sessionId,epoch:endpoint.epoch,wholeBatch:true,messageIds:ids,...(outOfBand?{strictBatch:true as const}:{}),
              ...(p.admission==='approval_required'?{approvalRequired:true}:{}),...(state!=='contextObserved'?{stage:state}:{nativeAppend:true})})??false};
        }
        if(!m)throw new BridgeError('message_missing','消息不存在。');
        if(m.to!==peer.id)throw new BridgeError('receipt_target','观察回执不属于当前会话。');
        if(p.actor.via||!this.enabled(m.from))return{recorded:false};
        const claim=m.attempts>0?this.currentPairReceipt(m,peer,this.store.endpoint(peer.id)):undefined;
        if(m.attempts>0&&!claim)return{recorded:false};

        if(p.state!=='contextObserved'&&(m.state==='accepted'||!m.attempts))return{recorded:false};
        if(p.receipt_token!==undefined||p.state!=='contextObserved'&&m.attempts>1){
          const expected=peer.host==='claude'?(m.attempts>1?this.store.setting<string>('pairEnvelope:'+m.id):m.id):pairCallId(m.id,m.attempts);
          if(!expected||p.receipt_token!==expected)return{recorded:false};
        }
        if(cooperation?.id!==m.pairId)return{recorded:!!claim&&p.state==='contextObserved'&&
          this.store.observePairContext(m,claim,'原配对目标宿主插件报告',false)};
        if(p.state==='observed'){this.store.event('message.observed',{messageId:m.id,peerId:peer.id});this.claudeInbound.received(peer,m,p.admission);}
        else if(p.state==='runtimeQueued'&&claim)this.store.acknowledgePairQueue(m,claim,'目标宿主插件报告');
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
    if(peer.host==='agy'&&currentMemberEndpoint(this.store,peer)?.mode!=='agy-foreground'){
      const user=this.roomServices?.agy.activeTaskProvenance(peer.id)?.user;
      return user?.kind==='unique'?user.origin:undefined;
    }
    if(id)return this.store.setting<UserWindowOrigin>('agyOrigin:'+id)??undefined;
  }
  private questionProvenance(peer:Peer,actor:Actor,hint?:string,claudeIds?:string[],peerQuestion=false):{giver?:{id?:string;senderId:string};user:TaskUserProvenance}{
    const membership=this.store.cooperationFor(peer.id),endpoint=currentMemberEndpoint(this.store,peer);
    if(!membership||actor.via||actor.sessionId!==peer.sessionId)return{user:{kind:'unverified'}};
    const agy=peer.host==='agy'?this.roomServices?.agy.activeTaskProvenance(peer.id):undefined;
    let ids:readonly string[]=endpoint?.mode==='agy-foreground'?this.agyForeground?.currentTasks(peer,actor)??[]:agy?.messageIds??[];
    if(peer.host==='codex'&&endpoint&&actor.turnId)
      ids=this.turnEndEvidence.currentTaskMessages(peer,endpoint,actor.turnId);

    if(peer.host==='claude'&&claudeIds&&actor.turnId&&endpoint?.nativeHealth?.turnId===actor.turnId){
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
    if(peer.host==='agy'&&endpoint?.mode!=='agy-foreground'||hint&&!selected.length||claudeIds&&(!claudeIds.length||tasks.length!==ids.length||!ids.length))return{giver,user:{kind:'unverified'}};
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
  private localQuestionOrigin(peer:Peer,requireVisible=true,settling=false):UserWindowOrigin|undefined{
    const membership=this.store.cooperationFor(peer.id);
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(peer.owner!=='user'||!peer.sessionId||!endpoint?.bindingEpoch||
      peer.host==='agy'&&(endpoint.mode!=='agy-foreground'||!endpoint.nativeSession?.interactive)||
      requireVisible&&observedMemberFacts(this.store,peer).user_window!=='here')return;
    const origin={peerId:peer.id,sessionId:peer.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch,
      membershipId:membership?.membershipId??undefined};
    return !membership||currentUserMembership(this.store,origin,membership.id,settling)?origin:undefined;
  }
  private questionUserReturned(peer:Peer,at=Date.now()):void{
    const origin=this.localQuestionOrigin(peer,false);
    if(origin)this.store.faults.sync('question_return:'+peer.id,()=>this.questions.userReturned(origin,at));
  }
  private rememberQuestionHumanTurn(peer:Peer,turnId:string,at:number,sdk?:SdkQuestionTurn):void{

    const origin=this.localQuestionOrigin(peer,false);
    if(!origin)return;
    const key='questionHumanTurn:'+peer.id,previous=this.store.setting<QuestionHumanTurn>(key);
    if(previous&&sameUserOrigin(previous.origin,origin)){
      if(!previous.sdk&&(previous.turnId===turnId||previous.at>=at))return;
      if(previous.sdk&&sdk&&previous.turnId===turnId&&previous.sdk.turnSeq===sdk.turnSeq&&previous.sdk.turnScope===sdk.turnScope)return;
    }
    this.store.setSetting(key,{origin,turnId,at,...(sdk?{sdk}:{})});

    if(!sdk)this.questions.freshUserBoundary(origin,at);
  }
  private questionHumanOrigin(peer:Peer,actor:Actor,allowSdk=false):{origin:UserWindowOrigin;sdk:boolean}|undefined{
    if(actor.via||actor.sessionId!==peer.sessionId||!actor.binding||!actor.turnId)return;
    const proof=this.store.setting<QuestionHumanTurn>('questionHumanTurn:'+peer.id);
    if(!proof||proof.turnId!==actor.turnId||proof.origin.bindingEpoch!==actor.binding.epoch)return;
    if(peer.host==='agy'&&!this.agyForeground?.currentUserTurn(peer,actor))return;

    if(proof.sdk){
      if(!allowSdk||peer.host!=='claude'||this.config.claudeSdkUserPrompt!==true)return;
      const endpoint=currentMemberEndpoint(this.store,peer),{turnSeq,turnFloor,turnScope}=proof.sdk;
      const health=currentClaudeTurn(endpoint,actor,turnSeq,turnFloor);
      if(!health||health.terminal||endpoint?.claudeTurnSettled===turnSeq||turnScope!==this.claudeTurnScope(peer,endpoint))return;
    }
    const origin=this.localQuestionOrigin(peer,!proof.sdk);
    if(!origin)return;

    const typedOrigin={...proof.origin,membershipId:proof.origin.membershipId??origin.membershipId};
    return sameUserOrigin(typedOrigin,origin)?{origin,sdk:!!proof.sdk}:undefined;
  }
  private questionDestination(peer:Peer,actor:Actor,roomId:string,user:TaskUserProvenance,formSupported:boolean,localOnly:boolean):UserQuestionDestination{
    const hold=(reason:Extract<UserQuestionDestination,{mode:'held'}>['reason']):UserQuestionDestination=>({mode:'held',reason});
    if(user.kind!=='none'&&user.kind!=='unique')return hold('user_window_unavailable');
    const preferred=user.kind==='unique'?user.origin:undefined;
    if(peer.owner==='user'&&(!preferred||preferred.peerId===peer.id)){
      const turn=this.questionHumanOrigin(peer,actor,true);
      if(!turn||preferred&&!sameUserOrigin(preferred,turn.origin)||this.store.cooperationFor(peer.id)?.id!==roomId)return hold('user_turn_unverified');
      if(formSupported)return{mode:'inline',origin:turn.origin};
      return{mode:'held',reason:'window_form_unavailable',origin:turn.origin,...(turn.sdk?{inlineText:true}:{})};
    }
    if(localOnly)return hold('user_turn_unverified');
    const origins=preferred?[preferred]:this.store.cooperationMembers(roomId).flatMap(id=>observedUserOrigin(this.store,id,roomId)??[]);
    const origin=origins.length===1?origins[0]:undefined;
    if(!origin||!currentUserMembership(this.store,origin,roomId))return hold('user_window_unavailable');
    if(!observedUserOrigin(this.store,origin.peerId,roomId))return{mode:'forward',origin,waitForHuman:true};
    return{mode:'forward',origin};
  }
  private async openClaudeChild(peer:Peer,interrupt:boolean,membership:CooperationMembership,controller:Takeover['controller'],gated=false):Promise<unknown>{
    const home=this.home;let child=claudeChild(home,peer.id)!;
    const epoch=this.nativeControls.epoch;
    let finish:(()=>void)|undefined;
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
      const handoffId=child.phase==='handoff'&&child.handoffId?child.handoffId:randomUUID(),generation=claudeChildGeneration(child);
      let lease:Takeover|undefined;

      const reserve=()=>{
        if(!finish)this.requireNativeTarget(peer,epoch);
        guard();
        const record=claudeChild(home,peer.id);
        if(!record||child.sessionId!==peer.sessionId||record.foreground||claudeChildGeneration(record)!==generation||
          record.phase==='user'||record.phase==='handoff'&&record.handoffId!==handoffId||lease&&this.takeovers.get(peer.id)?.id!==lease.id)
          throw new BridgeError('handoff_changed','Claude 接管目标已经改变。');
        if(peer.owner==='nxbridge')lease??=this.takeovers.beginClaude(peer,handoffId,controller,generation,claudeHandoffTarget(child,handoffId),gated);
      };
      const original=this.store.endpoint(peer.id);
      const submit=()=>{
        reserve();
        finish??=this.nativeControls.begin({memberId:peer.id,operation:'takeover'},epoch);
      };
      const stopped=await stopClaudeChild(home,child,handoffId,undefined,submit);
      reserve();
      if(stopped.handoffId!==handoffId||stopped.phase!=='handoff'||claudeChildGeneration(stopped)!==generation)
        throw new BridgeError('handoff_changed','Claude 未确认本次接管。');
      const ready=this.store.transaction(()=>{
        if(stopped.native)closeClaudeProcess(this.store,peer,membership.membershipId,stopped.native);
        else if(original&&this.store.activeEndpoints(peer.id).some(ep=>sameNativeEndpoint(ep,original)))this.store.deactivate(peer.id,original.epoch);
        if(this.store.activeEndpoints(peer.id).length)return false;
        if(lease)this.takeovers.readyClaude(lease);
        this.questions.cancelPeer(peer.id);this.store.updatePeer(peer.id,{state:'needsHuman'});this.store.event('claude.handoff',{peerId:peer.id,sessionId:peer.sessionId});
        return true;
      });
      if(!ready)throw new BridgeError('handoff_changed','原生停止期间出现了后继窗口，未交接。');
      return{peer:this.store.peer(peer.id),mode:'child',handoffId,leaseId:lease?.id,window_gate:gated,resume:stopped.hasSession,modelProfile:stopped.modelProfile,notice:'正在接管原会话。尚未完成的审批或问题已由原生中断拒绝，请在前台重新提出需要执行的操作。'};
    }finally{finish?.();releaseRestart();}
  }
  private invalidateClaudeTurn(endpoint:Endpoint|undefined):void{
    if(endpoint?.mode==='claude-inbox')this.store.saveEndpoint({...endpoint,claudeTurnFloor:nextClaudeTurnFloor(endpoint)});
  }

  private claudeTurnScope(peer:Peer,endpoint=this.store.endpoint(peer.id)):string|undefined{
    const binding=this.store.bindings.current(peer.id);
    if(!this.enabled(peer.id)||!binding?.active||binding.transitioning||binding.sessionId!==peer.sessionId||
      !endpoint?.active||endpoint.mode!=='claude-inbox'||endpoint.bindingEpoch!==binding.epoch)return;
    const stamp=memberStamp(peer,this.store.cooperationFor(peer.id),binding,endpoint);
    return JSON.stringify([runtimeStamp(stamp,endpoint.deliveryRevision),peer.owner,this.store.rawSetting('memberHookBoundary:'+peer.id)]);
  }


  private claudeInputAdmission(peer:Peer,actor:Actor,entry:string){
    const endpoint=this.store.endpoint(peer.id),scope=this.claudeTurnScope(peer,endpoint);
    const sample={scope,floor:endpoint?.claudeTurnFloor};
    if(scope&&peer.owner==='user'&&actor.binding){
      if(entry===scope)return sample;
      try{
        const [runtime,owner,boundary]=JSON.parse(entry);
        const route=JSON.parse(runtime);

        const member=route.length===2?JSON.parse(route[0]):route;
        if(owner===peer.owner&&boundary===JSON.parse(scope)[2]&&Array.isArray(member)){
          const [,,,id,session,key,epoch]=member;
          if(id===peer.id&&session===peer.sessionId&&key===actor.binding.key&&epoch===actor.binding.epoch)return sample;
        }
      }catch{                      }
    }
    return{...sample,stale:true};
  }
  private claudeHeartbeat(actor:Actor,peer:Peer):Peer{


    if(!actor.binding||actor.via||peer.sessionId!==actor.sessionId||!this.enabled(peer.id)||!['busy','needsHuman','ready'].includes(peer.state))return peer;
    const endpoint=this.store.endpoint(peer.id),health=endpoint?.nativeHealth;
    if(!health?.terminal||health.turnSeq===undefined||health.turnSeq===endpoint?.claudeTurnSettled)return peer;
    const state=claudeTerminal(health);
    if(!state||state===peer.state)return peer;
    return this.peerState({actor:{...actor,turnId:health.turnId},state,turnSeq:health.turnSeq,turnFloor:health.turnFloor});
  }
  private peerState(p:{actor:Actor;state:PeerState;turnSeq?:number;turnFloor?:number;turnScope?:string;waitRevision?:number;model?:string|null;effort?:string|number|null}):Peer{
    const peer=this.actor(p.actor);
    if(p.actor.sessionId!==peer.sessionId)throw new BridgeError('subagent_denied','子代理不能改写根会话状态。');
    if(peer.host==='claude'){
      const endpoint=this.store.endpoint(peer.id);
      if(p.turnScope!==undefined&&(p.turnSeq===undefined||p.turnScope!==this.claudeTurnScope(peer,endpoint)))return peer;
      if(p.turnSeq!==undefined){

        const current=currentClaudeTurn(endpoint,p.actor,p.turnSeq,p.turnFloor);
        if(!current||endpoint?.claudeTurnSettled===p.turnSeq||(['ready','paused'].includes(p.state)?claudeTerminal(current)!==p.state:current.terminal))return peer;
        if((p.state==='needsHuman'||p.state==='busy')&&
          (p.waitRevision!==current.waitRevision||current.waitRevision!==undefined&&(p.state==='needsHuman')!==(current.state==='needsHuman')))return peer;
      }else if(p.state==='busy'||p.state==='needsHuman')this.invalidateClaudeTurn(endpoint);
      this.turnEnds.native(peer,endpoint?.nativeHealth);
      if(endpoint)this.roomServices?.rejectImage(peer,endpoint,endpoint.nativeHealth);
    }
    if(peer.host==='claude'&&p.state==='busy'&&(!['busy','needsHuman'].includes(peer.state)||!this.store.setting('claudeTurnStart:'+peer.id)))this.store.setSetting('claudeTurnStart:'+peer.id,Date.now());
    if(p.state==='offline'||p.state==='paused')this.questions.cancelPeer(peer.id);
    if(p.state==='offline'){
      this.configuration.cancel(peer.id);this.store.deactivate(peer.id);

    }
    const interrupted=peer.host==='claude'&&p.turnSeq!==undefined&&p.state==='paused'&&peer.pauseReason!=='restart_incomplete';
    const profile=runtimeProfile(peer,p),updated=this.store.updatePeer(peer.id,{state:peer.state==='paused'&&p.state!=='offline'?'paused':p.state,
      ...(interrupted?{pauseReason:'interrupted'}:{}),model:profile.model,effort:profile.effort});
    if(peer.host==='claude'&&p.turnSeq!==undefined&&['ready','paused'].includes(p.state)){
      const endpoint=this.store.endpoint(peer.id)!;
      this.store.saveEndpoint({...endpoint,claudeTurnSettled:p.turnSeq});
    }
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
    const deadline=hookDeadline(p.started_at,limit,p.monotonic_start_ms),timeout=remainingTime(deadline,limit);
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

  private saveCodexNative(peer:Peer,before:Endpoint,after:Endpoint):void{
    if(!codexUserWindow(peer)||before.mode!=='app-server'||before.daemon||before.runtimeId||
      before.native||before.pid||before.procStart||!after.native)return this.store.saveEndpoint(after);
    this.store.transaction(()=>{
      this.store.saveEndpoint(after);
      this.codexInput.learnNative(peer,before,after);
    });
    this.adapters.codex.observeUserEndpoint?.(peer,after);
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
      const peer=this.store.peer(current.peerId),after={...stable,native:{pid:native.pid,procStart:native.procStart,generationFormat},nativeSession:{...stable.nativeSession,transcriptPath:transcript}};
      this.saveCodexNative(peer,current,after);

      if(previous)this.adapters.codex.observeUserEndpoint?.(peer,after);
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
      if(!active?.active||active.pendingContext||!codexRuntimeEndpoint(active,endpoint,'route')||!sameHookHome(active.configHome,endpoint.configHome)||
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


  private async clientHook(raw:unknown,host:Host='codex',mcp=false,connected?:()=>boolean,connection?:object):Promise<unknown>{
    if(this.stopped)throw new BridgeError('stopping','协调器正在关闭。');
    const claude=host==='claude'?claudeHookClientSchema.parse(raw):undefined,mcpInput=mcp?mcpHookClientSchema.parse(raw):undefined,p=claude??mcpInput??hookClientSchema.parse(raw);
    const event=z.string().parse(p.input.hook_event_name),sessionId=z.string().min(1).parse(p.input.session_id),home=this.home;
    if(host==='codex'&&this.startupRoutes.pending&&this.store.peersForSession(host,sessionId).some(peer=>this.startupBlocked(peer.id)))
      throw new BridgeError('starting','目标会话正在恢复，请由原生钩子直接处理。');
    if(host==='claude'&&event==='SessionEnd')return{output:await this.claudeSessionEnd({hook_pid:p.hook_pid,config_home:p.config_home,
      started_at:p.started_at,monotonic_start_ms:p.monotonic_start_ms,session_id:sessionId,reason:p.input.reason})};

    if(!path.isAbsolute(p.config_home)||process.platform==='win32'&&/^(?:\\\\|\/\/)/.test(p.config_home))throw new BridgeError('hook_identity_unavailable','此配置目录须由 hook 进程直接核验。');

    let input:any={...p.input,session_id:sessionId,cwd:p.input.cwd??p.cwd};delete input.actor;delete input.context_key;delete input.nxbridge_timing;
    const requestDeadline=hookDeadline(p.started_at,hookBudget(host,event).request,p.monotonic_start_ms);
    const deadline=Math.max(performance.now()+1,requestDeadline);
    const began=performance.now();
    const boundary=host==='codex'&&event==='PostToolUse'&&typeof input.turn_id==='string'&&input.turn_id&&
      typeof input.tool_use_id==='string'&&input.tool_use_id&&p.started_at<=Date.now()&&
      {turnId:input.turn_id as string,toolUseId:input.tool_use_id as string,carrier:mcp?'mcp' as const:'command' as const};

    const scopes=boundary&&this.roomServices?this.codexRootHookScopes(sessionId,p.config_home,p.started_at)
      .map(root=>({root,room:this.roomHookScope(root,p.started_at)})):[];
    const inputs=host==='codex'&&['Interrupt','Stop','UserPromptSubmit'].includes(event)?
      this.codexRootHookScopes(sessionId,p.config_home,p.started_at).map(({peer,endpoint})=>({
        native:endpoint.native??endpoint,scope:codexInputScope(this.store,peer,endpoint)})):[];
    let codexHookScope:string|undefined;
    let postTool:typeof scopes[number]|undefined;
    let recorded:unknown;
    const active=()=>!this.stopped&&connected?.()!==false;
    const execution:HookExecution={home,mcp,active,
      configHome:p.config_home,configHomeExplicit:p.config_home_explicit,startedAt:p.started_at,deadline,elapsedMs:p.elapsed_ms,call:async<T>(method:string,params:unknown)=>{
      remainingTime(deadline,2000);
      try{return await this.dispatchAdmitted(method,params,method==='hook'&&!!postTool?.room,
        {hookDeadline:requestDeadline,connected:mcpInput?connected:undefined,codexHookScope}) as T;}
      catch(error){

        if(method==='hook')recorded=error;
        else if((method==='register'||method==='mcp.register')&&error instanceof BridgeError&&['stale_context','context_changed'].includes(error.code)){
          this.recordHookFailure(input,error);recorded=error;
        }
        throw error;
      }
    }};
    const nativeIdentity=async(pid:number,timeout=2000)=>{
      if(host==='agy')throw new BridgeError('invalid_hook_host','AGY 不使用插件 hook 身份。');
      this.hookIdentity??=new WindowsIdentitySession(home);return this.hookIdentity.read(pid,timeout,true,host);
    };
    const scope={host,sessionId,configHome:p.config_home};
    if(host==='codex'){
      const read=(timeout:number)=>codexProcessIdentity(timeout,p.hook_pid,process.platform==='win32'?async(pid,_home,_host,limit)=>nativeIdentity(pid,limit):undefined,true);
      execution.runtime=event==='SessionEnd'?await read(remainingTime(deadline,2000)):await this.hookIdentityChecks.verify(scope,deadline,active,read);
      if(!execution.runtime)return{output:unverifiedHookOutput(host,event,input)};
      if(inputs.length){
        const native=execution.runtime;
        const matches=inputs.filter(row=>row.native.pid===native.pid&&row.native.procStart===native.procStart);
        if(matches.length!==1)return{output:unverifiedHookOutput(host,event,input)};
        codexHookScope=matches[0]!.scope;
      }
      if(!mcpInput)await this.observeCodexAppServerStart(input,sessionId,p.config_home,execution.runtime,deadline);
    }else{
      const identity=await this.hookIdentityChecks.verify(scope,deadline,active,timeout=>claudeIdentity(sessionId,{
        pid:p.hook_pid,home:p.config_home,skipOrigin:true,timeout,readNative:()=>nativeIdentity(p.hook_pid,timeout)}));
      if(!identity)return{output:unverifiedHookOutput(host,event,input)};
      execution.claude={identity,address:claude?.messaging_socket,configHome:p.config_home,configHomeExplicit:p.config_home_explicit,ownedLaunch:claude?.owned_launch};
    }
    if(mcpInput){
      execution.mcpNamespace=mcpInput.mcp_namespace;
      execution.mcpForm=mcpInput.mcp_form;
      const native=execution.runtime!;
      const known=this.store.peersForSession('codex',sessionId).filter(peer=>['root','fork'].includes(peer.kind)&&this.store.activeEndpoints(peer.id).some(endpoint=>{const identity=endpoint.native??endpoint;return identity.pid===native.pid&&identity.procStart===native.procStart&&endpoint.configHome&&sameDirectory(endpoint.configHome,p.config_home);}));
      input=await this.perf.measure('ipc','hook.client.mcp.context',()=>codexHookContext(input,mcpInput.thread_id,known.length===1,deadline));

      if(input.agent_id||!active())return{output:{}};

      remainingTime(requestDeadline,hookBudget(host,event).request);

      if(mcpInput.room_capability&&mcpInput.thread_id===sessionId&&known.length===1){
        const endpoint=currentMemberEndpoint(this.store,known[0]!);
        const identity=endpoint?.native??endpoint;
        if(endpoint&&(!endpoint.roomCapability||endpoint.mcpNamespace!==(execution.mcpNamespace??'claude'))&&identity?.pid===native.pid&&identity.procStart===native.procStart&&endpoint.configHome&&sameDirectory(endpoint.configHome,p.config_home))
          this.store.saveEndpoint({...endpoint,roomCapability:mcpInput.room_capability,mcpNamespace:execution.mcpNamespace??'claude'});
      }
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
    execution.localMonitor={store:this.store,monitor:params=>this.dispatchAdmitted('health.monitor',params)};
    execution.identityMs=performance.now()-began;
    let acknowledge:(()=>Promise<void>)|undefined;
    let output:unknown;
    try{output=await executeHook(host,input,ack=>{acknowledge=ack;},execution);}
    catch(error){
      if(hookRecoveryHeld(error))return{output:unverifiedHookOutput(host,event,input)};
      if(error!==recorded)this.recordHookFailure(input,error);
      throw new DeliveryError('hook_execution_failed',redactDiagnosticText(describeError(error)).slice(0,1200),(error as {uncertain?:boolean}).uncertain===true);
    }
    if(boundary&&postTool&&!input.nxbridge_disabled&&typeof input.context_key==='string'){
      const {root,room}=postTool,{peer,endpoint}=root;
      const current=this.codexHookBoundaryCurrent(root,boundary.turnId,p.started_at,deadline,connected,input.context_key);
      if(connection&&mcpInput?.image_hook_projection&&current()&&endpoint.mode==='app-server'&&
        codexNamespace(endpoint)===(mcpInput.mcp_namespace??'claude')&&localCodexEndpoint(this.home,endpoint.address))
        this.roomServices?.images.observeCodexHook(connection,peer,endpoint);
      const currentRoom=room?()=>current()&&this.store.membershipMatches(peer.id,room.member):undefined;
      const instructions=this.roomServices?.instructions;
      const inRoom=currentRoom?.();
      if(inRoom||instructions?.needsCodexSampling(peer)&&current()){


        if(inRoom)this.turnEndEvidence.startedFromHook(peer,endpoint,boundary.turnId);


        if(inRoom&&codexMessageReadTool(input.tool_name,input.tool_namespace))for(const receipt of codexToolOutputReceipts(input.tool_response))
          this.roomServices?.runtime.observed(peer,{...receipt,turnId:boundary.turnId,itemId:boundary.toolUseId},
            {sessionId,epoch:endpoint.epoch,currentTask:true});
        const file=typeof input.transcript_path==='string'&&input.transcript_path||this.codexTranscript(peer);
        const evidence=await catchUpCodexTurnEvidence(file,sessionId,current);
        if(currentRoom?.())this.roomServices?.runtime.reconcileCodexHooks(peer);
        if(evidence.caughtUp&&evidence.openTurnId===boundary.turnId&&current()){
          if(evidence.modelSampling)instructions?.observeCodexSampling(peer,endpoint,evidence.modelSampling);
          if(currentRoom&&currentRoom()){
            this.roomServices?.runtime.observedCurrentCodexHooks(peer,endpoint,boundary.turnId,evidence.roomHooks??[]);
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
  private async hook(p:Record<string,unknown>,deferRoomPickup=false,requestDeadline?:number,captured?:string):Promise<unknown>{
    const id=z.string().parse(p.session_id),event=z.string().parse(p.hook_event_name),actor:Actor=p.actor?actorSchema.parse(p.actor):{host:'codex',sessionId:id,callId:randomUUID()};
    const ruleStartedAt=typeof p.context_key==='string'&&actor.host==='codex'&&!actor.via?
      z.number().finite().optional().parse(p.nxbridge_rule_output_started_at):undefined;
    const endpointMatches=(peer:Peer,key:string)=>this.store.activeEndpoints(peer.id).some(endpoint=>{
      const native=endpoint.native??endpoint;
      return !!native.pid&&!!native.procStart&&hookContextMatches(key,id,{pid:native.pid,procStart:native.procStart});
    });
    let matchedEndpoint:string|undefined;

    if(!actor.memberId&&!actor.binding&&typeof p.context_key==='string'){
      const key=p.context_key,candidates=this.store.peersForSession(actor.host,id).filter(peer=>endpointMatches(peer,key));
      if(candidates.length>1)throw new BridgeError('ambiguous_context','同一原生代次对应多个活动会话，hook 未执行。');
      if(candidates.length===1)actor.memberId=matchedEndpoint=candidates[0]!.id;
    }
    const peer=this.store.resolve(actor);
    if(peer)this.traffic.record(peer.id,'hook');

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
    if(peer&&!this.enabled(peer.id))return disabledHookPrompt(actor.host,p)??{};
    if(peer&&this.store.bindings.current(peer.id)&&!actor.binding){
      this.store.warnHookContext(typeof p.context_key==='string'?p.context_key:undefined,id,event,'missing_binding',peer.id);
      return event==='UserPromptSubmit'?unverifiedHookOutput(actor.host,event,p,true):{};
    }
    const inputEvent=actor.host==='codex'&&['UserPromptSubmit','Interrupt','Stop'].includes(event);
    const inputEndpoint=inputEvent&&peer?currentMemberEndpoint(this.store,peer):undefined;
    const stopScope=event==='Stop'&&peer&&inputEndpoint?codexInputScope(this.store,peer,inputEndpoint):undefined;
    const origin=inputEndpoint?.native??inputEndpoint;
    const verified=!!(origin?.pid&&origin.procStart&&typeof p.context_key==='string'&&
      hookContextMatches(p.context_key,id,{pid:origin.pid,procStart:origin.procStart}));
    if(inputEvent&&peer){
      if(!inputEndpoint||actor.via||actor.sessionId!==id||peer.sessionId!==id||!['root','fork'].includes(peer.kind)||peer.pauseReason==='restart_incomplete'||
        p.agent_id||p.agent_transcript_path||p.agent_type||
        event==='UserPromptSubmit'&&p.source!==undefined&&p.source!=='user'||
        captured&&captured!==codexInputScope(this.store,peer,inputEndpoint)||
        typeof p.context_key==='string'&&!verified||
        ruleStartedAt!==undefined&&(ruleStartedAt>Date.now()||ruleStartedAt<(this.store.setting<{at:number}>('memberHookBoundary:'+peer.id)?.at??0)))
        return unverifiedHookOutput(actor.host,event,p,true);
    }
    if(!peer&&inputEvent&&event==='UserPromptSubmit'&&hookControlPrompt(p.prompt))return unverifiedHookOutput(actor.host,event,p);
    if(event==='UserPromptSubmit'&&!p.agent_id&&!p.agent_transcript_path&&typeof p.prompt==='string'&&/^\s*nxbridge\s+(?:room|pair)(?:\s|$)/i.test(p.prompt)){
      let reason:string;
      try{
        const binding=this.store.bindings.validate(actor);
        if(!binding||typeof p.context_key!=='string'||!p.context_key.startsWith(binding.pid+':'+binding.procStart+':')||this.store.setting('hookContext:'+p.context_key)!==id)throw new BridgeError('unverified_identity','组房间命令和配对码必须由当前已登记的原生主窗口输入。');
        if(peer&&!actor.via&&ruleStartedAt!==undefined)this.questionUserReturned(peer,ruleStartedAt);
        if(/^\s*nxbridge\s+(?:room|pair)\s*$/.test(p.prompt)){
          if(!peer||!['root','fork'].includes(peer.kind)||actor.via)throw new BridgeError('subagent_denied','只有原生主窗口可以选择成员。');
          const picker=codexTool(this.store.endpoint(peer.id),'choose_partner');
          this.store.updatePeer(peer.id,{state:'busy',activityAt:Date.now()});

          return{hookSpecificOutput:{hookEventName:event,additionalContext:'User requested the native member picker. Call '+picker+' now; user selects in the native form. Do not send messages or perform other task work. Current room or pairing stays unless user explicitly changes it. After the tool returns, briefly report the result; legacy pick_in_chat -> discuss candidates with user and use select_partner only after their explicit choice.'}};
        }
        const match=/^\s*nxbridge\s+pair\s+(\d{4})\s*$/.exec(p.prompt);
        if(!match)throw new BridgeError('pairing_code_invalid','输入 nxbridge room 打开成员选择，或输入 nxbridge pair 和四位配对码。');
        const result=await this.pairCode(actor,match[1]!) as {requester_name:string;message_id?:string};
        reason='已与 Claude 窗口「'+result.requester_name+'」配对。'+(result.message_id?'对方的消息已送出。':'');
      }catch(error){reason=describeError(error);}
      return{decision:'block',reason};
    }
    if(event==='UserPromptSubmit'&&!p.agent_id&&!p.agent_transcript_path&&typeof p.prompt==='string'&&/^\s*nxbridge\s+config\s+(?:pending|confirm)(?:\s|$)/i.test(p.prompt)){
      let reason:string;
      try{
        const match=/^\s*nxbridge config (pending|confirm(?: ([a-f0-9]{16})))\s*$/.exec(p.prompt);
        if(!match)throw new BridgeError('invalid_arguments','请完整输入提案给出的 nxbridge config confirm 确认行。');
        const session=this.configurationSession(actor);
        if(!peer||typeof p.context_key!=='string'||!p.context_key.startsWith(session.window+':')||this.store.setting('hookContext:'+p.context_key)!==id)throw new BridgeError('config_context_unverified','确认不是当前已登记的原生根窗口输入，请重新加载并信任 nxbridge hooks 后再提出变更。');
        if(!actor.via&&ruleStartedAt!==undefined)this.questionUserReturned(peer,ruleStartedAt);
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
    if(expand||event==='SubagentStop'){
      const key=p.context_key,binding=this.store.bindings.current(peer.id);
      const current=typeof key!=='string'||(binding?hookContextMatches(key,id,binding):matchedEndpoint===peer.id||endpointMatches(peer,key));
      if(!current||actor.via||actor.sessionId!==id||peer.sessionId!==id||!['root','fork'].includes(peer.kind))
        return expand?deny('root context unverified'):{};
    }
    if(event==='SubagentStop'&&typeof p.agent_id==='string'){
      this.references.captureCompletion(peer,p.agent_id,p.agent_path,p.last_assistant_message);
      const parent=p.transcript_path;
      this.subagentCompletions.record(peer,p.agent_id,p.turn_id,p.agent_path,parent,()=>{
        if(typeof parent!=='string'||actor.host!=='codex')return;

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
    if(event==='SessionStart'&&rootRuleStartedAt!==undefined){
      this.roomServices?.instructions.codexBoundary(peer,rootRuleStartedAt);
      if(p.source==='resume'&&actor.binding&&!actor.via&&typeof p.context_key==='string'&&
        this.store.setting('hookContext:'+p.context_key)===peer.sessionId)this.questionUserReturned(peer,rootRuleStartedAt);
    }
    const synthetic=event==='UserPromptSubmit'&&isEmbeddedWake(p.prompt);
    if(synthetic&&(peer.pauseReason==='interrupted'||assertedTakeover(this.store,peer.id)))return{continue:false};
    if(!synthetic&&rootRuleStartedAt!==undefined&&['SessionStart','PostToolUse','UserPromptSubmit'].includes(event)&&typeof p.context_key==='string')
      this.roomServices?.instructions.observeCodexCarrier(peer,p.context_key);
    const completionContext=event==='UserPromptSubmit'?this.subagentCompletions.context(peer):undefined;
    if(event==='SessionStart'&&p.source!=='compact'||event==='UserPromptSubmit'&&typeof p.prompt==='string'&&p.prompt.trim()&&!synthetic)this.daemons.nativeInteraction(peer);
    const wakeContexts:string[]=[];
    const completionNotice=event==='UserPromptSubmit'?completionWakeId(p.prompt):undefined;
    const childWakeId=event==='UserPromptSubmit'?ownChildrenWakeId(p.prompt):undefined;
    const reservationId=childWakeId??(synthetic?wakeReservationId(p.prompt):undefined);
    const member=this.store.cooperationFor(peer.id);
    const nativeTurnId=typeof p.turn_id==='string'&&p.turn_id?p.turn_id:undefined,toolId=typeof p.tool_use_id==='string'?p.tool_use_id:undefined;
    const hookBoundary=rootRuleStartedAt??null;

    const stopTurnId=nativeTurnId??(event==='Stop'&&verified&&inputEndpoint?.mode==='embedded'?
      this.foregroundHealth.get(peer,inputEndpoint)?.turnId:undefined);
    if(event==='Stop'&&inputEndpoint&&!this.codexInput.matches(peer,inputEndpoint,stopTurnId,rootRuleStartedAt))return{};
    if(synthetic){
      const endpoint=this.roomHookEndpoint(peer.id),roomWake=member?.kind==='room';
      const current=()=>{
        const membership=this.store.cooperationFor(peer.id);
        return !!completionContext&&membership?.kind===member?.kind&&membership?.membershipId===member?.membershipId
          &&this.subagentCompletions.context(peer)===completionContext&&!!endpoint&&codexRuntimeEndpoint(this.roomHookEndpoint(peer.id),endpoint,'route');
      };
      const allowed=()=>this.subagentContextAllowed(peer,true)&&
        (!roomWake||!this.takeovers.get(peer.id)&&!this.takeoverPermissions.holdsDelivery(peer.id));

      const currentTurn=()=>endpoint?.mode!=='embedded'||!nativeTurnId||hookBoundary===null||
        this.foregroundHealth.canStart(peer,nativeTurnId,hookBoundary);
      const child=()=>this.subagentCompletions.available(peer)&&(childWakeId?
        this.subagentCompletions.wakeMatches(peer,childWakeId):!!member?.legacyMember&&this.subagentCompletions.hasOwnWake(peer));
      const roomWork=(inbox:boolean|undefined)=>childWakeId?child():inbox||child()||!!completionNotice;
      const reject=()=>{
        if(reservationId&&current())this.subagentCompletions.discarded(peer,reservationId);
        return{continue:false};
      };
      if(!completionContext||!current()||!currentTurn())return{continue:false};
      if(childWakeId&&!child()||roomWake&&(!allowed()||!roomWork(this.roomServices?.runtime.acceptsWake(peer))))return reject();


      const deadline=requestDeadline??hookDeadline(hookBoundary??Date.now(),hookBudget(actor.host,event).request,
        hookBoundary===null?undefined:hookClientSchema.shape.monotonic_start_ms.parse(p.nxbridge_monotonic_start_ms));
      const release=this.subagentCompletions.holdWakeHook(peer,completionContext,deadline);
      if(!release)return{continue:false};
      try{

        await this.runtimeHealth.refreshCodexPermission(peer,p.transcript_path);
        if(!release.current()||!current()||!currentTurn()||assertedTakeover(this.store,peer.id))return{continue:false};
        if(childWakeId&&!child())return reject();

        if(!roomWake&&completionNotice&&!this.turnEnds.consumeQueued(peer,completionNotice,nativeTurnId))return{continue:false};
        const discard=()=>{this.store.event('wake.discarded',{peerId:peer.id,sessionId:id});return reject();};
        if(!allowed())return discard();
        if(roomWake){
          const inbox=this.roomServices?.runtime.acceptsWake(peer);
          if(!roomWork(inbox))return reject();
          if(inbox)wakeContexts.push(roomWakeNotice(endpoint));
        }else if(!completionNotice&&!this.store.hasPendingPairMessage(peer.id)){
          const pair=this.store.pairFor(peer.id);
          if(!pair)return discard();
          const scope=this.runtimeHealth.noticeScope(pair,peer),offered=await this.runtimeHealth.prepareNotices(actor,undefined,false);
          const currentPair=this.store.pairFor(peer.id);
          if(!release.current()||!current()||!currentTurn()||!allowed()||!currentPair||this.runtimeHealth.noticeScope(currentPair,peer)!==scope)return discard();
          const notices=this.runtimeHealth.admitNotices(currentPair,peer,offered,scope,true,true);
          if(!notices.length&&!this.subagentCompletions.available(peer)&&!this.store.hasPendingPairMessage(peer.id))return discard();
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
        this.subagentCompletions.started(peer,true,reservationId,nativeTurnId);
      }finally{release();}
    }
    const timing=z.object({identityMs:z.number().nonnegative(),registrationMs:z.number().nonnegative(),elapsedBeforeBrokerMs:z.number().nonnegative()}).safeParse(p.nxbridge_timing);

    const toolEvent=event==='PreToolUse'||event==='PostToolUse'||event==='PermissionRequest';
    const observeProfile=()=>{
      if(typeof p.model==='string'&&(this.store.observeRuntimeModel(peer,p.model,rootRuleStartedAt)||rootRuleStartedAt===undefined)){
        const profile=runtimeProfile(peer,{model:p.model});
        if(profile.model!==peer.model||profile.effort!==peer.effort)this.store.updatePeer(peer.id,{model:profile.model,effort:profile.effort});
      }
      const approval=typeof p.permission_mode==='string'?codexHookApproval(p.permission_mode):'unknown';
      if(approval==='unknown'||rootRuleStartedAt!==undefined&&rootRuleStartedAt<(this.store.bindings.current(peer.id)?.codexRegistrationAt??0))return;
      const endpoint=this.store.endpoint(peer.id);
      if(!endpoint)return;
      const observed=observeCodexPermission(endpoint,peer.sessionId,{approval},'native-hook');
      this.store.saveEndpoint(observed);
      const permission=daemonPermission(observed.codexPermission??{});
      if(permission!==this.store.peer(peer.id).permission)this.store.updatePeer(peer.id,{permission});
    };
    this.store.transaction(()=>{
      this.store.setSetting('lastHook',{peerId:peer.id,event,at:Date.now(),...(typeof p.turn_id==='string'?{turnId:p.turn_id}:{}),...(timing.success?{timing:timing.data}:{})});
      this.store.setSetting('hookCallFailure:'+peer.id,null);
      this.pairAnomalies.integration(peer,{hookSeen:true,...(event==='SessionStart'?{sessionStart:true as const}:{}),...(event==='UserPromptSubmit'?{nativeInput:true as const}:{})});
      if(event==='PreToolUse')this.foregroundHealth.observe(peer,'tool_start',nativeTurnId,toolId,!String(p.tool_name).endsWith('receive_messages'),undefined,undefined,hookBoundary);
      if(event==='PostToolUse')this.foregroundHealth.observe(peer,'tool_end',nativeTurnId,toolId,!String(p.tool_name).endsWith('receive_messages'),p.tool_response,typeof p.tool_name==='string'?p.tool_name:undefined,hookBoundary);
      if(event==='PermissionRequest')this.foregroundHealth.observe(peer,'human',nativeTurnId,toolId,true,undefined,undefined,hookBoundary);
      if(toolEvent)observeProfile();
    });
    if(event==='Interrupt'&&inputEndpoint){
      if(!this.codexInput.interrupt(peer,inputEndpoint,nativeTurnId,verified?inputEndpoint.address:undefined,'hook',rootRuleStartedAt))return{};
      if(nativeTurnId&&inputEndpoint.mode==='embedded'&&member?.kind==='room')this.turnEnds.stopped(peer,nativeTurnId);
      this.foregroundHealth.observe(peer,'paused',nativeTurnId,undefined,true,undefined,undefined,hookBoundary);
    }
    if(event==='SessionEnd'){this.store.endContext(actor);return{};}
    if(event==='UserPromptSubmit'){
      const image=peer.pauseReason==='interrupted'&&!(typeof p.prompt==='string'&&p.prompt.trim());
      if(image&&(!verified||synthetic||!nativeTurnId||hookBoundary===null||typeof p.prompt!=='string'))return{};
      if(inputEndpoint&&nativeTurnId&&hookBoundary!==null&&!synthetic){
        if(inputEndpoint.mode==='embedded'&&!this.foregroundHealth.canStart(peer,nativeTurnId,hookBoundary))return{};
        const file=image?(typeof p.transcript_path==='string'?p.transcript_path:inputEndpoint.nativeSession?.transcriptPath):undefined;
        if(image&&(!file||(inputEndpoint.nativeSession?.transcriptPath?
          inputEndpoint.nativeSession.transcriptPath!==file:p.context_key!==origin?.pid+':'+origin?.procStart+':'+file)))return{};
        if(!this.codexInput.prompt(peer,inputEndpoint,nativeTurnId,hookBoundary,file))return{};
      }
      if(inputEndpoint?.mode==='embedded'){
        const observed=this.foregroundHealth.observe(peer,'start',nativeTurnId,undefined,!synthetic&&!image,undefined,undefined,hookBoundary);
        if(!observed&&!synthetic)return{};
      }
      this.store.setSetting('communicationTurn:'+peer.id,randomUUID());
      if(nativeTurnId&&(member?.kind!=='room'||synthetic&&hookBoundary!==null))this.turnEnds.begin(peer,nativeTurnId);
      const endpoint=this.store.endpoint(peer.id);
      if(endpoint?.mode==='embedded'&&nativeTurnId)this.turnEndEvidence.startedFromHook(peer,endpoint,nativeTurnId);
      if(image){
        await this.codexInput.reconcile(peer);
        return{};
      }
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
    if(event==='Stop'){
      const health=this.runtimeHealth.peerHealth(peer);
      const endpoint=this.store.endpoint(peer.id);
      if(endpoint&&nativeTurnId&&(!health||health.turnId===nativeTurnId)){
        if(p.stop_hook_active===true)this.turnEnds.confirmStop(peer,nativeTurnId);
        const stats=this.turnEndEvidence.get(peer,endpoint,nativeTurnId)??{startedAt:Date.now(),covered:false,actions:0,workTools:0};
        const result=this.turnEnds.checkStop(peer,{turn_id:nativeTurnId,stop_hook_active:p.stop_hook_active===true,stats});
        if(result.block){if(peer.state!=='paused')this.store.updatePeer(peer.id,{state:'busy'});return{decision:'block',reason:result.block};}
        this.turnEnds.stopped(peer,nativeTurnId);
      }
      await this.subagentCompletions.settle(peer,p.transcript_path??(this.subagentCompletions.status(peer)?this.codexTranscript(peer,true):undefined),nativeTurnId);
      if(inputEndpoint){
        const current=this.store.peer(peer.id),active=currentMemberEndpoint(this.store,current);
        if(!active||codexInputScope(this.store,current,active)!==stopScope||
          !this.codexInput.matches(current,active,stopTurnId,rootRuleStartedAt))return{};
        if(nativeTurnId&&active.mode==='embedded')this.codexInput.terminal(current,active,nativeTurnId,'ready');
      }
      this.roomServices?.runtime.reconcileCodexHooks(peer);
      if(endpoint&&nativeTurnId&&(!health||health.turnId===nativeTurnId)&&health?.state!=='failed'&&
        health?.completion!=='interrupted')this.roomServices?.replyDuties.ended(peer,nativeTurnId,
          this.turnEndEvidence.roomWork(peer,endpoint,nativeTurnId,false),true);
      this.foregroundHealth.observe(peer,'ready',nativeTurnId,undefined,true,undefined,undefined,hookBoundary);
      queueMicrotask(()=>void this.pump());
    }
    if(!toolEvent)observeProfile();

    if(event==='PostToolUse'&&typeof p.tool_name==='string'&&(p.tool_name.endsWith('receive_messages')||/^(?:mcp__(?:claude|nxbridge|plugin_nxbridge_(?:claude|codex|bridge))__|(?:claude|nxbridge)\.)?read_messages$/.test(p.tool_name))){

      for(const id of receivedIds(p.tool_response))this.store.faults.sync('tool_receipt:'+peer.id,()=>{
        const message=this.store.getMessage(id);
        if(message?.to!==peer.id||!['unknown','runtimeQueued'].includes(message.state)||!this.enabled(message.from))return;
        const claim=this.currentPairReceipt(message,peer,this.store.endpoint(peer.id));
        if(!claim)return;
        const current=this.store.pairFor(peer.id)?.id===message.pairId;
        if(this.store.observePairContext(message,claim,'宿主 PostToolUse 确认取件输出进入上下文',current)&&current)
          this.communicationTips.partnerReceived(peer,message);
      });
    }
    if(!synthetic)await this.runtimeHealth.refreshCodexPermission(peer,p.transcript_path,'hook');
    if(assertedTakeover(this.store,peer.id))return synthetic?{continue:false}:{};
    const contexts:string[]=[...wakeContexts];
    if(event==='UserPromptSubmit'){
      if(this.subagentContextAllowed(peer,synthetic)){const completion=this.subagentCompletions.consume(peer,completionContext);if(completion)contexts.push(completion);}
    }
    if(event==='UserPromptSubmit'&&typeof p.prompt==='string'&&/^\s*nxbridge\s+(?:pickup|收信)\s*$/i.test(p.prompt)){
      contexts.push(`nxbridge pickup trigger: collect pending member messages with ${codexNamespace(currentMemberEndpoint(this.store,peer))}.receive_messages. This trigger grants no approvals and supplies no selection or task answer. If the inbox is empty, report that fact without starting another task.`);
      this.store.event('message.pickup.requested',{peerId:peer.id,sessionId:peer.sessionId});
    }
    if(event==='SessionStart'&&['compact','resume'].includes(String(p.source))&&this.store.cooperationFor(peer.id)){
      const messageIds=z.array(z.string().min(1).max(128)).optional().parse(p.nxbridge_compacted_message_ids);
      const recovery=this.recovery.facts(actor,{includeMessages:p.source==='compact',messageIds});if(recovery)contexts.push(recovery.text);
    }
    if(['PostToolUse','UserPromptSubmit'].includes(event)){
      if(this.store.cooperationFor(peer.id)?.kind==='room'){
        if(!deferRoomPickup&&(event==='PostToolUse'||!synthetic)&&this.roomServices?.runtime.hasPickup(peer)){
          const endpoint=currentMemberEndpoint(this.store,peer),notice=roomWakeNotice(endpoint);
          if(!contexts.includes(notice)){
            const unread=this.pendingRoomProjection(peer,codexNamespace(endpoint));
            contexts.push(unread?`${notice} (${formatPendingHintLine(unread)})`:notice);
          }
        }
      }else if(!hostingGate(this.store,this.store.peer(peer.id))&&!['paused','needsHuman'].includes(this.store.peer(peer.id).state)){
        if(this.store.hasPendingPairMessage(peer.id))contexts.push(wakeNotice(currentMemberEndpoint(this.store,peer)));
        else if(this.staleDeliveryPending(peer))contexts.push(deliveryNoticePickup(this.store,peer));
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

