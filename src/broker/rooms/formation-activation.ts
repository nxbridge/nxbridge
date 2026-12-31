import type {Store} from '../../storage/store.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import type {BridgeConfig,Host,Peer,PermissionClass} from '../../types.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {hostEnabled} from '../../config/host-enabled.js';
import {classifyCodexPermission,codexEvidenceContext} from '../../hosts/codex/codex-permission.js';
import {claudeRoomSourcePermission} from '../../hosts/claude/claude-inbound.js';
import {memberEnabled} from '../member-control.js';
import type {RoomFormationActivationRecord} from './formation.js';
import {currentMemberEndpoint} from './member-facts.js';
import {formationActivationKey as key} from '../../storage/settings.js';
import type {CreationBoot} from '../../process/creation-boot.js';
import type {LaunchPark} from '../../hosts/launch-park.js';
import {launchFailureFacts} from '../../hosts/launch-failure.js';

interface ActivationOrigin {peerId:string;membershipId:string;sessionId?:string|null}

export interface FormationActivation {
  planId:string;
  roomId:string;
  membershipId:string;
  sessionId:string|null;
  kind:'new'|'restore';
  source?:ActivationOrigin;
  originScope?:string;
  permission:PermissionClass;
  ownership?:RoomFormationActivationRecord['ownership'];
  state:'pending'|'submitted'|'blocked';

  submissionTracked?:true;
  creationRuntimeId?:string;
  creationBoot?:CreationBoot;
  nextAt?:number;
  rejectionCode?:string;
  policyRejections?:number;
  verificationRound?:number;
  verificationCode?:string;
  policyReservation?:string;
  launchPark?:LaunchPark;
}

export function sourcePermission(store:Store,peer:Peer):PermissionClass{
  const endpoint=currentMemberEndpoint(store,peer);
  if(!endpoint)return'unknown';
  if(peer.host==='codex'){
    const evidence=endpoint.codexPermissionObservation;
    if(evidence?.context===codexEvidenceContext(peer.sessionId,endpoint)){
      const permission=classifyCodexPermission(evidence.value);
      if(permission===peer.permission)return permission;
    }
  }else if(peer.host==='claude'){
    const permission=claudeRoomSourcePermission(endpoint);
    if(permission===peer.permission)return permission;
  }
  return'unknown';
}

function activationSource(entry:FormationActivation):ActivationOrigin|undefined{
  if(entry.source)return entry.source;
  if(!entry.originScope)return;

  try{
    const scope:unknown=JSON.parse(entry.originScope);
    if(Array.isArray(scope)&&typeof scope[0]==='string'&&scope[4]===entry.roomId&&typeof scope[5]==='string')
      return{peerId:scope[0],membershipId:scope[5]};
  }catch(error){if(!(error instanceof SyntaxError))throw error;}
}

export function reserveFormationActivation(store:Store,record:RoomFormationActivationRecord):void{
  if(record.kind==='attach')return;
  const source=store.resolve(record.origin),room=source&&store.cooperationFor(source.id);
  if(!source||source.owner!=='user'||room?.id!==record.roomId||!room.membershipId)throw new BridgeError('formation_changed','发起窗口的房间成员已改变，无法预留组队启动。');
  store.setSetting(key(record.peer.id),{planId:record.planId,roomId:record.roomId,membershipId:record.member.id,
    sessionId:record.peer.sessionId,kind:record.kind,
    source:{peerId:source.id,membershipId:room.membershipId,sessionId:source.sessionId},permission:record.sourcePermission??sourcePermission(store,source),
    ownership:record.ownership,state:'pending',...(record.peer.host==='agy'&&record.kind==='new'?{submissionTracked:true as const}:{})} satisfies FormationActivation);
}

export function formationActivation(store:Store,peerId:string,room:CooperationMembership|undefined=store.cooperationFor(peerId)):FormationActivation|undefined{
  const entry=store.setting<FormationActivation>(key(peerId));
  if(entry&&room?.kind==='room'&&room.id===entry.roomId&&room.membershipId===entry.membershipId){
    if(entry.state==='pending'&&entry.nextAt===waitingForRetry){
      const code=entry.rejectionCode??store.getPeer(peerId)?.launchFailure?.code;
      if(code==='profile_verification_failed'){
        const resumed={...entry,nextAt:undefined};store.setSetting(key(peerId),resumed);return resumed;
      }

      if(code==='autonomous_policy_unavailable'&&entry.kind==='new'&&!entry.launchPark){
        const resumed={...entry,rejectionCode:code,policyRejections:1,nextAt:Date.now()+policyDelays[0]};
        store.setSetting(key(peerId),resumed);return resumed;
      }
    }
    return entry;
  }
}

