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
export interface NativeQuestionItem {
  id:string;
  header:string;
  question:string;
  isOther:boolean;
  options?:{label:string;description:string;preview?:string}[];
  multiSelect:boolean;
}

export function supportsQuestionForm(items:readonly NativeQuestionItem[],surface:'claude'|'mcp'):boolean{

  return surface==='claude'?items.every(item=>item.isOther&&!!item.options&&new Set(item.options.map(option=>option.label)).size===item.options.length):
    items.every(item=>!(item.options&&item.isOther)&&!(item.multiSelect&&item.isOther)&&
      !item.options?.some(option=>option.preview!==undefined));
}

export function plainClaudeQuestion(items:readonly NativeQuestionItem[]):boolean{
  return items.length===1&&items[0]!.options?.every(option=>!option.description&&option.preview===undefined)===true;
}

export type NativeUserRequestContent=
  | {kind:'permission';toolCall:Readonly<Record<string,unknown>>;options:readonly NativePermissionOption[]}
  | {kind:'form';message:string;requestedSchema:Readonly<Record<string,unknown>>;questionItems?:readonly NativeQuestionItem[];questionIntro?:string};
export type NativeFormValue=string|number|boolean|readonly string[];
export type NativeUserDecision=
  | {kind:'permission';outcome:'cancelled'}
  | {kind:'permission';outcome:'selected';optionId:string}
  | {kind:'form';action:'decline'}
  | {kind:'form';action:'cancel';unrenderable?:true}
  | {kind:'form';action:'accept';content:Readonly<Record<string,NativeFormValue>>;annotations?:Record<string,unknown>};
export interface NativeUserInput {
  origin:UserWindowOrigin;
  request:NativeUserRequestContent&{route:{roomId:string;memberId:string;membershipId?:string;generation?:string;sessionId?:string};requestKey?:string;origin?:unknown};
  expiresAt:number;
  signal:AbortSignal;
  questionPresentation?:{requestId:string;toolOnly?:true};
}
