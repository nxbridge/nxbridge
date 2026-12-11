import type {Host,PeerState} from '../types.js';
import type {ModelFamily} from './model-family.js';

export type RoomKind='pair'|'room';
export type RoomIntent='message'|'progress'|'close'|'operator';
export type RoomDeliveryState='accepted'|'sending'|'runtimeQueued'|'held'|'contextObserved'|'responded'|'refused'|'expired'|'unknown';
export type RoomDeliveryEligibility='ready'|'deferred'|'cancelled';
export type RoomContentType='text'|'text_images';
export interface RoomAttachment {ref:string}
export interface ImageOrigin {
  originPeerId:string;
  sourceSessionId:string;
  sourceEpoch?:string;
  sourceTurnId:string;
  sourceImageId:string;
}
export interface ImageAsset extends ImageOrigin {
  id:string;
  label:string;
  mimeType:string;
  byteLength:number;
  width:number;
  height:number;
  variant:'original'|'host_prepared';
  createdAt:number;
  expiresAt:number;
}

export interface Room {
  id:string;
  kind:RoomKind;
  paused:boolean;
  archived:boolean;
  createdAt:number;
  archivedAt:number|null;
  revision:number;
}

export interface RoomMember {
  id:string;
  roomId:string;
  peerId:string;
  joinedAt:number;
  leftAt:number|null;
}

export interface RoomMemberFacts {
  model:string|null;
  model_family:ModelFamily;
  user_window:'here'|'background'|'unknown';
  rules_gap?:import('./member-rule-capability.js').MemberRulesGap;
}

export interface RoomMemberView extends RoomMemberFacts {
  member_id:string;
  membership_id:string;
  name:string;
  host:Host;
  state:PeerState;
  enabled:boolean;
  host_enabled?:boolean;
  launch_failure?:{code:string;at?:number};
  health?:{state:string;completion?:string;modelRequest?:{state:string;kind:string;statusCode?:number;blocking?:boolean;at:number}};
  provider_pause?:{kind:string;scope:'member'|'account';windowLabel?:string;resetsAt?:number;resumeAt?:number;
    model?:string;modelGroup?:string;alternativeGroups?:{name:string;remainingPct:number}[];heldCount:number;observedAt?:number};
  turn_failure?:{turnId:string;at:number;error?:string};
  health_issues?:readonly {kind:string;message:string;firstSeenAt?:number}[];
  unavailable_recommendations?:readonly ('model'|'effort')[];
  address:string;
  reply_syntax:string;
}

export interface CooperationMembership {
  id:string;
  kind:RoomKind;
  paused:boolean;
  membershipId:string|null;

  legacyMember?:true;
}

export interface RoomMessage {
  id:string;
  roomId:string;
  senderId:string;
  senderMembershipId:string;
  order:number;
  topicId:string|null;
  intent:RoomIntent;
  broadcast?:boolean;
  body:string;
  contentType:RoomContentType;
  attachments:readonly RoomAttachment[];
  callId:string;
  via:string|null;
  inReplyTo:string|null;
  replySource?:'explicit'|'auto';
  createdAt:number;
}

export interface RoomDeliveryKey {messageId:string;membershipId:string}

export interface RoomDelivery extends RoomDeliveryKey {
  roomId:string;
  peerId:string;
  addressed:boolean;
  replyRequired:boolean;
  repliedAt:number|null;
  replyMessageId:string|null;
  state:RoomDeliveryState;
  eligibility:RoomDeliveryEligibility;
  attempts:number;
  epoch:string|null;
  evidence:string|null;
  error:string|null;
  updatedAt:number;
}

export interface RoomTopic {
  id:string;
  roomId:string;
  createdAt:number;
  lastActivityAt:number;
  closedAt:number|null;
  revision:number;
  nextReleaseAt:number|null;
}

export type RoomReplyPolicy='any'|'named';
export type RoomReplyResolution='answered'|'resolved_without_message'|'withdrawn'|'satisfied_by_peer';
export interface RoomResolution {message_id:string;status:Exclude<RoomReplyResolution,'satisfied_by_peer'>|'already_resolved'|'requester_not_addressed'}
export interface RoomAcceptance {message:RoomMessage;deliveries:RoomDelivery[];reused:boolean;resolutions?:RoomResolution[]}

export interface RoomAddressee {peerId:string;replyRequired:boolean}

export interface RoomSend {
  roomId:string;
  senderId:string;
  callId:string;
  actorScope?:string;
  requestKey?:string;
  body:string;
  contentType?:RoomContentType;
  attachments?:readonly RoomAttachment[];
  intent?:RoomIntent;
  broadcast?:boolean;
  via?:string;
  inReplyTo?:string;
  replySource?:'explicit'|'auto';
  addressees:readonly RoomAddressee[];
  replyPolicy?:RoomReplyPolicy;
  resolves?:readonly string[];
  expectedRevision:number;
  topic?:RoomTopicPlan;
  deferredMembershipIds?:readonly string[];
}

export interface RoomTopicPlan {
  id:string;
  expectedRevision?:number;
  participantMembershipIds?:readonly string[];
  nextReleaseAt?:number|null;
  close?:boolean;
  reopen?:boolean;
}

export interface RoomTopicRelease {
  topicId:string;
  revision:number;
  throughOrder:number;
  membershipIds?:readonly string[];
  nextReleaseAt?:number|null;
}


export function isPassiveRoomCopy({message,delivery}:{
  message:Pick<RoomMessage,'intent'|'broadcast'>;
  delivery:Pick<RoomDelivery,'addressed'|'replyRequired'>;
}):boolean{
  return !delivery.addressed&&!delivery.replyRequired&&
    message.intent!=='operator'&&(!message.broadcast||message.intent==='close');
}


export const PASSIVE_ROOM_COPY_SQL=
  "d.addressed=0 AND d.reply_required=0 AND m.intent<>'operator' AND (m.broadcast=0 OR m.intent='close')";
