import {isDeepStrictEqual} from 'node:util';
import type {AgyMemberScope,AgyRoute} from '../../hosts/agy/contracts.js';
import {pinAgyTranscriptRoot,samePinnedDirectory} from '../../hosts/agy/hook-bundle.js';
import {AgyRuntimeRecords,decodeTranscriptRoot,scopeKey,type AgyRuntimeRecord} from '../../hosts/agy/runtime-record.js';
import {BridgeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import type {AgyPromptCommand,AgyRoomCheckpoint} from '../rooms/agy-custody.js';
import type {AgyApproval} from '../rooms/agy-approvals.js';
import {agyOpeningStatus,hasAgyReceipt,hasRecreation} from '../rooms/agy-receipt.js';
import type {Takeover} from './takeover.js';

const key=(id:string)=>'agyForegroundResume:'+id;
const changed=()=>new BridgeError('session_changed','Gemini 接管、原会话或原生持有者已改变，未接续后台。');

function identity({scope,generation,bindingEpoch,cwd,sessionId,process,transcriptRoot}:AgyRuntimeRecord){
  return{scope,generation,bindingEpoch:bindingEpoch??null,cwd,sessionId,process,transcriptRoot};
}
interface Resume {
  leaseId:string;
  configHome:string;
  bindingEpoch:string;
  holder:ReturnType<typeof identity>;
}


export function pendingAgyEffects(store:Store,scope:AgyMemberScope):boolean{
  const opening=agyOpeningStatus(store,scope);
  if(opening?.receivedSid||opening?.openingGeneration||opening?.preparingGeneration||
    hasAgyReceipt(store,scope)||hasRecreation(store,scope))return true;
  const matches=(other:AgyMemberScope)=>scopeKey(other)===scopeKey(scope);
  for(const id of store.settingKeys('agyCustody')){
    const row=store.setting<AgyRoomCheckpoint>(id);
    if(row&&matches(row.host.scope))return true;
  }
  for(const id of store.settingKeys('agyPromptCommand')){
    const row=store.setting<AgyPromptCommand>(id);
    if(row&&!row.committed&&matches(row.route))return true;
  }
  for(const id of store.settingKeys('agyNativeRequest')){
    const row=store.setting<AgyApproval>(id);
    if(row&&matches(row.route))return true;
  }
  return false;
}

function original(store:Store,home:string,lease:Takeover,peer:Peer,detached=false){
  const {peerId,sessionId,membershipId,agy,foreground}=lease;
  const current=store.setting<Takeover>('takeover:'+peerId),seat=store.cooperationFor(peerId);
  if(!agy?.ready||agy.release||agy.stopping||agy.displaced||!detached&&lease.assertedAt===undefined||
    current?.id!==lease.id||current.kind!=='child'||current.adopted||current.assertedAt!==lease.assertedAt||
    current.sessionId!==sessionId||current.pairId!==lease.pairId||current.membershipId!==membershipId||
    !isDeepStrictEqual(current.agy,agy)||!isDeepStrictEqual(current.foreground,foreground)||
    peer.id!==peerId||peer.host!=='agy'||peer.owner!=='nxbridge'||peer.sessionId!==sessionId||
    !membershipId||(detached?!!seat||!current.detached:seat?.kind!=='room'||seat.id!==lease.pairId||seat.membershipId!==membershipId))throw changed();
  const scope={memberId:peerId,roomId:lease.pairId,membershipId};
  const record=new AgyRuntimeRecords(home).get(scope),root=decodeTranscriptRoot(record?.transcriptRoot);
  if(!record?.process||record.sessionId!==sessionId||!sameDirectory(record.cwd,peer.cwd)||!root||
    !sameDirectory(root.realRoot,agy.configHome)||pendingAgyEffects(store,scope))throw changed();
  const pin=pinAgyTranscriptRoot(root.rawRoot);
  if(!sameDirectory(pin.realRoot,root.realRoot)||!samePinnedDirectory(root,pin))throw changed();

  const binding=store.bindings.current(peerId),endpoints=store.endpoints(peerId);
  const {endpointEpoch,bindingEpoch}=agy;
  if(!endpointEpoch){

    const source=current.endpoint;
    if(bindingEpoch||binding||endpoints.some(ep=>ep.active)||record.phase!=='closed'||record.ownerMode==='foreground'||
      source&&(source.mode!=='agy-acp'||source.epoch!==record.generation||source.runtimeId&&source.runtimeId!==record.generation||
        source.pid&&source.pid!==record.process.pid||source.procStart&&source.procStart!==record.process.startedAt))throw changed();
    return;
  }
  const endpoint=endpoints.find(ep=>ep.epoch===endpointEpoch);
  if(!bindingEpoch||!foreground||record.ownerMode!=='foreground'||record.phase!=='active'||record.generation!==endpointEpoch||
    record.bindingEpoch&&record.bindingEpoch!==bindingEpoch||record.process.pid!==foreground.pid||
    record.process.startedAt!==foreground.procStart||record.process.generationFormat&&foreground.generationFormat&&
    record.process.generationFormat!==foreground.generationFormat||endpoint?.mode!=='agy-foreground'||
    endpoint.pendingContext||endpoint.runtimeId&&endpoint.runtimeId!==endpointEpoch||endpoint.bindingEpoch!==bindingEpoch||
    endpoint.pid!==foreground.pid||endpoint.procStart!==foreground.procStart||endpoint.generationFormat!==record.process.generationFormat||
    !endpoint.configHome||!sameDirectory(endpoint.configHome,agy.configHome)||endpoints.some(ep=>ep.active&&ep!==endpoint))throw changed();
  const lineage=store.bindings.context(peerId,bindingEpoch);
  if(lineage?.sessionId!==sessionId||!sameDirectory(lineage.configHome,agy.configHome)||binding&&
    (binding.host!=='agy'||binding.transitioning||binding.sessionId!==sessionId||binding.epoch!==bindingEpoch||
      binding.pid!==foreground.pid||binding.procStart!==foreground.procStart||!sameDirectory(binding.configHome,agy.configHome)))throw changed();
  const permit:Resume={leaseId:lease.id,configHome:agy.configHome,bindingEpoch,holder:identity(record)};
  return{endpoint,binding,permit};
}


export function detachedAgyHolder(store:Store,home:string,lease:Takeover,peer:Peer){
  const target=original(store,home,lease,peer,true);
  return()=>{
    if(target?.binding)store.bindings.save({...target.binding,active:false});
    if(target?.endpoint.active)store.deactivate(peer.id,target.endpoint.epoch);
    store.deleteSetting(key(peer.id));
  };
}

export function canResumeAgyAfterAssertion(store:Store,home:string,lease:Takeover,peer:Peer):boolean{
  try{original(store,home,lease,peer);return true;}
  catch{return false;}
}


export function resumeAgyAfterAssertion(store:Store,home:string,lease:Takeover,peer:Peer):void{
  const target=original(store,home,lease,peer);
  if(!target)return;
  const {endpoint,binding,permit}=target;
  if(binding)store.bindings.save({...binding,active:false});
  if(endpoint.active)store.deactivate(peer.id,endpoint.epoch);
  store.setSetting(key(peer.id),permit);
  if(peer.state!=='paused')store.updatePeer(peer.id,{state:'offline'});
}


export function authorizeAgyForegroundResume(store:Store,record:AgyRuntimeRecord){
  const {memberId}=record.scope,permit=store.setting<Resume>(key(memberId));
  if(!permit||record.ownerMode!=='foreground'||record.phase!=='active'||!isDeepStrictEqual(identity(record),permit.holder))return;
  if(pendingAgyEffects(store,record.scope))throw changed();
  return()=>{
    const resumed=store.setting<{leaseId:string;sessionId:string;configHome:string}>('takeoverResumed:'+memberId);
    if(resumed?.leaseId!==permit.leaseId||resumed.sessionId!==record.sessionId||!sameDirectory(permit.configHome,resumed.configHome)||
      !isDeepStrictEqual(permit,store.setting(key(memberId)))||store.setting('takeover:'+memberId)||
      store.bindings.current(memberId)||store.activeEndpoints(memberId).length)throw changed();
  };
}


export function finishAgyForegroundResume(store:Store,route:AgyRoute):void{
  const id=route.memberId,permit=store.setting<Resume>(key(id));
  if(permit&&permit.holder.generation!==route.generation&&permit.holder.sessionId===route.sessionId&&
    scopeKey(permit.holder.scope)===scopeKey(route)&&store.setting<{leaseId:string}>('takeoverResumed:'+id)?.leaseId===permit.leaseId)
    store.deleteSetting(key(id));
}
