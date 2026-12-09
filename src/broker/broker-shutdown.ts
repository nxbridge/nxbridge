import {connectLocalRpc} from '../ipc/ipc.js';
import type {RpcClient} from '../ipc/rpc.js';
import {ipcToken} from '../ipc/token.js';
import {processAncestors,type ProcessIdentity} from '../process/process.js';
import {ipcAddress} from '../shared/local-paths.js';
import {remainingTime} from '../shared/time-budget.js';

type Generation=Pick<ProcessIdentity,'pid'|'startedAt'>;
type ShutdownOptions={exclude?:Generation;expected?:Generation;startupToken?:string;deadline?:number};
type ShutdownResult={state:'absent'|'stopping'|'unknown';pid?:number;generation?:string;reason?:string;notes?:string[]};
const same=(a:Generation|undefined,b:Generation)=>a?.pid===b.pid&&a.startedAt===b.startedAt;


export async function shutdownResponsiveBroker(home:string,options:ShutdownOptions={}):Promise<ShutdownResult>{
  const deadline=options.deadline??performance.now()+65000;
  let connection:RpcClient|undefined,observed:Generation|undefined;
  const unknown=(reason:string):ShutdownResult=>({state:'unknown',reason,...(observed?{pid:observed.pid,generation:observed.startedAt}:{})});
  const code=(error:unknown)=>(error as NodeJS.ErrnoException|null)?.code??'broker_shutdown_unconfirmed';
  try{
    const address=ipcAddress(home),token=ipcToken(home);
    try{connection=await connectLocalRpc(address,token,remainingTime(deadline,2000));}
    catch(error){return code(error)==='ENOENT'?{state:'absent'}:unknown(code(error));}
    const ping=await connection.request<{pid?:number;runtime?:{generation?:string}}>('ping',{}, {timeout:remainingTime(deadline,2000)});
    if(typeof ping?.pid!=='number'||!Number.isSafeInteger(ping.pid)||ping.pid<=0||typeof ping.runtime?.generation!=='string'||!ping.runtime.generation)
      return unknown('broker_generation_unknown');
    observed={pid:ping.pid,startedAt:ping.runtime.generation};
    if(same(options.exclude,observed))return unknown('broker_is_caller');
    if(options.expected&&!same(options.expected,observed))return unknown('broker_changed');
    const [actual]=await processAncestors(observed.pid,1,remainingTime(deadline,3000));
    if(!same(actual,observed)||['Z','X'].includes(actual?.state??''))return unknown('broker_generation_unknown');
    const result=await connection.request<{stopping?:boolean;notes?:unknown}>('shutdown',{
      expectedBroker:{pid:observed.pid,generation:observed.startedAt},
      startupToken:options.startupToken,reason:'shutdown',releaseOwned:false
    },{timeout:remainingTime(deadline,60000),mutation:true});
    if(result?.stopping!==true)return unknown('broker_shutdown_unconfirmed');
    return{state:'stopping',pid:observed.pid,generation:observed.startedAt,
      ...(Array.isArray(result.notes)?{notes:result.notes.filter((note):note is string=>typeof note==='string')}:{})};
  }catch(error){return unknown(code(error));}
  finally{connection?.close();}
}
