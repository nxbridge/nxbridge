import { normalizedHome } from '../../integration/hooks/session-bindings.js';
import type { Store } from '../../storage/store.js';
import type { Endpoint, Pair, Peer } from '../../types.js';

type ContextPeer=Pick<Peer,'sessionId'|'cwd'>;
type ContextEndpoint=Pick<Endpoint,'configHome'|'pid'|'procStart'>;
interface NativeContext {sessionId:string;revision:number}
interface WakeConsent {source:'selection'|'code'|'terminal';at:number;memberId?:string;membershipId?:string|null;contextRevision?:number;sessionId?:string;endpointEpoch?:string}
interface RoomWakeConsent extends Partial<WakeConsent>{members?:Record<string,WakeConsent>}
const contextKey=(peer:ContextPeer,endpoint:ContextEndpoint)=>endpoint.configHome&&endpoint.pid&&endpoint.procStart?'daemonNativeContext:'+JSON.stringify([normalizedHome(endpoint.configHome),endpoint.pid,endpoint.procStart,normalizedHome(peer.cwd)]):undefined;


export function observeDaemonContext(store:Store,peer:ContextPeer,endpoint:ContextEndpoint):void{
  const key=contextKey(peer,endpoint);if(!key||!peer.sessionId)return;
  const previous=store.setting<NativeContext>(key);if(previous?.sessionId===peer.sessionId)return;
  store.setSetting(key,{sessionId:peer.sessionId,revision:(previous?.revision??0)+1});
}
export function daemonContextChanged(store:Store,peer:Peer,endpoint:Endpoint|undefined):boolean{
  if(!endpoint?.daemon)return false;const pair=store.cooperationFor(peer.id),key=contextKey(peer,endpoint);if(!pair||!key)return false;
  const current=store.setting<NativeContext>(key),consent=consentFor(store,pair.id,peer);
  return !!current&&current.sessionId!==peer.sessionId&&current.revision>(consent?.contextRevision??0);
}


export function authorizeDaemonWake(store:Store,pair:Pair,source:'selection'|'code'|'terminal'):void{
  const peer=store.peer(pair.codex),endpoint=store.endpoint(peer.id),key=endpoint?contextKey(peer,endpoint):undefined;
  store.setSetting('daemonWakeConsent:'+pair.id,{source,at:Date.now(),memberId:peer.id,membershipId:store.cooperationFor(peer.id)?.membershipId,
    contextRevision:key?store.setting<NativeContext>(key)?.revision??0:0});
}
export function authorizeRoomDaemonWake(store:Store,peer:Peer):void{
  const room=store.cooperationFor(peer.id),endpoint=store.endpoint(peer.id);
  if(peer.host!=='codex'||room?.kind!=='room'||!room.membershipId||!endpoint?.daemon)return;
  const key=contextKey(peer,endpoint),setting='daemonWakeConsent:'+room.id,previous=store.setting<RoomWakeConsent>(setting);
  store.setSetting(setting,{...previous,members:{...previous?.members,[peer.id]:{source:'selection',at:Date.now(),memberId:peer.id,
    membershipId:room.membershipId,sessionId:peer.sessionId??undefined,endpointEpoch:endpoint.epoch,
    contextRevision:key?store.setting<NativeContext>(key)?.revision??0:0}}} satisfies RoomWakeConsent);
}

function consentFor(store:Store,roomId:string,peer:Pick<Peer,'id'|'host'>):RoomWakeConsent|undefined{
  const consent=store.setting<RoomWakeConsent>('daemonWakeConsent:'+roomId),membership=store.cooperationFor(peer.id);
  if(!consent||peer.host!=='codex'||membership?.id!==roomId)return;
  const selected=consent.members?.[peer.id];
  if(selected&&selected.membershipId===membership.membershipId&&selected.sessionId===store.getPeer(peer.id)?.sessionId&&
    selected.endpointEpoch===store.endpoint(peer.id)?.epoch)return selected;
  if(consent.memberId===undefined){
    if(consent.source&&(membership.kind==='pair'||membership.legacyMember===true))return consent;
  }else if(consent.memberId===peer.id&&(consent.membershipId===undefined||membership.membershipId===consent.membershipId))return consent;
}

export function daemonWakeAuthorized(store:Store,room:Pick<Pair,'id'>,peer?:Pick<Peer,'id'|'host'>):boolean{
  return peer?!!consentFor(store,room.id,peer):!!store.setting('daemonWakeConsent:'+room.id);
}
