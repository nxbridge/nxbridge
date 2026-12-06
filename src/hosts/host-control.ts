import path from 'node:path';
import { realpathSync } from 'node:fs';
export { hostControlFailure } from '../shared/host-control-error.js';

const pending=new Map<string,Promise<void>>();


export async function acquireHostControl(command:string):Promise<()=>void>{
  let key=path.resolve(command);try{key=realpathSync.native(key);}catch{                  }
  if(process.platform==='win32')key=key.toLowerCase();
  const previous=pending.get(key)??Promise.resolve();
  let unlock!:()=>void;
  const gate=new Promise<void>(resolve=>unlock=resolve),tail=previous.then(()=>gate);
  pending.set(key,tail);await previous;
  let released=false;
  return()=>{if(released)return;released=true;unlock();if(pending.get(key)===tail)pending.delete(key);};
}
