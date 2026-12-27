import type { Endpoint, ModelProfile, Peer, PermissionClass } from '../../types.js';
import type {OwnedIdentity} from '../../process/process-stop.js';
import type {ImageAdmissionRejection} from '../../shared/image-admission.js';
import type {NativeFormValue,NativePermissionOption,NativeUserDecision,NativeUserRequestContent} from '../../shared/native-user.js';
import type {AgyProviderError} from './stdio.js';
import type {AgyRuntimeRecord} from './runtime-record.js';
import type {AgyCustodyPort,AgyCustodySnapshot,AgyReattachOptions} from './custody.js';
export type {AgyCustodyPort,AgyCustodySnapshot,AgyReattachOptions,AgyCustodyPrompt,AgyCustodyRequest} from './custody.js';

export interface AgyMemberScope {
  roomId: string;
  memberId: string;
  membershipId: string;
}

export interface AgyRoute extends AgyMemberScope {
  generation: string;
  sessionId: string;
}


export interface AgyClosedRoute extends AgyRoute {
  ownerMode?: 'acp' | 'foreground';
  process?: OwnedIdentity;
  bindingEpoch?: string;
}


export interface AgyStopCommand {
  holder:OwnedIdentity;
  lease:number;
  id:number;
}
export interface AgyStopSubmission {command?:AgyStopCommand}
export type AgyStoppingRoute=AgyClosedRoute&AgyStopSubmission;

export interface AgyOpeningHolder extends AgyMemberScope {
  generation:string;
  process:OwnedIdentity;
}
export interface AgyOpeningReceipt extends AgyOpeningHolder {sessionId:string}

export interface AgyWindow {
  window_gate?:boolean;
  gated:true;
  peer:Peer;
  leaseId:string;
  configHome:string;
  launchKey:string;

  nativeImage?:string;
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

  args?:readonly string[];
  launchKey?:string;

  matchesLegacyKey?:(saved:string)=>boolean;
  customLaunch?:boolean;

  expectedNativeImage?:string;
  env?: NodeJS.ProcessEnv;
  configureEnvironment?:(base:NodeJS.ProcessEnv)=>NodeJS.ProcessEnv;
  extraEnv?: Readonly<Record<string, string>>;
  addDirs?: readonly string[];
  mcpServers?: readonly AgyStdioMcpServer[];

  authorize?: () => void;

  resumeRejected?: (original:AgyRuntimeRecord) => void;

  authorizeForegroundResume?: (record:AgyRuntimeRecord) => (()=>void)|undefined;

  authorizeEmptyRetry?: (previousGeneration:string) => void;

  prepareCreate?: (previousGeneration:string,generation:string) => void;
  beforeCreate?: (generation:string) => void;

  stageReceipt?: (receipt:AgyOpeningReceipt) => () => void;

  recreate?:AgyOpeningHolder;
  consumeRecreation?:()=>void;
  signal?:AbortSignal;
}

export type AgyReadyState = 'ready' | 'busy' | 'waiting_user' | 'held' | 'offline';
export interface AgyTurnProgress {
  readonly kind:'submitted'|'thinking'|'tool'|'response';

  readonly at:number;
}
export type AgyRecoveryBlock='agy_recovery_close_unverified'|'agy_recovery_close_unsupported'|'agy_recovery_already_used'
  |'agy_recovery_active_tools'|'agy_recovery_config_unverified';
export type AgyHeldRecovery='available'|AgyRecoveryBlock;

export interface AgyTranscriptRoot {
  readonly rawRoot: string;
  readonly realRoot: string;
  readonly dev?: bigint;
  readonly ino?: bigint;
  readonly birthtimeNs?: bigint;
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
  | {state: 'observed'; stopReason: AgyStopReason; producedOutput?:boolean; modelResponse?:true}
  | {state: 'unknown'; code: string; producedOutput?:boolean; providerError?:AgyProviderError; imageRejection?: ImageAdmissionRejection; recoveryPossible?:true; retryReady?:true};

interface AgyPromptWork {
  content: readonly AgyPromptContent[];
  contextRecovery?: true;

  beforeSubmit: (commandId?:number) => boolean | Promise<boolean>;

