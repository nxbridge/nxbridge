import {CUSTODY_LIMIT_MS} from '../../broker/custody-protocol.js';
import {delay} from '../../shared/time.js';
import {brokerCall} from '../../ipc/ipc.js';

type Result={status:string;expires_at?:string;user_routed?:boolean};
const transient=new Set(['handoff_retry','starting','stopping','ENOENT','ECONNREFUSED','ECONNRESET','EPIPE','disconnected','broker_timeout','timeout']);


export async function waitForQuestion<T extends Result>(poll:(connectionDeadline?:number)=>Promise<T>,stopOnUserRouting=false):Promise<T>{
  let expiresAt=Infinity,retryUntil:number|undefined,retryLimit:number|undefined;
  for(;;){
    try{

      const started=performance.now();
      const value=await poll(retryUntil);
      if(value.status!=='pending'&&value.status!=='awaiting_user'||stopOnUserRouting&&value.user_routed===true)return value;
      if(value.expires_at){
        const expiry=Date.parse(value.expires_at);
        if(Number.isFinite(expiry))expiresAt=Math.min(expiresAt,performance.now()+expiry-Date.now());
      }
      retryUntil=undefined;retryLimit=undefined;

      const pause=200-(performance.now()-started);if(pause>0)await delay(pause);
    }catch(error){
      if(!transient.has((error as {code?:string}).code??''))throw error;

      retryLimit??=performance.now()+CUSTODY_LIMIT_MS;
      retryUntil=(error as {code?:string}).code==='handoff_retry'?retryLimit:retryUntil??Math.min(expiresAt,retryLimit);
      const remaining=retryUntil-performance.now();
      if(remaining<=0)throw error;
      await delay(Math.min(200,remaining));
    }
  }
}

export function waitForPartnerQuestion<T extends Result>(params:object,home?:string,stopOnUserRouting=false):Promise<T>{
  return waitForQuestion(connectionDeadline=>brokerCall<T>('question.wait',{...params,handoff:1},{home,start:false,connectionDeadline}),stopOnUserRouting);
}