export function detachedFormationLaunch(store:Store,peerId:string):FormationActivation|undefined{
  const entry=store.setting<FormationActivation>(key(peerId)),room=store.cooperationFor(peerId);
  if(entry?.kind==='new'&&entry.state==='submitted'&&(room?.id!==entry.roomId||room.membershipId!==entry.membershipId))return entry;
}

export function scopedDetachedFormationLaunches(store:Store,originId:string,host:Host,roomId?:string){
  const detached=store.peers().flatMap(peer=>{
    if(peer.host!==host||peer.owner!=='nxbridge')return[];
    const entry=detachedFormationLaunch(store,peer.id);
    return entry?[{peer,entry}]:[];
  });
  if(!detached.length)return detached;
  const previous=new Set(store.previousRoomMembers(originId).map(member=>member.id));
  return detached.filter(({entry})=>entry.roomId===roomId||previous.has(entry.membershipId)||activationSource(entry)?.peerId===originId);
}

export function formationLaunchPending(store:Store,originId:string,host:Host,roomId?:string):boolean{
  return scopedDetachedFormationLaunches(store,originId,host,roomId).length>0;
}

export function finishDetachedFormationLaunch(store:Store,peerId:string,entry:FormationActivation):void{
  store.transaction(()=>{
    const current=detachedFormationLaunch(store,peerId);
    if(current?.planId!==entry.planId||current.membershipId!==entry.membershipId)return;
    store.rooms.recordSettlement(current.membershipId);
    const source=activationSource(current);
    if(source)store.rooms.recordSettlement(source.membershipId);
    store.setSetting(key(peerId),null);
  });
}

const waitingForRetry=Number.MAX_SAFE_INTEGER;
const policyDelays=[30_000,120_000,600_000,1_800_000] as const;
const verificationDelays=[30_000,120_000,600_000] as const;
export function nextFormationRetry(entry:FormationActivation,now=Date.now()):number{
  if(entry.nextAt&&entry.nextAt>now)return entry.nextAt;
  return now+(entry.state==='submitted'?verificationDelays[entry.verificationRound??0]??600_000:30_000);
}
const nativePolicyRejections=new Set(['-32602','recommended_model_unavailable',
  'model_not_available','model_not_found','model_not_supported']);
export function holdRejectedFormationCreation(store:Store,peerId:string,entry:FormationActivation,error:unknown):void{
  const rejectionCode=String((error as {code?:unknown})?.code);

  const policyRejections=rejectionCode==='autonomous_policy_unavailable'?Math.min((entry.policyRejections??0)+1,policyDelays.length):undefined;
  const nextAt=policyRejections?Date.now()+policyDelays[policyRejections-1]!:nativePolicyRejections.has(rejectionCode)?waitingForRetry:undefined;
  if(!updateFormationActivation(store,peerId,{...entry,rejectionCode,policyRejections},'pending',nextAt))finishDetachedFormationLaunch(store,peerId,entry);
}

export function recheckFormationCreation(store:Store,peerId:string):boolean{
  const entry=formationActivation(store,peerId);
  if(entry?.launchPark)return true;
  return !!entry&&(entry.state==='submitted'||entry.state==='pending'&&(entry.nextAt===waitingForRetry||entry.rejectionCode==='autonomous_policy_unavailable'))&&updateFormationActivation(store,peerId,entry,entry.state);
}


export function setFormationLaunchPark(store:Store,peerId:string,entry:FormationActivation,launchPark?:LaunchPark):void{
  const current=formationActivation(store,peerId);
  if(current?.state!=='pending'||current.planId!==entry.planId||current.membershipId!==entry.membershipId)return;
  store.setSetting(key(peerId),{...current,launchPark,nextAt:undefined});
}

export function verifyFormationActivationTarget(store:Store,peerId:string,entry:FormationActivation,sessionId=entry.sessionId):void{
  const room=store.cooperationFor(peerId),current=formationActivation(store,peerId,room),target=store.getPeer(peerId);
  if(!current||current.planId!==entry.planId||current.membershipId!==entry.membershipId||
    !target||target.owner!=='nxbridge'||target.sessionId!==sessionId)
    throw new BridgeError('formation_member_changed','组队成员或原会话已经改变，启动预约已失效。');
  if(!memberEnabled(store,target)||room?.paused||store.bindings.current(peerId)?.transitioning)
    throw new BridgeError('formation_activation_held','目标成员暂不可用，已保留启动预约。恢复房间或目标成员后会继续。');
}

