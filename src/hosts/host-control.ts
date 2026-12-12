import path from 'node:path';
import { realpathSync } from 'node:fs';
import {BridgeError} from '../shared/errors.js';
import {remainingTime} from '../shared/time-budget.js';
export { hostControlFailure } from '../shared/host-control-error.js';

const pending=new Map<string,Promise<void>>();


export async function acquireHostControl(command:string,deadline?:number):Promise<()=>void>{
  let key=path.resolve(command);try{key=realpathSync.native(key);}catch{                  }
  if(process.platform==='win32')key=key.toLowerCase();
  const previous=pending.get(key)??Promise.resolve();
  const timeout=deadline===undefined?undefined:remainingTime(deadline,Infinity);
  let unlock!:()=>void;
  const gate=new Promise<void>(resolve=>unlock=resolve),tail=previous.then(()=>gate);
  pending.set(key,tail);
  if(timeout===undefined)await previous;
  else{
    let timer:NodeJS.Timeout|undefined;
    try{
      await Promise.race([previous,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new BridgeError('timeout','等待原生控制队列超时。')),timeout);
      })]);
      remainingTime(deadline,Infinity);
    }catch(error){

      unlock();void tail.then(()=>{if(pending.get(key)===tail)pending.delete(key);});
      throw error;
    }finally{clearTimeout(timer);}
  }
  let released=false;
  return()=>{if(released)return;released=true;unlock();if(pending.get(key)===tail)pending.delete(key);};
}
