export interface UserWindowOrigin {
  peerId:string;
  sessionId:string;
  endpointEpoch:string;
  bindingEpoch?:string;
  membershipId?:string;
}

export interface NativePermissionOption {
  optionId:string;
  name:string;
  kind:'allow_once'|'allow_always'|'reject_once'|'reject_always';
}

export type NativeUserRequestContent=
  | {kind:'permission';toolCall:Readonly<Record<string,unknown>>;options:readonly NativePermissionOption[]}
  | {kind:'form';message:string;requestedSchema:Readonly<Record<string,unknown>>};
export type NativeFormValue=string|number|boolean|readonly string[];
export type NativeUserDecision=
  | {kind:'permission';outcome:'cancelled'}
  | {kind:'permission';outcome:'selected';optionId:string}
  | {kind:'form';action:'decline'|'cancel'}
  | {kind:'form';action:'accept';content:Readonly<Record<string,NativeFormValue>>};
export interface NativeUserInput {
  origin:UserWindowOrigin;
  request:NativeUserRequestContent&{route:{roomId:string;memberId:string;membershipId?:string;generation?:string;sessionId?:string};requestKey?:string;origin?:unknown};
  expiresAt:number;
  signal:AbortSignal;
}
