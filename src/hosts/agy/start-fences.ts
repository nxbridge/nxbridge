import {ownedProcessState} from '../../process/process-stop.js';
import {compareWindowScope,currentWindowScope,prepareWindowScope} from '../../process/window-scope.js';
import {DeliveryError} from '../../shared/errors.js';
import {discoverAgyHolder} from './holder-process-record.js';
import type {AgyRuntimeRecord,AgyRuntimeRecords} from './runtime-record.js';

export const previousUnresolved=()=>new DeliveryError('agy_previous_unresolved','上一次 Gemini 会话操作结果未知，保留原有会话归属。');


export class AgyStartFences {
  private readonly pending=new Map<string,()=>Promise<void>>();
  constructor(private records:AgyRuntimeRecords,private home:string){}

  retain(generation:string,close:()=>Promise<void>):void{
    this.pending.set(generation,close);
  }

  async release(record:AgyRuntimeRecord):Promise<void>{
    const fence=record.startFence;
    if(!fence)return;
    const close=this.pending.get(fence.generation);
    let stopped=false;
    if(close){
      try{await close();stopped=true;}catch{                          }
    }
    if(!stopped&&fence.process?.startedAt)stopped=await ownedProcessState(fence.process)==='dead';
    if(!stopped&&fence.holder){

      try{stopped=!await discoverAgyHolder(this.home,record.scope,fence.generation);}
      catch{                         }
    }
    if(!stopped){
      await prepareWindowScope();
      const boot=currentWindowScope();
      stopped=compareWindowScope(fence.boot,boot)==='reboot';

      if(!stopped&&!fence.boot&&boot&&this.records.current(record))
        this.records.saveWithRootEvidence({...record,startFence:{...fence,boot}});
    }
    if(stopped)this.pending.delete(fence.generation);
    if(!stopped||!this.records.current(record))throw previousUnresolved();
    delete record.startFence;
    this.records.saveWithRootEvidence(record);
  }
}

export async function verifyAgyPredecessor(record:AgyRuntimeRecord):Promise<void>{
  if(record.phase==='closed'&&record.ownerMode!=='foreground'&&!record.closeUnverified)return;
  if(!record.process?.startedAt||await ownedProcessState(record.process)!=='dead')
    throw record.closeUnverified?new DeliveryError('agy_recovery_close_unverified','还没确认 Gemini 原来的进程已经退出。'):previousUnresolved();
}
