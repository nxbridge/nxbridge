import {activeRuntime,ownsRuntime,runtimeManifest} from '../install/runtime-install.js';
import {connectLocalRpc} from '../ipc/ipc.js';
import type {RpcClient} from '../ipc/rpc.js';
import {nativeProcessProbe,processIdentity,probeProcesses} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';
import {sameDirectory} from '../shared/files.js';
import {CLI_PATH} from '../shared/package-location.js';
import {remainingTime} from '../shared/time-budget.js';
import type {CustodyAcquisition,CustodyOffer} from './broker-custody.js';
import {startupReservationDeadline} from './broker-startup.js';
import {custodyAddress,custodyDeadlines,CUSTODY_MANIFEST_ENTRY,emptyCustodyResult,sameGeneration,type CustodyDescriptor,type CustodyGeneration,type CustodyResult} from './custody-protocol.js';

async function connectCustody(home:string,descriptor:CustodyDescriptor,deadline:number):Promise<RpcClient>{
  const address=custodyAddress(home,descriptor.updateId);
  return connectLocalRpc(address,descriptor.ticket,remainingTime(deadline,2000),2*1024*1024);
}

export async function custodyCall<T>(home:string,descriptor:CustodyDescriptor,method:'status'|'seal'|'abort',deadline:number,timeout=1500,writeAhead?:()=>void):Promise<T>{
  const rpc=await connectCustody(home,descriptor,deadline);
  try{return await rpc.request<T>(method,{}, {timeout:remainingTime(deadline,timeout),writeAhead});}finally{rpc.close();}
}

const invalid=()=>new BridgeError('handoff_descriptor_invalid','协调器交接凭据或候选运行时已改变。');

export async function validateCustodyStartup(home:string,descriptor:CustodyDescriptor,token:string|undefined,origin:CustodyGeneration[]):Promise<{offered:number;claim?:()=>Promise<SuccessorCustody|undefined>}>{
  const pointer=activeRuntime(home);
  const running=runtimeManifest();
  if(!token||!pointer||pointer.buildId!==descriptor.buildId||running?.buildId!==descriptor.buildId||!running.files[CUSTODY_MANIFEST_ENTRY]||
    !ownsRuntime(home,pointer.directory)||!sameDirectory(pointer.entry,CLI_PATH)||!origin.some(identity=>sameGeneration(identity,descriptor.updater)))throw invalid();
  const reservedUntil=await startupReservationDeadline(home,token,descriptor.updater);
  if(reservedUntil<descriptor.expiresAt)throw invalid();
  const {deadline}=custodyDeadlines(descriptor.expiresAt);
  let offered=0;
  try{
    const status=await custodyCall<{phase:string;offered:number}>(home,descriptor,'status',deadline);
    if(status.phase!=='sealed')throw invalid();
    offered=status.offered;
  }catch(error){
    const [state]=await probeProcesses([nativeProcessProbe(descriptor.expected)]);
    if(state==='dead')return{offered};
    throw error;
  }
  return{offered,claim:async()=>{

    const identity=await processIdentity(process.pid);
    return SuccessorCustody.claim(home,descriptor,identity);
  }};
}

export class SuccessorCustody implements CustodyAcquisition {
  readonly signal:AbortSignal;
  readonly result:CustodyResult=emptyCustodyResult();
  readonly offers:readonly CustodyOffer[];
  private readonly deadline:number;
  private readonly acquisitionDeadline:number;
  private readonly timer:NodeJS.Timeout;
  private readonly stopped=new AbortController();
  private readonly pending:Set<string>;
  private inflight=0;
  private readonly waiting:(()=>void)[]=[];

  static async claim(home:string,descriptor:CustodyDescriptor,identity:CustodyGeneration):Promise<SuccessorCustody|undefined>{
    const {acquisitionDeadline}=custodyDeadlines(descriptor.expiresAt);
    let rpc:RpcClient|undefined;
    try{
      rpc=await connectCustody(home,descriptor,acquisitionDeadline);
      const {offers}=await rpc.request<{offers:CustodyOffer[]}>('claim',{identity,buildId:descriptor.buildId},{timeout:remainingTime(acquisitionDeadline,3000)});
      return new SuccessorCustody(descriptor,rpc,offers);
    }catch{rpc?.close();return;}
  }

  private constructor(descriptor:CustodyDescriptor,private rpc:RpcClient,offers:CustodyOffer[]){
    const {deadline,acquisitionDeadline}=custodyDeadlines(descriptor.expiresAt);
    this.deadline=deadline;this.acquisitionDeadline=acquisitionDeadline;this.offers=offers;
    this.signal=this.stopped.signal;this.result.used=true;
    this.pending=new Set(offers.map(offer=>offer.id));
    if(this.pending.size)this.result.pendingRoutes=this.pending.size;
    this.timer=setTimeout(()=>this.stopped.abort(),Math.max(0,acquisitionDeadline-performance.now()));
    rpc.once('disconnected',()=>this.stopped.abort());
  }


  private async request<T>(method:string,params:unknown,deadline:number):Promise<T>{
    if(this.inflight>=16)await new Promise<void>(resolve=>this.waiting.push(resolve));
    else this.inflight++;
    try{return await this.rpc.request<T>(method,params,{timeout:remainingTime(deadline,1500)});}
    finally{
      const next=this.waiting.shift();
      if(next)next();else this.inflight--;
    }
  }

  async verify(id:string):Promise<boolean>{
    if(this.signal.aborted)return false;
    try{return (await this.request<{live:boolean}>('verify',{id},this.acquisitionDeadline)).live&&!this.signal.aborted;}
    catch{return false;}
  }

  async resolve(ids:readonly string[],outcome:'transferred'|'held'):Promise<void>{
    if(!ids.length)return;
    const deadline=outcome==='transferred'?this.acquisitionDeadline:this.deadline;
    const send=()=>this.request('resolve',{ids,outcome},deadline);
    try{await send();}
    catch(error){

      if(this.rpc.closed||(error as {code?:string}).code!=='timeout')throw error;
      await send();
    }
  }

  settled(ids:readonly string[],outcome:'transferred'|'held'):void{
    for(const id of ids)if(this.pending.delete(id))this.result[outcome]++;
    if(this.pending.size)this.result.pendingRoutes=this.pending.size;
    else delete this.result.pendingRoutes;
  }
  close():void{
    clearTimeout(this.timer);this.stopped.abort();this.rpc.close();
    if(this.pending.size)this.settled([...this.pending],'held');
  }
}
