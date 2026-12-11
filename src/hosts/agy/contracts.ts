import type { Endpoint, ModelProfile, Peer, PermissionClass } from '../../types.js';
import type {OwnedIdentity} from '../../process/process-stop.js';
import type {ImageAdmissionRejection} from '../../shared/image-admission.js';
import type {NativeFormValue,NativePermissionOption,NativeUserDecision,NativeUserRequestContent} from '../../shared/native-user.js';
import type {AgyProviderError} from './stdio.js';

export interface AgyMemberScope {
  roomId: string;
  memberId: string;
  membershipId: string;
}

export interface AgyRoute extends AgyMemberScope {
  generation: string;
  sessionId: string;
}

export interface AgyCapabilities {
  protocolVersion: 1;
  agentVersion?: string;
  images: boolean;
  loadSession: boolean;
  resumeSession: boolean;
  closeSession: boolean;
}

export interface AgyStdioMcpServer {
  name: string;
  command: string;
  args: readonly string[];
  env: readonly {name: string; value: string}[];
}


export interface AgyOpenInput {
  scope: AgyMemberScope;
  intent: 'create' | 'resume';
  expectedSessionId?: string;
  restoreFrom?: AgyRoute;
  cwd: string;
  executable: string;
  prefix?:readonly string[];
  customLaunch?:boolean;

  expectedNativeImage?:string;
  env?: NodeJS.ProcessEnv;
  extraEnv?: Readonly<Record<string, string>>;
  addDirs?: readonly string[];
  mcpServers?: readonly AgyStdioMcpServer[];

  authorize?: () => void;
  beforeCreate?: () => void;
  signal?:AbortSignal;
}

export type AgyReadyState = 'ready' | 'busy' | 'waiting_user' | 'held' | 'offline';
export interface AgyTurnProgress {
  readonly kind:'submitted'|'thinking'|'tool'|'response';

  readonly at:number;
}
export type AgyRecoveryBlock='agy_recovery_close_unverified'|'agy_recovery_close_unsupported'|'agy_recovery_already_used'
  |'agy_recovery_active_tools'|'agy_recovery_config_unverified';
export type AgyHeldRecovery='available'|Exclude<AgyRecoveryBlock,'agy_recovery_close_unverified'>;

export interface AgyTranscriptRoot {
  readonly rawRoot: string;
  readonly realRoot: string;
  readonly dev?: bigint;
  readonly ino?: bigint;
}

export interface AgyOpenResult {
  route: AgyRoute;
  capabilities: AgyCapabilities;
  state: AgyReadyState;
  permission: PermissionClass;

  configuredBaseUrl?: string | null;

  transcriptRoot?: AgyTranscriptRoot;
}

export type AgyPromptContent =
  | {type: 'text'; text: string}
  | {type: 'image'; mimeType: string; data: string};

export interface AgyPromptOrigin {
  messageId: string;
  senderMemberId: string;
  senderSessionId: string;
}

export type AgyStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export type AgyPromptReceipt =
  | {state: 'submitted'}
  | {state: 'not_submitted'; code: string}
  | {state: 'not_processed'; code: string}
  | {state: 'observed'; stopReason: AgyStopReason; producedOutput?:boolean}
  | {state: 'unknown'; code: string; producedOutput?:boolean; providerError?:AgyProviderError; imageRejection?: ImageAdmissionRejection; recoveryPossible?:true; retryReady?:true};

interface AgyPromptWork {
  content: readonly AgyPromptContent[];
  contextRecovery?: true;

  beforeSubmit: () => boolean | Promise<boolean>;

  receipt: (receipt: AgyPromptReceipt) => void | Promise<void>;
}
export type AgyPromptInput=AgyPromptWork&({origin:AgyPromptOrigin;noticeOnly?:never}|{noticeOnly:true;origin?:never});

export type AgyPermissionOption=NativePermissionOption;

interface AgyNativeRequestScope {
  route: AgyRoute;
  requestKey: string;
  origin: AgyPromptOrigin | null;
}

export type AgyNativeRequest=AgyNativeRequestScope&NativeUserRequestContent;
export type AgyFormValue=NativeFormValue;
export type AgyNativeDecision=NativeUserDecision;

export type AgyNativeReplyReceipt =
  | {state: 'submitted'}
  | {state: 'unknown'; code: string};

export interface AgyNativeReplyInput {
  decision: AgyNativeDecision;
  beforeSubmit: () => boolean | Promise<boolean>;
  receipt: (receipt: AgyNativeReplyReceipt) => void | Promise<void>;
}

export interface AgyRuntimeEvents {
  stateChanged?(route: AgyRoute, state: AgyReadyState): void;
  profileObserved?(route:AgyRoute,profile:ModelProfile):void;
  nativeRequest?(request: AgyNativeRequest): void | Promise<void>;
  nativeRequestClosed?(route: AgyRoute, requestKey: string, reason: 'completed' | 'disconnected' | 'cancelled'): void;
  diagnostic?(message: string): void;
}

export interface AgyOwnedProcess extends OwnedIdentity {
  contained?: boolean;
  executable?: string;
  customLaunch?:boolean;
  expectedNativeImage?:string;
  pinnedAcpHost?:AgyAcpHostIdentity;
}

export interface AgyAcpHostIdentity {readonly pid:number;readonly startedAt:string;readonly image:string}

export interface AgyHostOps {
  openOwned(input: AgyOpenInput): Promise<AgyOpenResult>;

  activateOwned(route:AgyRoute):void;
  sendOwned(route: AgyRoute, input: AgyPromptInput): Promise<AgyPromptReceipt>;

  promptInProgress?(route: AgyRoute, originMessageId?: string): boolean;

  turnProgress(route:AgyRoute):AgyTurnProgress|undefined;
  compactIdle(route: AgyRoute, authorize: () => boolean): Promise<AgyPromptReceipt | undefined>;
  contextRecoveryNeeded(route: AgyRoute): true | undefined;
  answerNative(route: AgyRoute, requestKey: string, input: AgyNativeReplyInput): Promise<AgyNativeReplyReceipt>;
  cancelOwned(route: AgyRoute): Promise<void>;
  closeOwned(route: AgyRoute): Promise<void>;
  heldRecovery(route:AgyRoute):AgyHeldRecovery|undefined;
  recoverHeld(route:AgyRoute,authorize:()=>void):Promise<boolean>;
  disconnectOwned(route: AgyRoute): Promise<void>;

  reconnectReady?(route:AgyRoute):boolean;

  rearmOwned?(scope:AgyMemberScope,authorize:()=>void,expectedSessionId?:string):Promise<boolean>;
  ownedSession(scope:AgyMemberScope):string|undefined;
  ownedTranscriptRoot?(scope:AgyMemberScope):AgyTranscriptRoot|undefined;
  ownedProcess(route:AgyRoute):AgyOwnedProcess|undefined;
  previousProcessState(scope:AgyMemberScope):Promise<'none'|'alive'|'dead'|'unknown'>;
  modelProfile(peer: Peer): ModelProfile;
  setProfile(peer: Peer, endpoint: Endpoint, profile: ModelProfile, guard: () => void): Promise<ModelProfile>;
}