export function verifyFormationActivationOrigin(store:Store,config:BridgeConfig,entry:FormationActivation):Peer{
  const reserved=activationSource(entry),origin=reserved&&store.getPeer(reserved.peerId),room=origin&&store.cooperationFor(origin.id);
  if(!origin||origin.owner!=='user'||room?.id!==entry.roomId||room.membershipId!==reserved?.membershipId)
    throw new BridgeError('formation_origin_changed','原发起成员已离房或失去用户窗口归属。原任务已保留，请由当前用户成员检查名单并重新邀请需要的宿主。');
  if(!memberEnabled(store,origin)||!hostEnabled(config,origin.host))
    throw new BridgeError('formation_origin_disabled','原发起成员或宿主已停用。重新启用后可继续启动，原任务已保留。');
  return origin;
}

export function formationCreationPolicy(store:Store,entry:FormationActivation,origin:Peer,host:'claude'|'codex'):{
  permission:PermissionClass;restriction?:Peer['codexLaunchRestriction'];
}{
  const reserved=entry.source?entry.permission:'unknown';

  const current=origin.host==='claude'&&entry.source?.sessionId!==origin.sessionId?'unknown':sourcePermission(store,origin);

  if(host==='claude')return {permission:reserved==='prompting'&&current==='prompting'?'prompting':'bypass'};
  if(reserved==='bypass'&&current==='bypass')return {permission:'bypass'};
  const restriction=origin.host!=='claude'?undefined:reserved==='unknown'?'unverified_at_reservation':
    current==='unknown'?'unverified_at_launch':reserved!==current?'permission_changed':undefined;
  return {permission:'prompting',restriction};
}

export function formationCreationPermission(store:Store,entry:FormationActivation,origin:Peer,host:'claude'|'codex'):PermissionClass{
  return formationCreationPolicy(store,entry,origin,host).permission;
}

export function updateFormationActivation(store:Store,peerId:string,entry:FormationActivation,state:FormationActivation['state'],nextAt?:number,creationRuntimeId?:string,creationBoot?:CreationBoot):boolean{
  const current=formationActivation(store,peerId);
  if(current?.planId!==entry.planId||current.membershipId!==entry.membershipId)return false;
  store.setSetting(key(peerId),{...current,state,nextAt,rejectionCode:entry.rejectionCode??current.rejectionCode,
    policyRejections:entry.policyRejections,verificationRound:state==='submitted'?entry.verificationRound:undefined,
    verificationCode:state==='submitted'?entry.verificationCode:undefined,
    policyReservation:state==='submitted'?entry.policyReservation:undefined,
    creationRuntimeId:state==='submitted'?creationRuntimeId??current.creationRuntimeId:undefined,
    creationBoot:state==='submitted'?(creationRuntimeId?creationBoot:current.creationBoot):undefined});return true;
}

export function recordFormationFailure(store:Store,peer:Peer,entry:FormationActivation,error:unknown,nextAt?:number):void{
  const code=String((error as {code?:unknown})?.code??'formation_launch_failed');
  if(code==='claude_creation_exhausted')nextAt=waitingForRetry;

  const diagnosticAt=(error as {diagnosticAt?:number})?.diagnosticAt;
  if(code==='creation_evidence_missing'&&diagnosticAt&&diagnosticAt>Date.now()&&nextAt)nextAt=Math.min(nextAt,diagnosticAt);
  const blocked=entry.state!=='submitted'&&(code==='formation_origin_changed'||code==='formation_member_changed');
  const message=describeError(error).slice(0,1200);
  const verificationRound=entry.state==='submitted'&&nextAt?Math.min((entry.verificationRound??0)+1,verificationDelays.length-1):undefined;
  store.transaction(()=>{
    const current=formationActivation(store,peer.id);

    if(current?.state!==entry.state||current.nextAt!==entry.nextAt||current.creationRuntimeId!==entry.creationRuntimeId)return;
    const policy=peer.host==='claude'?store.setting<{reservation?:string;sessionId:string;failure?:Peer['launchFailure']}>('ownedClaudePolicy:'+peer.id):undefined;
    const failure=policy?.sessionId===peer.sessionId&&policy.failure?.code===code?policy.failure:undefined;
    if(!updateFormationActivation(store,peer.id,{...entry,verificationRound,verificationCode:code,
      policyReservation:failure?policy?.reservation:undefined},blocked?'blocked':entry.state,nextAt))return;
    if(peer.launchFailure?.code!==code||peer.launchFailure.message!==message)
      store.updatePeer(peer.id,{...(blocked||!currentMemberEndpoint(store,peer)?{state:'offline'}:{}),launchFailure:failure??{at:Date.now(),code,message,...launchFailureFacts(error)}});
  });
}

export function finishFormationActivation(store:Store,peerId:string,entry:FormationActivation):void{
  const current=formationActivation(store,peerId);
  if(current?.planId===entry.planId&&current.membershipId===entry.membershipId)store.setSetting(key(peerId),null);
}
