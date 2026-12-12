import { z } from 'zod';
import type { Store } from '../../storage/store.js';
import {BridgeError,DeliveryError,describeError} from '../../shared/errors.js';
import {type BridgeConfig,type ModelProfile,type Peer} from '../../types.js';
import { captureFrozenProfile, freezesProfile, profileFields, resolveProfileDefaults, type ProfileField, type ProfileSources } from './frozen-profile.js';
import { TAKEOVER_PERMISSION_TOOL_TEXT } from '../recovery/takeover-permission-copy.js';
import { sameServiceTier, serviceTierNotice } from '../../hosts/codex/codex-service-tier.js';
import { hostControlResult } from '../../shared/host-control-error.js';
import type { EffectiveModelProfile,RecommendedProfileField } from '../../hosts/host-contract.js';

export const modelProfileSchema=z.object({model:z.string().trim().min(1).optional(),effort:z.union([z.string().trim().min(1),z.number().finite().nonnegative()]).optional()});
export const modelProfileEffortJson={type:['string','number'],minimum:0};
export const codexProfileSchema=modelProfileSchema.extend({serviceTier:z.string().min(1).optional()});
export const partnerProfileAction=z.enum(['get','set','reset','keep','restore']).default('get');
export const PARTNER_PROFILE_TOOL={name:'partner_profile',description:'view/change model + effort of a background member (target_member_id when several; nxbridge-owned bg only; user windows refused). set: model and/or effort, any value host accepts (no list; strengths/cost: partner skill). never interrupts: busy -> pending, applied at idle. result = effective (host-reported) + requested + status + delivery_held. host rejects -> member keeps current profile; uncertain/mismatch -> delivery held till reconciled or reset. model switch resets its prompt cache -> switch only for real reason. claude native bg: live change unsupported -> set profile when creating a new bg member (claude child mode effort: low/medium/high/xhigh). reset: drop member choice, live profile kept. global defaults: config propose (user confirms). '+TAKEOVER_PERMISSION_TOOL_TEXT,inputSchema:{type:'object' as const,properties:{target_member_id:{type:'string'},action:{type:'string',enum:partnerProfileAction.unwrap().options},change_id:{type:'string'},model:{type:'string'},effort:modelProfileEffortJson},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}};
export interface PartnerProfileIntent {
  requested:ModelProfile;source:'defaults'|'explicit';status:'pending'|'applied'|'failed';
  at:number;sessionId?:string;capture?:boolean;captureEffort?:false;explicitFields?:ProfileField[];sources?:ProfileSources;context?:string;failedAt?:number;blocked?:boolean;resolved?:ModelProfile;error?:{code:string;message:string};warnings?:string[];
  unavailableRecommendations?:RecommendedProfileField[];
  observedModel?:{model:string;sessionId:string;source?:ProfileSources['model']};
}
const key=(peer:Peer)=>'partnerProfile:'+peer.id;
type ProfileObservation={model?:string|null;effort?:string|number|null;serviceTier?:string|null};
export const profileMatches=(wanted:ModelProfile,actual:ProfileObservation)=>profileFields.every(field=>wanted[field]===undefined||(field==='serviceTier'?sameServiceTier(wanted.serviceTier,actual.serviceTier):wanted[field]===actual[field]));

const verificationProfile=(peer:Peer,wanted:ModelProfile)=>peer.host==='codex'?{model:wanted.model,effort:wanted.effort}:wanted;

const retainsVerification=(peer:Peer,intent:PartnerProfileIntent)=>peer.host==='codex'&&intent.requested.serviceTier!==undefined&&intent.context!==undefined;
export const hasProfile=(profile:ModelProfile)=>profileFields.some(field=>profile[field]!==undefined);
const rejected=(code:string)=>['-32600','-32601','-32602','profile_change_unsupported','claude_control_rejected'].includes(code);
const verificationMessage=(peer:Peer)=>`后台搭档实际用的模型或推理强度和所选的不一致，新消息先不发。运行 nxbridge status 核对，或用 nxbridge partner-profile ${peer.host} --reset 清除这个搭档的单独选择。`;
export function profileChangeFailure(error:unknown,submitted:boolean,accepted=false):DeliveryError{
  const failure=error as {code?:unknown;phase?:string;uncertain?:boolean},code=String(failure.code??'profile_change_failed');

  const uncertain=submitted&&(accepted||failure.uncertain===true||failure.phase==='enqueue'||failure.phase!=='prepare'&&!rejected(code));
  return Object.assign(new DeliveryError(code,describeError(error),uncertain),{phase:uncertain?'enqueue':'prepare'});
}


