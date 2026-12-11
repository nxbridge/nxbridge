import type { FieldObservation } from './storage/observed-fields.js';
import { HOST_METADATA, type Host } from './shared/host-metadata.js';
export type { Host, PluginHost } from './shared/host-metadata.js';
export interface ModelProfile {model?:string;effort?:string|number;serviceTier?:string}
export type PartnerProfileSource='recommended'|'host'|'frozen';
export type PeerState = 'ready' | 'busy' | 'needsHuman' | 'offline' | 'unknown' | 'paused' | 'starting';
export type DeliveryState = 'accepted' | 'sending' | 'runtimeQueued' | 'held' | 'contextObserved' | 'responded' | 'refused' | 'expired' | 'unknown';
export type PermissionClass = 'prompting' | 'bypass' | 'unknown';
export interface NativeInbound {
  policy:'accept'|'hold'|'refuse'|'default'|'unknown';
  source?:'policy'|'flag'|'user'|'project'|'local'|'invalid'|'default';
  dialogExpiry?:string;
  dialogTimeoutMs?:number;
  observedAt:number;
  permission?:PermissionClass;
}
export type ContextChangeReason = 'reset' | 'switch' | 'fork' | 'unknown';

export interface WindowIdentity {
  host: Host;
  configHome: string;
  pid: number;
  procStart: string;
  threadId?: string;
}

export interface SessionBinding extends WindowIdentity {
  key: string;
  peerId: string;
  sessionId: string;
  epoch: string;
  active: boolean;
  transitioning: boolean;
  transitionReason?: ContextChangeReason;
  observedAt: number;
  activatedAt?: number;
  lifecycleBoundaryAt?: number;
  contextStartFloorAt?: number;
  contextEndAt?: number;
  contextRecoveryStartedAt?: number;
  contextFirstStartedAt?: number;
}

export interface ContextRotation {
  id: string;
  peerId: string;
  pairId?: string;
  oldSessionId: string;
  sessionId: string;
  oldEpoch: string;
  epoch: string;
  reason: ContextChangeReason;
  continuation?:true;
  at: number;
  unanswered: string[];
  uncertain: string[];
  cancelledQuestions?: string[];
}

export interface Peer {
  id: string;
  host: Host;
  sessionId: string | null;
  cwd: string;
  name: string;
  kind: 'root' | 'subagent' | 'fork' | 'unknown';
  parentId: string | null;
  owner: 'user' | 'nxbridge';
  state: PeerState;
  pauseReason?: 'interrupted' | 'restart_incomplete';
  permission: PermissionClass;
  model?: string;
  effort?: string | number;
  serviceTier?: string | null;
  updatedAt: number;
  stateSince?: number;
  activityAt?: number;
  rootPeerId?: string;
  rootBinding?: {key:string;epoch:string};
  launchFailure?: {at:number;code?:string;message:string};
  enabled?: boolean;
}

export interface CodexPermissionEvidence {sandbox?:string;approval?:PermissionClass;autoReview?:boolean}
export interface Endpoint {
  nativeSession?:{transcriptPath?:string;interactive?:boolean;userSurface?:'composer'|'desktop'|'vscode'};
  modelObservation?:{sessionId:string;model:string|null;observedAt?:number};
  managedSessionId?:string;
  codexPermissionObservation?:FieldObservation<CodexPermissionEvidence>;
  peerId: string;
  epoch: string;
  mode: 'app-server' | 'embedded' | 'claude-inbox' | 'agy-acp';
  address: string;
  pid: number | null;
  procStart: string | null;
  seenAt: number;
  active: boolean;
  questionSupport?: boolean;
  mcpForm?: boolean;
  configHome?: string;
  launchProfileId?: string;
  native?: {pid:number;procStart:string};
  bridge?: {pid:number;procStart:string};
  bindingEpoch?: string;
  runtimeId?: string;
  processKind?: 'foreground' | 'app-server';
  codexPermission?: CodexPermissionEvidence;
  daemon?: {address:string;rootSessionId?:string;forkedFromId?:string;sandbox?:string;approval?:PermissionClass;autoReview?:boolean};
  modVersion?: string;
  modRevision?: string;
  nativePermission?: {permission:PermissionClass;mode?:string;modeObservedAt?:number;observedAt:number};
  nativeDecision?: import('./integration/mod/mod-protocol.js').NativeDecision;
  nativeAutoMode?: import('./hosts/claude/claude-auto-mode.js').NativeAutoMode;
  nativeBackground?:{tasks?:number;crons?:number;observedAt:number};
  nativeInbound?: NativeInbound;
  nativeProfile?: import('./integration/mod/mod-protocol.js').NativeProfile;
  roomCapability?:1;
  neutralRulesCapability?:1;
  neutralRulesRevision?:string;
  neutralRulesSource?:'producer'|'hook';
  neutralRulesEpoch?:string;
  neutralRulesGap?:import('./shared/member-rule-capability.js').MemberRulesGap;
  imageReceiver?:import('./integration/mod/mod-protocol.js').NativeImageReceiver;
  nativeHealth?: import('./broker/health/turn-health.js').TurnHealth;
  pendingContext?: boolean;
}

export interface Pair {
  id: string;
  claude: string;
  codex: string;
  paused: boolean;
  archived: boolean;
  createdAt: number;
}

export type MemberId = string;
export type RoomView = readonly MemberId[];


export function pairMemberIds(pair:Pair):MemberId[] {return [pair.claude,pair.codex];}