  receipt: (receipt: AgyPromptReceipt) => void | Promise<void>;
}
export type AgyPromptInput=AgyPromptWork&({origin:AgyPromptOrigin;noticeOnly?:never}|{noticeOnly:true;origin?:never});

export type AgyPermissionOption=NativePermissionOption;

interface AgyNativeRequestScope {
  route: AgyRoute;
  requestKey: string;
  requestSeq?:number;
  receivedAt?:number;
  origin: AgyPromptOrigin | null;
}

export type AgyNativeRequest=AgyNativeRequestScope&NativeUserRequestContent;
export type AgyFormValue=NativeFormValue;
export type AgyNativeDecision=NativeUserDecision;

export type AgyNativeReplyReceipt =
  | {state: 'submitted'}
  | {state: 'not_submitted'; code:string}
  | {state: 'unknown'; code: string};

export interface AgyNativeReplyInput {
  decision: AgyNativeDecision;
  beforeSubmit: (commandId?:number) => boolean | Promise<boolean>;
  receipt: (receipt: AgyNativeReplyReceipt) => void | Promise<void>;
}

export interface AgyRuntimeEvents {
  custody?:AgyCustodyPort;
  contextUsage?(route:AgyRoute,tokens:number):void;
  generationClosed?(route:AgyClosedRoute):void;
  toolActivity?(route:AgyRoute):void;
  stateChanged?(route: AgyRoute, state: AgyReadyState): void;

  providerInvalidated?(route:AgyRoute):void;
  profileObserved?(route:AgyRoute,profile:ModelProfile):void;
  profileOptionsObserved?(route:AgyRoute,shape:Record<string,unknown>):void;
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

  checkLoginOwned?(input:AgyOpenInput):Promise<boolean>;

  reattachOwned?(snapshot:AgyCustodySnapshot,options:AgyReattachOptions):Promise<AgyOpenResult|undefined>;
  detachOwned?(scope:AgyMemberScope):void;
  needsReplacement?(route:AgyRoute):boolean;
  retireOwned?(route:AgyRoute,ended?:boolean):Promise<boolean>;

  activateOwned(route:AgyRoute):void;
  sendOwned(route: AgyRoute, input: AgyPromptInput): Promise<AgyPromptReceipt>;

  promptInProgress?(route: AgyRoute, originMessageId?: string): boolean;

  turnProgress(route:AgyRoute):AgyTurnProgress|undefined;
  compactIdle(route: AgyRoute, authorize: () => boolean): Promise<AgyPromptReceipt | undefined>;
  contextRecoveryNeeded(route: AgyRoute): true | undefined;
  answerNative(route: AgyRoute, requestKey: string, input: AgyNativeReplyInput): Promise<AgyNativeReplyReceipt>;
  cancelOwned(route: AgyRoute): Promise<void>;
  closeOwned(route: AgyRoute,options?:{handoff:true;beforeSubmit?:(submission:AgyStopSubmission)=>void}): Promise<void>;

  stopNotReceived?(route:AgyStoppingRoute):Promise<boolean>;
  heldRecovery(route:AgyRoute):AgyHeldRecovery|undefined;
  canRetryHeld?(route:AgyRoute):boolean;
  recoverHeld(route:AgyRoute,authorize:()=>void,extra?:boolean):Promise<boolean>;
  disconnectOwned(route: AgyRoute): Promise<void>;

  reconnectReady?(route:AgyRoute,profileOwner?:()=>void):boolean;
  heldTools?(route:AgyRoute):{count:number;lastAt:number;stale:boolean}|undefined;
  rearmReady?(route:AgyRoute):boolean;
  verifyHeldIdle?(route:AgyRoute,authorize:()=>boolean):Promise<boolean>;

  rearmOwned?(scope:AgyMemberScope,authorize:()=>void,expectedSessionId?:string,emptyGeneration?:string):Promise<boolean>;
  openingGeneration?(scope:AgyMemberScope):string|undefined;
  restoreReceipt?(receipt:AgyOpeningReceipt):void;
  emptyHolder?(scope:AgyMemberScope,closed:boolean):AgyOpeningHolder|undefined;
  closeEmptyHolder?(holder:AgyOpeningHolder):boolean;
  exhaustedOpening?(scope:AgyMemberScope):string|undefined;
  ownedSession(scope:AgyMemberScope):string|undefined;

  ownedExecutable?(scope:AgyMemberScope):string|undefined;
  ownedTranscriptRoot?(scope:AgyMemberScope):AgyTranscriptRoot|undefined;
  ownedProcess(route:AgyRoute):AgyOwnedProcess|undefined;
  previousProcessState(scope:AgyMemberScope):Promise<'none'|'alive'|'dead'|'unknown'>;

  modelProfile(peer: Peer, purpose?:'provider'): ModelProfile;
  setProfile(peer: Peer, endpoint: Endpoint, profile: ModelProfile, guard: () => void): Promise<ModelProfile>;
}
