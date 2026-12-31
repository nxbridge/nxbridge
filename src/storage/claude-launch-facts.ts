import type {Endpoint,RegisterInput} from '../types.js';


function latest<T extends {observedAt:number}>(before:T|undefined,incoming:T|undefined,verifying:boolean,rank:(value:T)=>number,
  at:(value:T)=>number=value=>value.observedAt):T|undefined{
  if(!before)return incoming;
  if(!incoming||at(incoming)<at(before))return before;

  const previous=rank(before),next=rank(incoming);
  if(verifying&&previous===2&&next===1||at(incoming)===at(before)&&next<previous)return before;
  return incoming;
}

export function claudeLaunchObservations(before:Endpoint|undefined,incoming:RegisterInput['endpoint'],verifying:boolean){
  const nativePermission=latest(before?.nativePermission,incoming.nativePermission,verifying,
    value=>!value.mode||value.mode==='unknown'?1:value.mode==='bypassPermissions'||value.mode==='bypass'?0:2,
    value=>value.modeObservedAt??(value.mode?value.observedAt:0));
  const nativeDecision=latest(before?.nativeDecision,incoming.nativeDecision,verifying,
    value=>value.bash!=='allow'?2:value.rule===undefined?0:1);
  const nativeInbound=latest(before?.nativeInbound,incoming.nativeInbound,verifying,
    value=>value.policy==='accept'?0:value.policy==='unknown'?1:2);
  return {nativePermission,nativeDecision,nativeInbound};
}
