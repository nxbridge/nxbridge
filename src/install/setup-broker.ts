import {embeddedSource} from "../shared/embedded-source.js";
import {reserveBrokerStartup,startupReservationDeadline,type StartupReservation} from '../broker/broker-startup.js';
import {createRequire} from 'node:module';
import path from 'node:path';
import {custodyCall} from '../broker/custody-client.js';
import {verifiedUpgrade} from '../broker/upgrade-fence.js';
import {recoverLegacyBrokers} from '../broker/broker-legacy-control.js';
import {brokerEndpointIdentity,probeBrokerOwner,remountedBrokerEndpoint,sameBrokerEndpoint} from '../broker/broker-owner.js';
import {shutdownResponsiveBroker} from '../broker/broker-shutdown.js';
import {custodyUpdaterUnconfirmed} from '../shared/custody-rejection.js';
import {CUSTODY_MANIFEST_ENTRY,CUSTODY_PROTOCOL,custodyDeadlines,emptyCustodyResult,parseCustodyDescriptor,sameGeneration,type CustodyDescriptor,type CustodyGeneration,type CustodyResult,type SealedCustody} from '../broker/custody-protocol.js';
import type {brokerCall} from '../ipc/ipc.js';
import {sameBrokerUpgrade,type BrokerUpgradePending} from '../ipc/broker-upgrade.js';
import {nativeProcessProbe,processIdentity,probeProcesses} from '../process/process.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {delay} from '../shared/time.js';
import {remainingTime} from '../shared/time-budget.js';
import {ipcAddress} from '../shared/local-paths.js';
import type {RuntimeManifest} from './runtime-install.js';
import {brokerUpdateDiagnostics,brokerUpdateError,brokerUpdateFailure,type BrokerUpdateFailure} from './broker-update-diagnostics.js';

type Ping={pid:number;runtime?:{generation?:string;buildId?:string;windowsIndependent?:boolean};handoff?:{protocol:number;pending?:boolean;busyPreflight?:boolean;upgradeHold?:BrokerUpgradePending}&CustodyResult};
type ServingGeneration={pid:number;generation?:string;buildId?:string};
export type BrokerUpdate={restarted:boolean;originalServing?:true;brokerUpgradePending?:true;brokerUpgradeUnconfirmed?:true;legacySeal?:true;upgradeHeld?:true;servingGeneration:ServingGeneration|null;handoff:{supported:boolean|null}&CustodyResult;legacyStopped?:ServingGeneration[];windowsIndependent?:boolean;error?:unknown;failure?:BrokerUpdateFailure;traceLog?:string;traceError?:string;retryCommand?:string};
type UpdateOptions={
  repairLegacy?:boolean;shutdown?:typeof shutdownResponsiveBroker;
  startup?:StartupReservation;pending?:BrokerUpgradePending;onLegacyCleared?:()=>void|Promise<void>;
};
const unconfirmed=(error:unknown)=>['ENOENT','ECONNREFUSED','ECONNRESET','EPIPE','broker_timeout','timeout','disconnected','starting','stopping','rpc_backpressure'].includes((error as NodeJS.ErrnoException).code??'');
const generation=(value:Ping):ServingGeneration=>({pid:value.pid,generation:value.runtime?.generation,buildId:value.runtime?.buildId});
const probe=(identity:CustodyGeneration,timeout=1500)=>probeProcesses([nativeProcessProbe(identity)],timeout).then(([state])=>state);

async function waitForLegacyQuestions(home:string,reservation:StartupReservation,updater:CustodyGeneration,progress?:(message:string)=>void):Promise<void>{
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  let read:InstanceType<typeof DatabaseSync>|undefined;
  const pending=()=>read!.prepare(                          embeddedSource("sql", `SELECT max(expires_at) AS expiry,count(*) AS n FROM questions WHERE status IN ('pending','awaiting_user')`)).get() as {expiry:number|null;n:number};
  const deferred=()=>brokerUpdateError('handoff_legacy_wait');
  try{

    read=new DatabaseSync(path.join(home,'nxbridge.db'),{readOnly:true,timeout:0});
    let active=pending();if(!active.n)return;
    const reservedUntil=await startupReservationDeadline(home,reservation.token,updater);
    const deadline=performance.now()+Math.min((active.expiry??Date.now())-Date.now(),reservedUntil-Date.now()-75000);
    if(deadline>performance.now())progress?.('正在等待旧协调器的问题结束，等待期限沿用原问题和本次启动预约。');
    while(active.n&&performance.now()<deadline){
      await delay(Math.min(400,Math.max(0,deadline-performance.now())));active=pending();
    }

    if(active.n)throw deferred();
  }catch(error){
    if(error instanceof BridgeError)throw error;
    throw brokerUpdateError('handoff_legacy_unverified');
  }finally{read?.close();}
}