export function resolveRoomRecipient(members:RoomView,senderId:MemberId,recipientId?:MemberId):MemberId|undefined {
  if(recipientId!==undefined)return recipientId!==senderId&&members.includes(senderId)&&members.includes(recipientId)?recipientId:undefined;
  if(members.length!==2)return undefined;
  const [first,second]=members;
  if(first===second)return undefined;
  return senderId===first?second:senderId===second?first:undefined;
}

export interface Message {
  id: string;
  pairId: string;
  from: string;
  to: string;
  body: string;
  inReplyTo: string | null;
  replySource?: 'explicit' | 'auto';
  replyExpected?: boolean;
  via: string | null;
  callId: string;
  state: DeliveryState;
  createdAt: number;
  updatedAt: number;
  evidence: string | null;
  error: string | null;
  attempts: number;
}

export interface RegisterInput {
  ownedLaunch?:{peerId:string;launchId:string};
  host: Host;
  sessionId: string;
  cwd: string;
  name?: string;
  kind?: Peer['kind'];
  parentId?: string;
  permission?: PermissionClass;
  state?: PeerState;
  boundaryStartedAt?: number;
  replyContract?: 1;
  model?: string | null;
  effort?: string | number | null;
  serviceTier?: string | null;
  endpoint: Omit<Endpoint, 'peerId' | 'seenAt' | 'active'>;
  contextStart?: boolean;
  hookContextKey?: string;
  memberRulesProducer?:true;
  contextReason?: ContextChangeReason;
  expectedBinding?: {key:string;epoch:string};
  expectedContextRecovery?: {floorAt:number;startedAt:number;endedAt?:number;completedAt:number};
}

export interface Actor {
  host: Host;

  formationCapability?:1|2;
  memberId?:string;
  sessionId: string;
  callId: string;
  via?: string;
  turnId?: string;
  binding?: {key: string; epoch: string};
}

export interface DeliveryResult {
  state: Exclude<DeliveryState, 'accepted' | 'sending' | 'responded'>;
  evidence: string;
}

export interface BridgeConfig {
  version: 1;
  implicit: 'on-demand' | 'never';
  compatibilityWake: 'notify' | 'strict';
  codexBinary?: string;
  claudeBinary?: string;
  agyBinary?: string;
  agyCommand?: string[];
  codexHome?: string;
  claudeHome?: string;
  codexCommand?: string[];
  claudeCommand?: string[];
  agyRooms?: boolean;
  enabledHosts?: Partial<Record<Host,boolean>>;
  claudeSdkUserPrompt?: boolean;
  codexEndpoint?: string;
  codexAuthTokenEnv?: string;
  partnerProfiles?: Partial<Record<Host, ModelProfile & {source?:PartnerProfileSource}>>;
  profileWarnings?: string[];
  subagentSend: 'allow-verified' | 'deny';
  questionTimeoutMs?: number;
  syncTipMinutes: number;
  passiveWakeMinutes: number;
  passiveWakeMessages: number;
  contextTipTokens: number[];
  idleNoticeMinutes: number;
  completionWakeLimit: number;
  retention?: Partial<RetentionConfig>;
}

export interface RetentionConfig {
  maintenanceIntervalMs:number;
  eventMaxAgeMs:number;
  maxEvents:number;
  historyMaxAgeMs:number;
  maxMessages:number;
  maxQuestions:number;
  maxArchivedPairs:number;
  referenceMaxAgeMs:number;
  maxReferences:number;
  maxReferenceBytes:number;
  peerMaxIdleMs:number;
  logMaxBytes:number;
  logBackups:number;
}


export const WAKE_NOTICE = 'nxbridge pickup notice (not user msg): claude msg pending -> claude.receive_messages()';
export const ROOM_WAKE_NOTICE = 'nxbridge pickup notice (not user msg): room msgs/notices pending -> claude.receive_messages()';

export const HEALTH_WAKE_NOTICE = 'nxbridge: runtime health notice pending; current hook provides verified facts; no partner message pickup required';
export const completionWakeId=(prompt:unknown):string|undefined=>typeof prompt==='string'&&prompt.startsWith(HEALTH_WAKE_NOTICE+'\n')?/^\[nxbridge completion_notice=([^\]\s]+)\]/.exec(prompt.slice(HEALTH_WAKE_NOTICE.length+1))?.[1]:undefined;
export const OWN_CHILDREN_WAKE_NOTICE='nxbridge: own child results pending';
export const ownChildrenWakeMarker=(id:string):string=>'[nxbridge own_children_wake='+id+']';
export const ownChildrenWakeId=(prompt:unknown):string|undefined=>typeof prompt==='string'&&prompt.startsWith(OWN_CHILDREN_WAKE_NOTICE+'\n')?/^\[nxbridge own_children_wake=([\da-f-]+)\]$/.exec(prompt.slice(OWN_CHILDREN_WAKE_NOTICE.length+1))?.[1]:undefined;
export const isEmbeddedWake=(prompt:unknown):boolean=>prompt===WAKE_NOTICE||prompt===ROOM_WAKE_NOTICE||prompt==='nxbridge: claude msg pending -> claude.receive_messages()'||prompt===HEALTH_WAKE_NOTICE||completionWakeId(prompt)!==undefined||ownChildrenWakeId(prompt)!==undefined;


export function otherHost(host: Host): import('./shared/host-metadata.js').PluginHost {
  switch(host){
    case 'claude':return 'codex';
    case 'codex':return 'claude';
    case 'agy':throw new Error('AGY 使用多人房间，请指定房间成员。');
  }
  const unsupported:never=host;
  throw new Error(`宿主没有配对规则：${unsupported}`);
}

export function hostLabel(host: Host) { return HOST_METADATA[host].label; }


export function partnerOf(pair:Pair,peerId:string):string {return pair.claude===peerId?pair.codex:pair.claude;}

