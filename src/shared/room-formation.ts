import type {Host,ModelProfile,Peer} from '../types.js';

export type RoomFormationStatus='pending'|'queued'|'blocked'|'committed'|'cancelled'|'expired';
export type RoomFormationSlotMode='self'|'choose'|'auto_create'|'unavailable';
export type RoomFormationCandidateKind='attach'|'restore'|'new';
export type RoomFormationActivation='live'|'starting'|'queued'|'unavailable';
export type RoomFormationProfiles=Partial<Record<Host,ModelProfile>>;

export function codexRuleSessionStartText(resumeCommand?:string):{zh:string;en:string}{
  return{
    zh:'这个 Codex 窗口要先载入新的协作规则，才能组房间或加入房间；这个版本的 Codex 没法在会话中途确认规则已送到。请退出这个窗口，'+
      (resumeCommand?`再运行 ${resumeCommand} 恢复原会话（会话记录都保留）。`:'再用原会话 ID 恢复原会话（codex resume <会话 ID>），会话记录都保留。'),
    en:'This Codex window must load the new collaboration rules before it can form or join a room; this Codex version cannot confirm rule delivery mid-session. Exit the window, then '+
      (resumeCommand?`run ${resumeCommand} to resume the same session (history kept).`:'use the original session ID (codex resume <session ID>) to resume the same session (history kept).'),
  };
}

export const formationRuleReasons:Readonly<Record<string,{zh:string;en:string}>>={
  rules_carrier_unsupported:{zh:'请升级 Claude，当前版本无法接收协作规则',en:'the current Claude version cannot receive the collaboration rules; upgrade Claude'},
  rules_delivery_unverified:{zh:'还没确认这个对话已收到协作规则',en:'delivery of the rules has not been verified in the native session'},
  rules_session_unverified:{zh:'尚未确认收到协作规则，当前没有可以自动完成的路径',en:'rule adoption has no verified automatic completion path'},
  rules_codex_session_start_required:codexRuleSessionStartText(),
  rules_restart_incomplete:{zh:'尚未核实原 Codex 会话的重启结果',en:'the original Codex session restart is unverified'},
  rules_refresh_unavailable:{zh:'当前无法自动刷新 Codex 会话',en:'automatic Codex refresh is currently unavailable'},
  rules_hook_trust_required:{zh:'需要在 Codex 确认信任 nxbridge 的规则 hook',en:'the user needs to trust the nxbridge rules hook in Codex'},
};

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
  reason_member?:string;
  status_text?:{zh:string;en:string};
  slots:RoomFormationSlot[];
  receipt?:RoomFormationReceipt;
  draft_pending?:true;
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

export type RoomFormationCommit=RoomFormationReceipt|RoomFormationPlan;
