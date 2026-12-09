import type {Host,ModelProfile,Peer} from '../types.js';

export type RoomFormationStatus='pending'|'committed'|'cancelled'|'expired';
export type RoomFormationSlotMode='self'|'choose'|'auto_create'|'unavailable';
export type RoomFormationCandidateKind='attach'|'restore'|'new';
export type RoomFormationActivation='live'|'starting'|'queued'|'unavailable';
export type RoomFormationProfiles=Partial<Record<Host,ModelProfile>>;

export interface RoomFormationCandidateFacts {
  name:string;
  owner:Peer['owner'];
  model?:string;
  effort?:string|number;
  cwd?:string;
  last_active_at?:number;
  rules_ready?:boolean;
}

export interface RoomFormationCandidate {
  key:string;
  kind:RoomFormationCandidateKind;
  facts:RoomFormationCandidateFacts;
}

export interface RoomFormationSlot {
  slot_id:string;
  host:Host;
  mode:RoomFormationSlotMode;
  reason_code?:string;
  requested_profile?:ModelProfile;
  candidates:RoomFormationCandidate[];
}


export interface RoomFormationPlan {
  plan_id:string;
  version:number;
  expires_at:number;
  status:RoomFormationStatus;
  room_revision?:number;
  reason_code?:string;
  slots:RoomFormationSlot[];
  receipt?:RoomFormationReceipt;
}

export interface RoomFormationPlanRef {
  plan_id:string;
  version:number;
}

export interface RoomFormationLeaseRef {
  plan_id:string;
  lease_id:string;
}


export interface RoomFormationForm extends RoomFormationPlanRef,RoomFormationLeaseRef {
  expires_at:number;
  plan:RoomFormationPlan;
}

export interface RoomFormationChoice extends RoomFormationPlanRef,RoomFormationLeaseRef {
  selections:Record<string,string>;
}


export interface RoomFormationMemberReceipt {
  slot_id?:string;
  member_id?:string;
  name:string;
  host:Host;
  kind:RoomFormationCandidateKind|'self'|'retained';
  activation:RoomFormationActivation;
  reason?:string;
}

export interface RoomFormationReceipt extends RoomFormationPlanRef {
  status:'committed';
  room_id:string;
  members:RoomFormationMemberReceipt[];

  draft_sent:boolean;
  draft_message_id?:string;
}
