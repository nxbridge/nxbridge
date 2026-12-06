import { readJson } from './files.js';
import { delay } from './time.js';


export async function settleFileRead<T>(read:()=>T|Promise<T>,pending:(value:T)=>boolean,deadline:number):Promise<T>{
  let current=await read();
  while(pending(current)){
    const left=deadline-performance.now();if(left<=0)break;
    await delay(Math.min(25,left));
    if(performance.now()>=deadline)break;
    current=await read();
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