export class PartnerProfiles {
  constructor(private store:Store,private home:string,private config:BridgeConfig){}
  intent(peer:Peer):PartnerProfileIntent|undefined{
    return this.store.setting<PartnerProfileIntent>(key(peer))??undefined;
  }
  warnings():string[]{return this.store.peers().flatMap(peer=>(this.intent(peer)?.warnings??[]).map(warning=>`${peer.id}：${warning}`));}
  requested(peer:Peer):ModelProfile{return this.intent(peer)?.requested??{};}

  effectiveModelSource(peer:Peer):ProfileSources['model']{
    if(!peer.model||!peer.sessionId)return;
    const intent=this.intent(peer),observed=intent?.observedModel;
    if(observed?.sessionId===peer.sessionId&&observed.model===peer.model)return observed.source;

    if(intent?.status==='applied'&&intent.sessionId===peer.sessionId&&(intent.resolved??intent.requested).model===peer.model)
      return intent.sources?.model??(intent.source==='explicit'?'explicit':undefined);
  }

  modelSelectionProtected(peer:Peer):boolean{
    const intent=this.intent(peer),source=intent?.sources?.model??(intent?.source==='explicit'?'explicit':undefined);
    return !!intent?.requested.model&&!!source&&['explicit','config','frozen'].includes(source);
  }
  private rememberObservedModel(peer:Peer,intent:PartnerProfileIntent,model:string):boolean{
    if(!peer.sessionId)return false;
    const expected=intent.resolved??intent.requested,previous=intent.observedModel,unavailable=intent.unavailableRecommendations?.includes('model');
    const source=expected.model===model&&!unavailable?(intent.sources?.model??(intent.source==='explicit'?'explicit':undefined)):
      previous?.model===model&&previous.sessionId===peer.sessionId&&previous.source!==undefined?previous.source:
      intent.source==='defaults'&&(intent.requested.model===undefined||unavailable)?'host':undefined;
    if(previous?.model===model&&previous.sessionId===peer.sessionId&&previous.source===source)return false;
    intent.observedModel={model,sessionId:peer.sessionId,...(source?{source}:{})};return true;
  }

