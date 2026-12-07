import type { Store } from '../../storage/store.js';
import type { Peer } from '../../types.js';
import type { ManagedRuntime } from '../../hosts/managed-runtimes.js';
import type { LaunchProfileDecision } from '../../hosts/launch-profiles.js';


export function commitCodexLaunchProof(store:Store,peer:Peer,runtime:ManagedRuntime):void{
  if(peer.host!=='codex'||peer.owner!=='nxbridge'||!peer.sessionId||runtime.peerId!==peer.id||runtime.state!=='ready'||!runtime.pid||!runtime.procStart)return;
  const current=store.getPeer(peer.id);
  if(current?.owner!=='nxbridge'||current.sessionId!==peer.sessionId)return;
  if(runtime.sessionId!==peer.sessionId){

    const endpoint=store.endpoint(peer.id),generation=endpoint?.native??endpoint;
    if(runtime.sessionId||endpoint?.address!==runtime.endpoint||generation?.pid!==runtime.pid||generation.procStart!==runtime.procStart)return;
  }
  const key='managedLaunchProof:'+peer.id;
  const decisionKey='managedLaunchSourceReported:'+peer.id;
  const previous=store.setting<{sessionId?:string;runtimeId?:string;profileSourceReported?:LaunchProfileDecision}>(key);
  const reported=store.setting<{sessionId:string;runtimeId:string;decision:LaunchProfileDecision}>(decisionKey);
  const {id,endpoint,pid,procStart,configHome,executable,profileId,profileSource,version,profileSourceDecision}=runtime;
  const proof={sessionId:peer.sessionId,runtimeId:id,endpoint,pid,procStart,configHome,executable,profileId,profileSource,version};
  const decision=profileSourceDecision&&{sessionId:peer.sessionId,runtimeId:id,decision:profileSourceDecision};
  const report=decision&&(reported?.sessionId!==decision.sessionId||reported.runtimeId!==decision.runtimeId||reported.decision!==decision.decision);
  if(JSON.stringify(previous)===JSON.stringify(proof)&&!report)return;
  store.transaction(()=>{
    store.setSetting(key,proof);
    if(report&&decision){

      store.setSetting(decisionKey,decision);
      if(previous?.sessionId!==decision.sessionId||previous.runtimeId!==id||previous.profileSourceReported!==decision.decision)
        store.event(decision.decision==='fallback'?'launch.profile_fallback':'launch.profile_ambiguous',{peerId:peer.id,sessionId:decision.sessionId,runtimeId:id});
    }
  });
}
