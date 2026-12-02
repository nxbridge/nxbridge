import {randomUUID} from 'node:crypto';
import {externalTerminalOrigin} from '../../hosts/user-origin.js';
import {brokerCall,serviceOrigin} from '../../ipc/ipc.js';
import {bridgeHome} from '../../shared/local-paths.js';
import {BridgeError,DeliveryError} from '../../shared/errors.js';
import type {TargetSelector} from '../../broker/pairing/admin-target.js';

export async function recoverCommand(params:TargetSelector&{turn_id?:string;preview?:boolean;recycle?:true;incident_id?:string;evidence_revision?:string;reason?:string},home=bridgeHome()):Promise<unknown>{
  if(params.recycle){
    try{return await brokerCall('codex.recover',{...params,terminal_origin:params.preview?undefined:await externalTerminalOrigin()},
      {home,start:false,mutation:!params.preview,timeout:params.preview?15000:75000});}
    catch(error){
      if(error instanceof DeliveryError&&error.uncertain)try{return await brokerCall('codex.recover',{...params,preview:true},{home,start:false,timeout:3000});}catch{}
      throw error;
    }
  }
  const target=await brokerCall<{peer_id:string;runtime?:{pid:number;procStart:string}}>('codex.recover',{...params,turn_id:undefined,preview:true},{home});
  if(params.preview)return target;
  if(!params.preview){
    const runtime=target.runtime;
    if(runtime&&(await serviceOrigin()).some(p=>p.pid===runtime.pid&&p.startedAt===runtime.procStart))throw new BridgeError('self_recovery','请从目标 Codex 之外的终端执行恢复，避免中断正在执行恢复命令的 turn。');
  }
  const request_id=randomUUID();
  try{return await brokerCall('codex.recover',{peer_id:target.peer_id,turn_id:params.turn_id,preview:false,request_id,terminal_origin:await externalTerminalOrigin()},{home,start:false,mutation:true,timeout:45000});}
  catch(error){
    if(error instanceof DeliveryError&&error.uncertain)try{return await brokerCall('codex.recover.result',{request_id},{home,start:false,timeout:3000});}catch{}
    throw error;
  }
}
