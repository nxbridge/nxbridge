import type {Store} from '../../storage/store.js';
import {implicitPartnerKey,implicitPartnerMayHaveStarted,implicitPartnerReplacement,replacementMayHaveStarted,type ImplicitPartnerReservation} from '../../storage/settings.js';
import {BridgeError} from '../../shared/errors.js';

export function implicitPartner(store:Store,sourceId:string):ImplicitPartnerReservation|undefined{
  const reservation=store.setting<ImplicitPartnerReservation>(implicitPartnerKey(sourceId));
  if(reservation&&reservation.creationPending===undefined){
    const replacement=deletedReplacementFor(store,sourceId,reservation);
    if(replacement)
      return{...reservation,creationPending:replacementMayHaveStarted(replacement)};
  }
  return reservation;
}

export function deletedReplacementFor(store:Store,sourceId:string,reservation:ImplicitPartnerReservation){
  return implicitPartnerReplacement(reservation,store.setting('deletedReplacement:'+sourceId));
}

export function implicitPartnerWork(store:Store,sourceId:string){
  const reservation=implicitPartner(store,sourceId);
  if(!reservation)return;
  const target=store.getPeer(reservation.peerId);
  if(target?.sessionId&&target.owner!=='nxbridge')return;
  const awaitingIdentity=!target?.sessionId&&implicitPartnerMayHaveStarted(reservation);
  const retiring=!!store.setting<Record<string,unknown>>('processRetirements')?.[reservation.peerId];
  return{reservation,target,awaitingIdentity,retiring};
}

export function implicitPartnerPending():BridgeError{
  return new BridgeError('session_unverified','旧后台的启动或回收结果仍待核实，原任务已保留。请用 nxbridge status 查看原成员，等待原生登记或确认回收。');
}

export function clearImplicitPartner(store:Store,sourceId:string,reservation:ImplicitPartnerReservation):void{
  if(sameReservation(implicitPartner(store,sourceId),reservation))store.setSetting(implicitPartnerKey(sourceId),null);
}

function sameReservation(current:ImplicitPartnerReservation|undefined,reservation:ImplicitPartnerReservation):current is ImplicitPartnerReservation{
  return current?.peerId===reservation.peerId&&current.sessionId===reservation.sessionId&&current.callId===reservation.callId;
}

export function resetImplicitPartnerCreation(store:Store,sourceId:string,reservation:ImplicitPartnerReservation):void{
  const current=implicitPartner(store,sourceId);
  if(current&&implicitPartnerMayHaveStarted(current)&&sameReservation(current,reservation))
    store.setSetting(implicitPartnerKey(sourceId),{...current,creationPending:false,creationRuntimeId:undefined});
}

export function markImplicitPartnerCreation(store:Store,sourceId:string,original:ImplicitPartnerReservation,creationRuntimeId?:string):void{
  const pending=implicitPartnerWork(store,sourceId),reservation=pending?.reservation;
  if(!sameReservation(reservation,original)||pending?.retiring)
    throw new BridgeError('session_changed','旧后台启动预约已经改变，原任务未提交。');
  if(pending?.awaitingIdentity)throw implicitPartnerPending();
  store.setSetting(implicitPartnerKey(sourceId),{...reservation,creationPending:true,creationRuntimeId});
}


export function bindImplicitPartnerCreation(store:Store,sourceId:string,original:ImplicitPartnerReservation,runtimeId:string):void{
  const pending=implicitPartnerWork(store,sourceId),current=pending?.reservation;
  if(!sameReservation(current,original)||pending?.retiring||current.creationRuntimeId&&current.creationRuntimeId!==runtimeId)
    throw new BridgeError('session_changed','旧后台启动预约已经改变，原任务未提交。');
  store.setSetting(implicitPartnerKey(sourceId),{...current,creationPending:true,creationRuntimeId:runtimeId});
}


export function implicitPartnerOrigins(store:Store,targetId:string){
  return store.peers().flatMap(peer=>{
    const reservation=implicitPartner(store,peer.id);
    return reservation?.peerId===targetId?[{sourceId:peer.id,reservation}]:[];
  });
}
