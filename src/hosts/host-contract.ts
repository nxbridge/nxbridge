import type { Endpoint, Message, ModelProfile, Peer } from '../types.js';


export interface HostRuntimeProbe {
  state:'reachable'|'blocked'|'unknown'|'starting';
  reasons:string[];
  checked_at:number;
  nativeState?:'alive'|'dead'|'unknown';
  threadConfirmed?:true;
  deliveryIssue?:'claude_inbox_missing'|'codex_socket_target_missing';
}

export type RecommendedProfileField='model'|'effort';
export interface ProfileApplyOptions {optionalRecommendations?:readonly RecommendedProfileField[]}
export type EffectiveModelProfile=Omit<ModelProfile,'serviceTier'>&{requestedModel?:string;serviceTier?:string|null;unavailableRecommendations?:RecommendedProfileField[]};
export type CodexFunctionOutput=string|readonly (
  | {type:'input_text';text:string}
  | {type:'input_image';image_url:string}
)[];
export interface RoomReceiptToken {id:string;anchor:string}


export type DeliveryMessage=Message&{
  roomHeader?:string;
  replyHint?:string;
  roomSystem?:boolean;

  nativeUuid?:string;
  hint?:string;
  notice?:boolean;
  noticeSource?:string;
  beforeSubmit?:(deadline?:number)=>Promise<boolean>;
  senderSnapshot?:()=>Peer;
};

export interface CommonHostOps {
  probe(peer:Peer,endpoint?:Endpoint):Promise<HostRuntimeProbe>;
  setProfile(peer:Peer,endpoint:Endpoint,profile:ModelProfile,guard:()=>void,options?:ProfileApplyOptions):Promise<EffectiveModelProfile>;
  setEnabled(peer:Peer,endpoint:Endpoint|undefined,enabled:boolean,disconnect?:boolean):void;
  modelProfile:(peer:Peer)=>ModelProfile;
  close():void;
}
