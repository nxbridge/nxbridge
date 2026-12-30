import { randomUUID } from 'node:crypto';
import type { Store } from '../storage/store.js';
import { windowKey } from '../integration/hooks/session-bindings.js';
import type { Endpoint, Peer, WindowIdentity } from '../types.js';

export interface PendingCodexWindow {window:WindowIdentity;cwd:string;sessionId?:string;bridge:NonNullable<Endpoint['bridge']>;roomCapability?:1;mcpNamespace?:Endpoint['mcpNamespace'];mcpForm?:boolean}

export function registerPendingCodex(store:Store,input:PendingCodexWindow):Peer{
  return store.transaction(()=>{
    const key=windowKey(input.window),bound=store.bindings.get(key),record=store.setting<{peerId:string;confirmed?:boolean}>('pendingCodex:'+key);
    const capabilities={mcpNamespace:input.mcpNamespace??'claude',...(input.roomCapability?{roomCapability:input.roomCapability}:{}),...(input.mcpForm===undefined?{}:{mcpForm:input.mcpForm})};
    const observe=(endpoint:Endpoint)=>{
      if(input.mcpNamespace||input.mcpForm!==undefined||input.roomCapability)
        store.saveEndpoint({...endpoint,...capabilities,generationFormat:input.window.generationFormat??endpoint.generationFormat,bridge:input.bridge,seenAt:Date.now()});
    };
    if(bound?.active){
      const endpoint=store.endpoints(bound.peerId).find(value=>value.active&&value.bindingEpoch===bound.epoch&&value.pid===bound.pid&&value.procStart===bound.procStart);
      if(endpoint)observe(endpoint);
      return store.peer(bound.peerId);
    }
    if(record&&!record.confirmed){
      const peer=store.peer(record.peerId),endpoint=store.endpoints(peer.id).find(e=>e.active&&e.pendingContext);
      if(endpoint){observe(endpoint);return peer;}
    }
    const peer:Peer=store.savePeer({id:randomUUID(),host:'codex',sessionId:input.sessionId??null,cwd:input.cwd,name:'Codex',kind:'root',parentId:null,owner:'user',state:'ready',permission:'unknown',updatedAt:Date.now()});
    const endpoint:Endpoint={peerId:peer.id,epoch:'pending:'+key,mode:'embedded',address:'',pid:input.window.pid,procStart:input.window.procStart,generationFormat:input.window.generationFormat,configHome:input.window.configHome,configHomeExplicit:input.window.configHomeExplicit,bridge:input.bridge,...capabilities,pendingContext:true,processKind:'foreground',active:true,seenAt:Date.now()};
    store.saveEndpoint(endpoint);
    store.setSetting('pendingCodex:'+key,{peerId:peer.id,...(input.sessionId?{proposedSessionId:input.sessionId}:{}),confirmed:false});
    store.event('peer.registered',{peerId:peer.id,host:'codex',name:peer.name,pendingContext:true});return peer;
  });
}