export async function updateBroker(home:string,{buildId,files}:RuntimeManifest,broker:typeof brokerCall,backgroundPreflight?:()=>Promise<void>,progress?:(message:string)=>void,options:UpdateOptions={}):Promise<BrokerUpdate>{
  const result:BrokerUpdate={restarted:false,servingGeneration:null,handoff:{supported:null,...emptyCustodyResult()}};
  const trace=brokerUpdateDiagnostics(home,buildId);
  let phase='preflight';
  const checkpoint=(next:string,details:Record<string,unknown>={})=>{
    phase=next;
    const value=trace.mark(phase,details);
    progress?.('协调器更新进度 '+JSON.stringify(value));
  };
  let reservation:StartupReservation|undefined,descriptor:CustodyDescriptor|undefined;
  let started=false,old:CustodyGeneration|undefined;
  const read=()=>broker<Ping>('ping',{}, {home,start:false});
  const recordServing=(value:Ping)=>{result.servingGeneration=generation(value);result.windowsIndependent=value.runtime?.windowsIndependent;};
  try{
    checkpoint('preflight',{updaterPid:process.pid});
    await backgroundPreflight?.();
    const updater=await processIdentity(process.pid);
    reservation=options.startup??await reserveBrokerStartup(home,updater);
    if(options.startup)await reservation.assertCurrent();
    trace.reserved();
    checkpoint('reserved',{updaterPid:updater.pid,updaterGeneration:updater.startedAt});
    let oldError:unknown;
    const before=await trace.measure(phase,'old_ping',read).catch(error=>{if(!unconfirmed(error))throw error;oldError=error;});
    old=before?{pid:before.pid,startedAt:before.runtime?.generation??''}:undefined;
    if(before)recordServing(before);
    if(old&&(!Number.isSafeInteger(old.pid)||old.pid<=0||!old.startedAt))throw brokerUpdateError('broker_generation_unknown');
    if(before?.handoff!==undefined&&before.handoff?.protocol!==CUSTODY_PROTOCOL)throw brokerUpdateError('handoff_unsupported');
    if(before?.handoff?.protocol===CUSTODY_PROTOCOL){
      result.handoff.supported=true;
      if(!files[CUSTODY_MANIFEST_ENTRY])throw brokerUpdateError('handoff_candidate_unsupported');
    }
    const owner=probeBrokerOwner(home);
    if(owner.state==='held'&&(!old||!owner.owner||!sameGeneration(old,owner.owner)))
      throw brokerUpdateError(old?'broker_owner_unverified':'broker_owner_busy');
    const refused=(oldError as NodeJS.ErrnoException|undefined)?.code==='ECONNREFUSED';
    let endpointCleaned=false;
    const legacy=await trace.measure(phase,'legacy_records',()=>recoverLegacyBrokers(home,{
      startup:reservation!,updater,serving:old,apply:options.repairLegacy!==false,
      refused,onEndpointCleaned:()=>{endpointCleaned=true;},
      onStopped:({pid,startedAt,buildId})=>(result.legacyStopped??=[]).push({pid,generation:startedAt,buildId})
    }));
    if(legacy.length)checkpoint('legacy_repaired',{stopped:legacy.map(({pid,startedAt})=>({pid,generation:startedAt}))});

    if(!before&&oldError&&!legacy.length&&!endpointCleaned){
      const endpoint=brokerEndpointIdentity(ipcAddress(home));
      const absent=!endpoint&&(oldError as NodeJS.ErrnoException).code==='ENOENT';
      const inherited=owner.state==='available'&&(sameBrokerEndpoint(owner.owner?.endpoint,endpoint)||
        refused&&remountedBrokerEndpoint(owner.owner,endpoint)==='previous');
      if(!absent&&!inherited)throw oldError;
    }
    let launch:SealedCustody|undefined,deadline:number|undefined;
    if(before&&old){
      if(before.handoff?.protocol===CUSTODY_PROTOCOL){
        checkpoint('prepare',{old:result.servingGeneration});
        let readiness:{phase:string;offered:number}|undefined,sealSent=false;
        try{
          const prepareDeadline=performance.now()+5000;
          const prepareRequest={protocol:CUSTODY_PROTOCOL,expected:old,updater,buildId,startupToken:reservation.token};
          const prepare=(operation:string)=>trace.measure(phase,operation,()=>broker('broker.handoff.prepare',prepareRequest,{home,start:false,mutation:true,deadline:prepareDeadline,timeout:remainingTime(prepareDeadline,5000)}));
          let prepared:unknown;
          try{prepared=await prepare('prepare');}
          catch(error){
            if(!custodyUpdaterUnconfirmed(error))throw error;
            const current=await trace.measure(phase,'prepare_retry_ping',()=>broker<Ping>('ping',{}, {home,start:false,deadline:prepareDeadline,timeout:remainingTime(prepareDeadline,2000)}));
            if(!sameGeneration({pid:current.pid,startedAt:current.runtime?.generation??''},old)||current.handoff?.protocol!==CUSTODY_PROTOCOL)throw brokerUpdateError('broker_changed');
            await reservation.assertCurrent(prepareDeadline);
            prepared=await prepare('prepare_retry');
          }
          descriptor=parseCustodyDescriptor(prepared);
          if(!sameGeneration(descriptor.expected,old)||!sameGeneration(descriptor.updater,updater)||descriptor.buildId!==buildId)
            throw brokerUpdateError('handoff_descriptor_invalid');
          const cutover=custodyDeadlines(descriptor.expiresAt);
          deadline=cutover.deadline;
          checkpoint('seal',{old:result.servingGeneration,expiresAt:descriptor.expiresAt});
          readiness=await custodyCall(home,descriptor,'seal',cutover.acquisitionDeadline,45000,()=>{sealSent=true;});
        }catch(error){
          const busy=error instanceof DeliveryError&&error.code==='handoff_busy'&&!error.uncertain;
          const unknown=error instanceof DeliveryError&&error.uncertain||deadline!==undefined&&unconfirmed(error);

          if(descriptor&&deadline!==undefined&&!busy)
            readiness=await custodyCall<typeof readiness>(home,descriptor,'status',deadline).catch(()=>undefined);
          const dead=readiness?.phase!=='sealed'&&descriptor&&deadline!==undefined&&unknown&&await probe(old)==='dead';
          if(!dead&&readiness?.phase!=='sealed'&&(busy||unknown)&&options.pending?.buildId===buildId){
            if(sealSent&&!before.handoff.busyPreflight)result.legacySeal=true;
            if(unknown&&descriptor)result.brokerUpgradeUnconfirmed=true;
            const current=await broker<Ping>('ping',{}, {home,start:false,timeout:2000}).catch(()=>undefined);
            await reservation.assertCurrent();
            const intent=verifiedUpgrade(home,current?.runtime?.buildId);
            const sameOwner=current&&current.pid===old.pid&&current.runtime?.generation===old.startedAt&&current.runtime.buildId===before.runtime?.buildId;
            if((sameOwner||descriptor&&unknown&&!current)&&sameBrokerUpgrade(options.pending,intent)){
              if(current)recordServing(current);else result.servingGeneration=null;

              if(busy&&descriptor){
                result.brokerUpgradePending=true;
                if(!result.legacySeal&&sameBrokerUpgrade(options.pending,current?.handoff?.upgradeHold))result.upgradeHeld=true;
              }
              else result.brokerUpgradeUnconfirmed=true;
              checkpoint(result.brokerUpgradePending?'deferred':'unconfirmed',{serving:result.servingGeneration});
              return result;
            }
            throw error;
          }
          if(readiness?.phase!=='sealed'){
            if(!descriptor||deadline===undefined||!dead&&await probe(old)!=='dead')throw error;
            readiness=undefined;
            deadline=undefined;
          }
        }
        if(readiness){
          if(readiness.phase!=='sealed'||!descriptor)throw brokerUpdateError('handoff_not_ready');
          result.handoff.held=readiness.offered;
          launch={descriptor,startupToken:reservation.token};
        }
      }else{
        result.handoff.supported=false;
        checkpoint('legacy_drain',{old:result.servingGeneration});
        await waitForLegacyQuestions(home,reservation,updater,progress);
        const stopped=await(options.shutdown??shutdownResponsiveBroker)(home,{expected:old,startupToken:reservation.token});
        if(stopped.state!=='stopping'&&await probe(old)!=='dead')throw brokerUpdateError('broker_shutdown_unconfirmed');
        const confirmation=performance.now()+15000;
        while(await probe(old,remainingTime(confirmation,1500))!=='dead')await delay(remainingTime(confirmation,200));
        (result.legacyStopped??=[]).push({pid:old.pid,generation:old.startedAt,buildId:before.runtime?.buildId});
      }
    }
    await reservation.assertCurrent();
    if(endpointCleaned&&(brokerEndpointIdentity(ipcAddress(home))||probeBrokerOwner(home).state!=='available'))
      throw brokerUpdateError('broker_changed');
    await options.onLegacyCleared?.();
    started=true;
    checkpoint('wait_ready',{old:result.servingGeneration,offered:result.handoff.held,withCustody:!!launch});
    let after:Ping|undefined,serving:ServingGeneration;
    try{
      after=await broker<Ping>('ping',{}, {home,reserved:true,custody:launch,deadline});
      serving=generation(after);
    }catch(error){


      if(!launch||deadline===undefined||!(error instanceof BridgeError&&error.code==='broker_start_failed'))throw error;
      const writer=probeBrokerOwner(home),current=writer.owner;
      if(writer.state!=='held'||!current||current.buildId!==buildId||sameGeneration(current,launch.descriptor.expected)||
        current.state!=='starting'&&current.state!=='serving')throw error;
      serving={pid:current.pid,generation:current.startedAt,buildId};
    }
    const settledBy=deadline??performance.now()+30000;

    while(!after||after.handoff?.pending){

      if(!launch&&after?.handoff?.protocol===CUSTODY_PROTOCOL&&after.runtime?.buildId===buildId)
        result.handoff.held=after.handoff.held+(after.handoff.pendingRoutes??0);
      await delay(remainingTime(settledBy,100));
      try{after=await broker<Ping>('ping',{}, {home,start:false,deadline:settledBy,timeout:remainingTime(settledBy,1500)});}
      catch(error){

        const code=(error as {code?:string}|null)?.code;
        if(code==='timeout'||code==='broker_timeout'||code==='starting')continue;
        if(!after&&(code==='ENOENT'||code==='ECONNREFUSED')){
          const writer=probeBrokerOwner(home);
          if(writer.state==='held'&&writer.owner?.state==='starting'&&writer.owner.pid===serving.pid&&writer.owner.startedAt===serving.generation)continue;
        }
        throw error;
      }
      if(after.pid!==serving.pid||after.runtime?.generation!==serving.generation)
        throw brokerUpdateError('broker_changed');
    }
    recordServing(after);
    if(after.runtime?.buildId!==buildId||!after.runtime.generation||before&&after.runtime.generation===before.runtime?.generation&&after.pid===before.pid)
      throw brokerUpdateError('broker_update_unconfirmed');
    result.restarted=true;
    if(after.handoff?.protocol===CUSTODY_PROTOCOL){
      result.handoff.supported??=true;
      result.handoff.used=after.handoff.used;result.handoff.transferred=after.handoff.transferred;
      const pending=after.handoff.pendingRoutes??0;
      if(pending)result.handoff.pendingRoutes=pending;
      result.handoff.held=Math.max(result.handoff.held-result.handoff.transferred-pending,after.handoff.held);
    }
    checkpoint('ready',{serving:result.servingGeneration,handoff:result.handoff});
  }catch(error){
    result.error=error;
    result.failure=brokerUpdateFailure(phase,error);
    checkpoint(result.brokerUpgradeUnconfirmed?'unconfirmed':'failed',{failedAt:phase,code:result.failure.code,observed:result.servingGeneration,handoff:result.handoff,
      ...(process.platform==='win32'&&descriptor&&started?{startupLog:true}:{})});
    if(error instanceof BridgeError&&['handoff_legacy_wait','handoff_legacy_unverified'].includes(error.code))result.retryCommand='nxbridge update';
    if(error instanceof BridgeError&&error.code==='broker_legacy_repair_required')result.retryCommand='nxbridge update';
    if(descriptor&&!started){
      const {deadline}=custodyDeadlines(descriptor.expiresAt);
      await custodyCall(home,descriptor,'abort',deadline).catch(()=>{});
    }

    await read().then(value=>{
      recordServing(value);
      if(old&&value.pid===old.pid&&value.runtime?.generation===old.startedAt)result.originalServing=true;
    },()=>{result.servingGeneration=null;result.windowsIndependent=undefined;});
    trace.mark('observed',{serving:result.servingGeneration});
  }finally{

    try{Object.assign(result,await trace.finish());}finally{if(!options.startup)await reservation?.();}
  }
  return result;
}