  modelObserved(peer:Peer,model:string|null|undefined):void{
    const intent=this.intent(peer);
    if(intent&&peer.owner==='nxbridge'&&model&&this.rememberObservedModel(peer,intent,model))this.store.setSetting(key(peer),intent);
  }
  launchError(peer:Peer,error:unknown):unknown{
    const intent=this.intent(peer),model=intent?.requested.model;
    if(peer.sessionId||intent?.sources?.model!=='recommended'||!model)return error;
    const failure=error as {code?:unknown;exitCode?:number},native=hostControlResult(error);
    const text=String(native?.code===1?native.stderr:describeError(error)).trim();
    if(peer.host==='codex'&&/service[_ -]?tier/i.test(text))return error;
    const explicit=['model_not_found','model_not_available','model_not_supported'].includes(String(failure.code));
    const nativeRejected=failure.exitCode===1||String(failure.code)==='-32602';
    const reason=text.split(/\r?\n/).find(line=>line.includes(model)&&/\b(?:unknown model|invalid model|unsupported model|model(?:\s+.*?)?\s+(?:is\s+)?(?:not found|not available|not supported|unavailable|does not exist))\b/i.test(line));
    if(!explicit&&!(nativeRejected&&reason))return error;
    const detail=native?native.diagnostic(reason??text):reason??text;
    return new BridgeError('recommended_model_unavailable',`nxbridge 推荐的模型 ${model} 在当前模型服务里用不了（${detail.slice(0,300)}）。可以让 AI 新建时指定别的模型，或在终端运行 ${peer.host==='agy'?'nxbridge config set partners.agy.model <模型名> 改用你指定的模型':`nxbridge config set partners.${peer.host}.profile_source host 改用你自己的配置`}。`);
  }
  context(peer:Peer):string{const endpoint=this.store.endpoint(peer.id);return JSON.stringify([peer.sessionId,endpoint?.epoch,endpoint?.pid,endpoint?.procStart]);}
  clear(peer:Peer):void{this.store.setSetting(key(peer),null);}
  waiting(peer:Peer,error:unknown):void{const intent=this.intent(peer);if(intent)this.store.setSetting(key(peer),{...intent,error:{code:String((error as BridgeError).code??'profile_unverified'),message:describeError(error)}});}
  initialize(peer:Peer):void{
    if(peer.owner!=='nxbridge'||peer.sessionId||this.intent(peer))return;
    const {profile:requested,sources}=resolveProfileDefaults(this.home,this.config,peer.host);
    this.store.setSetting(key(peer),{requested,sources,source:'defaults',status:'pending',...(freezesProfile(this.config,peer.host)?{capture:true}:{}),at:Date.now()} satisfies PartnerProfileIntent);
  }
  set(peer:Peer,profile:ModelProfile,reset=false):void{
    const old=this.intent(peer),changed=profileFields.filter(field=>profile[field]!==undefined);
    const defaults=!peer.sessionId&&(reset||!old)?resolveProfileDefaults(this.home,this.config,peer.host,reset?{}:profile):{profile:reset?{}:old?.requested??{},sources:reset?{}:old?.sources??{}};
    const requested={...defaults.profile,...(reset?{}:profile)},explicitFields=reset?[]:[...new Set([...(old?.explicitFields??[]),...changed])];
    const sources:ProfileSources={...defaults.sources,...Object.fromEntries(explicitFields.map(field=>[field,'explicit']))};
    const observedModel=peer.model&&peer.sessionId?{model:peer.model,sessionId:peer.sessionId,source:this.effectiveModelSource(peer)}:old?.observedModel;
    const retained=peer.sessionId&&peer.host==='codex'&&!reset&&changed.length===1&&changed[0]==='serviceTier'&&old?.context!==undefined&&!this.blocksIntent(peer,old)
      ? {context:old.context,...(old.resolved?{resolved:{...old.resolved,...profile}}:{})}:{};
    this.store.setSetting(key(peer),{requested,sources,explicitFields,source:reset?'defaults':'explicit',status:hasProfile(requested)?'pending':'applied',at:Math.max(Date.now(),(old?.at??0)+1),...(observedModel?{observedModel}:{}),...(peer.sessionId?{sessionId:peer.sessionId}:{}),...(!peer.sessionId&&freezesProfile(this.config,peer.host)&&!explicitFields.includes('model')?{capture:true,...(explicitFields.includes('effort')?{captureEffort:false as const}:{})}:{}),...retained} satisfies PartnerProfileIntent);
  }
  syncConfiguration():void{
    for(const peer of this.store.peers()){const intent=this.intent(peer);if(intent?.capture&&!freezesProfile(this.config,peer.host))this.store.setSetting(key(peer),{...intent,capture:false});}
  }
  observed(peer:Peer,observation?:ProfileObservation):void{
    const intent=this.intent(peer);if(!intent||peer.owner!=='nxbridge')return;
    let changed=false;
    if(intent.capture&&observation?.model){
      captureFrozenProfile(this.home,this.config,peer.host,{model:observation.model,...(intent.captureEffort!==false&&observation.effort!==undefined&&observation.effort!==null?{effort:observation.effort}:{})});
      if(intent.captureEffort===false||observation.effort!==undefined&&observation.effort!==null){intent.capture=false;changed=true;}
    }
    const expected=intent.resolved??intent.requested;
    const required=verificationProfile(peer,expected);
    if((intent.status==='pending'||intent.status==='failed'&&intent.blocked)&&observation){

      const started=peer.host==='codex'&&!intent.sessionId&&!!peer.sessionId&&(hasProfile(required)||!!observation.model);
      if(profileMatches(started?required:expected,observation)){intent.status='applied';intent.resolved={...expected};intent.sessionId=peer.sessionId??undefined;intent.error=undefined;intent.blocked=false;changed=true;}
    }
    if((intent.status==='applied'||retainsVerification(peer,intent))&&hasProfile(expected)&&observation&&profileMatches(required,observation)){const context=this.context(peer);if(intent.context!==context){intent.context=context;changed=true;}}
    if(intent.status==='applied'&&observation&&profileFields.some(field=>observation[field]!==undefined&&(observation[field]!==null||field==='serviceTier')&&required[field]!==undefined&&!profileMatches({[field]:required[field]},observation))){
      intent.status='failed';intent.blocked=true;intent.failedAt=Date.now();intent.error={code:'profile_verification_failed',message:verificationMessage(peer)};changed=true;
    }
    if(observation?.model&&this.rememberObservedModel(peer,intent,observation.model))changed=true;
    if(changed)this.store.setSetting(key(peer),intent);
  }
  applied(peer:Peer,actual:EffectiveModelProfile,verifiedAliases=false):void{
    const intent=this.intent(peer);if(!intent)return;
    const expected={...(intent.resolved??intent.requested),...(intent.requested.model!==undefined&&actual.requestedModel===intent.requested.model&&actual.model?{model:actual.model}:{})};
    const unavailable=actual.unavailableRecommendations??[];
    for(const field of unavailable)delete expected[field];

    if(verifiedAliases){
      if(expected.model!==undefined&&actual.model!==undefined)expected.model=actual.model;
      if(expected.effort!==undefined&&actual.effort!==undefined)expected.effort=actual.effort;
    }
    this.store.updatePeer(peer.id,Object.fromEntries([
      ...profileFields.filter(field=>actual[field]!==undefined).map(field=>[field,actual[field]]),
      ...unavailable.filter(field=>actual[field]===undefined).map(field=>[field,null]),
    ]));
    this.store.observeRuntimeModel(peer,actual.model??(unavailable.includes('model')?null:undefined));
    if(!profileMatches(verificationProfile(peer,expected),actual))throw new BridgeError('profile_verification_failed',verificationMessage(peer));
    this.store.setSetting(key(peer),{...intent,status:'applied',resolved:expected,sessionId:peer.sessionId??undefined,context:this.context(peer),blocked:false,failedAt:undefined,error:undefined,
      unavailableRecommendations:unavailable.length?unavailable:undefined});
    this.observed(this.store.peer(peer.id),actual);
  }
  failed(peer:Peer,error:unknown):void{
    const intent=this.intent(peer),code=String((error as BridgeError).code??'profile_change_failed');
    if(intent?.requested.model&&(error as {uncertain?:boolean}).uncertain===true)this.store.observeRuntimeModel(peer,null);
    if(intent)this.store.setSetting(key(peer),{...intent,status:'failed',failedAt:Date.now(),blocked:
      peer.host==='agy'&&!intent.sessionId&&hasProfile(intent.requested)||code==='profile_verification_failed'||
      !!(error as {effectiveProfile?:ModelProfile}).effectiveProfile||((error as {uncertain?:boolean}).uncertain??!rejected(code)),
      error:{code,message:code==='profile_verification_failed'?verificationMessage(peer):describeError(error)}});
  }
  pendingUpdate(peer:Peer,intent:PartnerProfileIntent):ModelProfile{
    return retainsVerification(peer,intent)?{serviceTier:intent.requested.serviceTier}:intent.requested;
  }
  needsReconciliation(peer:Peer,intent:PartnerProfileIntent):boolean{
    if(intent.status==='applied')return intent.context!==this.context(peer);
    return intent.status==='failed'&&(intent.blocked!==false||this.blocksIntent(peer,intent));
  }
  private blocksIntent(peer:Peer,intent:PartnerProfileIntent):boolean{
    const required=verificationProfile(peer,intent.resolved??intent.requested);
    if(!hasProfile(required))return false;
    if(intent.status==='applied')return intent.context!==this.context(peer);
    const retained=retainsVerification(peer,intent);
    if(intent.status==='failed'&&intent.blocked===false&&!retained)return false;
    return !retained||intent.error?.code==='profile_verification_failed'||intent.context!==this.context(peer)||!profileMatches(required,peer);
  }
  blocks(peer:Peer):boolean{
    if(peer.owner!=='nxbridge')return false;
    const intent=this.intent(peer);return !!intent&&this.blocksIntent(peer,intent);
  }
  view(peer:Peer){
    const intent=this.intent(peer),fields=profileFields.filter(field=>peer[field]!==undefined);
    const sources=Object.fromEntries(fields.filter(field=>intent?.requested[field]===undefined).map(field=>[field,'host']));
    const notice=peer.host==='codex'&&intent?.status==='applied'?serviceTierNotice(intent.requested.serviceTier,peer.serviceTier):undefined;
    const unavailable=intent?.unavailableRecommendations;
    return{effective:Object.fromEntries(fields.map(field=>[field,peer[field]])),sources:{...sources,...intent?.sources,...Object.fromEntries(unavailable?.map(field=>[field,'host'])??[])},
      ...(unavailable?.length?{unavailable_recommendations:unavailable}:{}),delivery_held:this.blocks(peer),...(notice?{tier_notice:notice}:{}),...(intent?{requested:intent.requested,status:intent.status,source:intent.source,at:intent.at,...(intent.error?{error:intent.error}:{}),...(intent.warnings?.length?{warnings:intent.warnings}:{})}:{status:'host' as const})};
  }
}
