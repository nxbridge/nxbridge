import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';

interface ClosedCarrier {
  kind:CooperationMembership['kind'];room:string;membership:string|null;session:string;owner:Peer['owner'];epoch:string;revision:string;at:number;
}
const carrierKey=(id:string)=>'closedCarrier:'+id;


export const hasCarrierExitRecord=(store:Store,id:string)=>store.rawSetting(carrierKey(id))!==undefined;

function anotherHolder(store:Store,peer:Peer,endpoint:Endpoint){
  const binding=store.bindings.current(peer.id),native=endpoint.native??endpoint;
  if(binding&&(binding.transitioning||binding.epoch!==endpoint.bindingEpoch||binding.sessionId!==peer.sessionId||
      binding.pid!==native.pid||binding.procStart!==native.procStart))return true;
  return store.peersForSession(peer.host,peer.sessionId!).some(other=>other.id!==peer.id&&
    (store.activeEndpoints(other.id).length>0||!!store.bindings.current(other.id)));
}


export function carrierProbe(peer:Peer,endpoint:Endpoint,member?:CooperationMembership){
  return (current:Peer,active:Endpoint|undefined,joined?:CooperationMembership)=>!!active&&
    peer.sessionId===current.sessionId&&peer.owner===current.owner&&peer.enabled===current.enabled&&
    member?.id===joined?.id&&member?.kind===joined?.kind&&member?.membershipId===joined?.membershipId&&
    endpoint.deliveryRevision===active.deliveryRevision&&sameNativeEndpoint(endpoint,active);
}


export function recordCarrierExit(store:Store,peer:Peer,endpoint:Endpoint,membership:CooperationMembership|undefined):void{
  const native=endpoint.native??endpoint;
  if(!membership||!peer.sessionId||!native.pid||!native.procStart||endpoint.pendingContext||peer.host==='agy'||anotherHolder(store,peer,endpoint))return;
  const endpoints=store.endpoints(peer.id),last=endpoints.find(ep=>sameNativeEndpoint(ep,endpoint));
  if(!last?.deliveryRevision||endpoints.some(ep=>ep.active||ep.epoch!==last.epoch&&ep.seenAt>=last.seenAt))return;
  const previous=store.setting<ClosedCarrier>(carrierKey(peer.id));
  if(previous?.revision===last.deliveryRevision)return;
  store.setSetting(carrierKey(peer.id),{kind:membership.kind,room:membership.id,membership:membership.membershipId,session:peer.sessionId,
    owner:peer.owner,epoch:last.epoch,revision:last.deliveryRevision,at:Date.now()} satisfies ClosedCarrier);
}


export function closedCarrier(store:Store,peer:Peer,member:CooperationMembership){
  const proof=store.setting<ClosedCarrier>(carrierKey(peer.id));
  if(!proof||proof.kind!==member.kind||proof.room!==member.id||proof.membership!==member.membershipId||proof.session!==peer.sessionId||
    proof.owner!==peer.owner||!peer.sessionId)return;
  const endpoints=store.endpoints(peer.id),endpoint=endpoints.find(ep=>ep.epoch===proof.epoch&&ep.deliveryRevision===proof.revision);
  if(!endpoint||anotherHolder(store,peer,endpoint)||endpoints.some(ep=>ep.active||ep.epoch!==endpoint.epoch&&ep.seenAt>=endpoint.seenAt))return;
  return{at:proof.at,endpoint};
}


export function sameNativeEndpoint(left:Endpoint,right:Endpoint):boolean{
  const a=left.native??left,b=right.native??right;
  return left.peerId===right.peerId&&left.mode===right.mode&&left.address===right.address&&
    left.epoch===right.epoch&&left.bindingEpoch===right.bindingEpoch&&left.runtimeId===right.runtimeId&&
    left.daemon?.address===right.daemon?.address&&!!left.pendingContext===!!right.pendingContext&&
    a.pid===b.pid&&a.procStart===b.procStart&&a.generationFormat===b.generationFormat;
}


export function closeVerifiedEndpoint(store:Store,membershipId:string|null|undefined,endpoint:Endpoint,sessionId:string|null):void{
  const {peerId,epoch,bindingEpoch}=endpoint;
  store.deactivate(peerId,epoch);
  const binding=bindingEpoch&&store.bindings.current(peerId),native=endpoint.native??endpoint;
  if(binding&&binding.epoch===bindingEpoch&&binding.sessionId===sessionId&&binding.pid===native.pid&&
    binding.procStart===native.procStart&&!store.activeEndpoints(peerId).some(ep=>ep.bindingEpoch===bindingEpoch))
    store.bindings.save({...binding,active:false});
  if(membershipId){
    store.rooms.recordClosedGeneration(membershipId,peerId,epoch,bindingEpoch);
    const member=store.cooperationFor(peerId),peer=store.getPeer(peerId);
    if(member?.membershipId===membershipId&&peer?.sessionId===sessionId&&peer)recordCarrierExit(store,peer,endpoint,member);
  }
}


export function closeClaudeProcess(store:Store,peer:Peer,membershipId:string|null|undefined,identity:{pid:number;startedAt:string}):void{
  for(const endpoint of store.endpoints(peer.id)){
    if(endpoint.mode!=='claude-inbox'||endpoint.pendingContext||endpoint.pid!==identity.pid||endpoint.procStart!==identity.startedAt)continue;
    const context=endpoint.bindingEpoch&&store.bindings.context(peer.id,endpoint.bindingEpoch);
    if(context&&context.sessionId!==peer.sessionId)continue;
    closeVerifiedEndpoint(store,membershipId,endpoint,peer.sessionId);
  }
}
