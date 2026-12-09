import type {Store} from '../../storage/store.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import type {BridgeConfig,Host,Peer,PermissionClass} from '../../types.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {hostEnabled} from '../../config/host-enabled.js';
import {classifyCodexPermission,codexEvidenceContext} from '../../hosts/codex/codex-permission.js';
import {memberEnabled} from '../member-control.js';
import type {RoomFormationActivationRecord} from './formation.js';
import {currentMemberEndpoint} from './member-facts.js';
import {formationActivationKey as key} from '../../storage/settings.js';
import type {CreationBoot} from '../../process/creation-boot.js';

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
  creationRuntimeId?:string;
  creationBoot?:CreationBoot;
  nextAt?:number;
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
    const native=endpoint.nativePermission;
    if(!native||native.permission!==peer.permission)return'unknown';
    if(native.permission==='prompting')return'prompting';

    if(native.permission==='bypass'&&['bypassPermissions','bypass'].includes(native.mode??''))return'bypass';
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
    ownership:record.ownership,state:'pending'} satisfies FormationActivation);
}

export function formationActivation(store:Store,peerId:string,room:CooperationMembership|undefined=store.cooperationFor(peerId)):FormationActivation|undefined{
  const entry=store.setting<FormationActivation>(key(peerId));
  if(entry&&room?.kind==='room'&&room.id===entry.roomId&&room.membershipId===entry.membershipId)return entry;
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
  const current=detachedFormationLaunch(store,peerId);
  if(current?.planId===entry.planId&&current.membershipId===entry.membershipId)store.setSetting(key(peerId),null);
}

const waitingForRetry=Number.MAX_SAFE_INTEGER;
export function nextFormationRetry(entry:FormationActivation,now=Date.now()):number{
  return entry.nextAt===waitingForRetry?waitingForRetry:now+30000;
}
const nativePolicyRejections=new Set(['-32602','autonomous_policy_unavailable','profile_verification_failed','recommended_model_unavailable',
  'model_not_available','model_not_found','model_not_supported']);
export function holdRejectedFormationCreation(store:Store,peerId:string,entry:FormationActivation,error:unknown):void{
  const nextAt=nativePolicyRejections.has(String((error as {code?:unknown})?.code))?waitingForRetry:undefined;
  if(!updateFormationActivation(store,peerId,entry,'pending',nextAt))finishDetachedFormationLaunch(store,peerId,entry);
}

export function recheckFormationCreation(store:Store,peerId:string):boolean{
  const entry=formationActivation(store,peerId);
  return !!entry&&(entry.state==='submitted'||entry.state==='pending'&&entry.nextAt===waitingForRetry)&&updateFormationActivation(store,peerId,entry,entry.state);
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

export function formationCreationPermission(store:Store,entry:FormationActivation,origin:Peer,host:'claude'|'codex'):PermissionClass{
  const reserved=entry.source?entry.permission:'unknown';

  const current=origin.host==='claude'&&entry.source?.sessionId!==origin.sessionId?'unknown':sourcePermission(store,origin);

  if(host==='codex')return reserved==='bypass'&&current==='bypass'?'bypass':'prompting';
  return reserved==='prompting'&&current==='prompting'?'prompting':'bypass';
}

export function updateFormationActivation(store:Store,peerId:string,entry:FormationActivation,state:FormationActivation['state'],nextAt?:number,creationRuntimeId?:string,creationBoot?:CreationBoot):boolean{
  const current=formationActivation(store,peerId);
  if(current?.planId!==entry.planId||current.membershipId!==entry.membershipId)return false;
  store.setSetting(key(peerId),{...current,state,nextAt,
    creationRuntimeId:state==='submitted'?creationRuntimeId??current.creationRuntimeId:undefined,
    creationBoot:state==='submitted'?(creationRuntimeId?creationBoot:current.creationBoot):undefined});return true;
}

export function recordFormationFailure(store:Store,peer:Peer,entry:FormationActivation,error:unknown,nextAt?:number):void{
  const code=String((error as {code?:unknown})?.code??'formation_launch_failed');
  const blocked=entry.state!=='submitted'&&(code==='formation_origin_changed'||code==='formation_member_changed');
  const retry=nextAt===waitingForRetry?` 修正原生启动条件后，可运行 nxbridge room resume --room ${entry.roomId} 重试原成员。`:'';
  const message=describeError(error).slice(0,1200)+retry;
  store.transaction(()=>{
    if(!updateFormationActivation(store,peer.id,entry,blocked?'blocked':entry.state,nextAt))return;
    if(peer.launchFailure?.code!==code||peer.launchFailure.message!==message)
      store.updatePeer(peer.id,{...(blocked||!currentMemberEndpoint(store,peer)?{state:'offline'}:{}),launchFailure:{at:Date.now(),code,message}});
  });
}

export function finishFormationActivation(store:Store,peerId:string,entry:FormationActivation):void{
  const current=formationActivation(store,peerId);
  if(current?.planId===entry.planId&&current.membershipId===entry.membershipId)store.setSetting(key(peerId),null);
}
