import type {Store} from '../../storage/store.js';
import type {Endpoint,ModelProfile,Peer} from '../../types.js';
import type {RoomMemberFacts} from '../../shared/room-model.js';
import {BridgeError} from '../../shared/errors.js';
import {classifyModelFamily} from '../../shared/model-family.js';
import {HOST_METADATA} from '../../shared/host-metadata.js';
import {matchingCodexForegroundWindows} from '../../hosts/codex/codex-foreground.js';
import {observedCodexTakeoverWindow} from '../recovery/takeover.js';

export function currentMemberEndpoint(store:Store,peer:Peer):Endpoint|undefined{
  if(!peer.sessionId||peer.state==='offline')return;
  const binding=store.bindings.current(peer.id);
  let endpoint:Endpoint|undefined;
  try{endpoint=store.endpoint(peer.id);}
  catch(error){if(error instanceof BridgeError&&error.code==='ambiguous_endpoint')return;throw error;}
  if(!endpoint?.active||endpoint.pendingContext)return;
  if(binding?(binding.transitioning||binding.sessionId!==peer.sessionId||binding.epoch!==endpoint.bindingEpoch||
    binding.pid!==endpoint.pid||binding.procStart!==endpoint.procStart):endpoint.bindingEpoch!==undefined)return;
  return endpoint;
}

export function observedMemberFacts(store:Store,peer:Peer,agyProfile?:(peer:Peer,endpoint:Endpoint)=>ModelProfile|undefined):RoomMemberFacts{
  const endpoint=currentMemberEndpoint(store,peer);
  let model:string|null=null;

  let user_window:RoomMemberFacts['user_window']=peer.owner==='nxbridge'&&HOST_METADATA[peer.host].backgroundOnly?'background':'unknown';
  if(endpoint&&peer.host==='agy'){
    const profile=agyProfile?.(peer,endpoint);
    if(profile){model=profile.model??null;user_window='background';}
  }else if(endpoint){
    if(endpoint.modelObservation?.sessionId===peer.sessionId)model=endpoint.modelObservation.model;

    const foreground=endpoint.bindingEpoch!==undefined&&(endpoint.nativeSession?.interactive===true||endpoint.nativeSession?.userSurface!==undefined||peer.host==='codex'&&endpoint.processKind==='foreground');
    const remote=peer.host==='codex'&&(observedCodexTakeoverWindow(store,peer,endpoint)||
      !!endpoint.runtimeId&&matchingCodexForegroundWindows(store,endpoint.address,peer.sessionId!).some(window=>
        window.sessionId===peer.sessionId&&window.runtimeId===endpoint.runtimeId));
    if(foreground||remote)user_window='here';
    else if(endpoint.managedSessionId===peer.sessionId)user_window='background';
  }
  return{model,model_family:classifyModelFamily(model),user_window,
    ...(endpoint?.neutralRulesGap?{rules_gap:endpoint.neutralRulesGap}:{})};
}
