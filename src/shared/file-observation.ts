import { readJson } from './files.js';
import { delay } from './time.js';

export interface FileReadOptions {signal?:AbortSignal;guard?:()=>void}


export async function settleFileRead<T>(read:()=>T|Promise<T>,pending:(value:T)=>boolean,deadline:number,options:FileReadOptions={}):Promise<T>{
  const check=()=>{options.signal?.throwIfAborted();options.guard?.();};
  const observe=async()=>{check();const value=await read();check();return value;};
  let current=await observe();
  while(pending(current)){
    const left=deadline-performance.now();if(left<=0)break;
    await delay(Math.min(25,left));
    check();
    if(performance.now()>=deadline)break;
    current=await observe();
  }
  return current;
}


export async function readJsonAfterWrite<T>(filename:string,deadline:number,options:{missing?:boolean}={}):Promise<T>{
  const current=await settleFileRead<{value:T}|{error:unknown}>(()=>{
    try{return{value:readJson<T>(filename)};}
    catch(error){
      if(!(error instanceof SyntaxError)&&!(options.missing&&(error as NodeJS.ErrnoException).code==='ENOENT'))throw error;
      return{error};
    }
  },value=>'error'in value,deadline);
  if('error'in current)throw current.error;
  return current.value;
}
