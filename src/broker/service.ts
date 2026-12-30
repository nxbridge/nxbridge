import {fileWork} from '../shared/workload.js';
import path from 'node:path';
import {z} from 'zod';
import {Store} from '../storage/store.js';
import {createHostAdapters} from './host-adapters.js';
import {BridgeError,describeError} from '../shared/errors.js';
import {bridgeHome,ipcAddress} from '../shared/local-paths.js';
import {ensureHome,removeDanglingCodexSockets} from '../ipc/home.js';
import {ConfigurationReload} from '../config/config-reload.js';
import {installationEnabled,listenServiceBroker,serviceOrigin,requireBrokerUpgradeComplete,type ServiceOrigin} from '../ipc/ipc.js';
import {neutralEnvironmentAsync} from '../process/environment.js';
import {registerRuntimeProcess,runtimeManifest,requireNoOtherBroker} from '../install/runtime-install.js';
import {unlinkSync,existsSync} from 'node:fs';
import {withBrokerStartup,assertStartupReservation,observeStartupReservation} from './broker-startup.js';
import {forgetOwnedProcess,ownedProcesses,registerCurrentProcess} from '../process/owned-processes.js';
import {ResourceHealth,resourceSampler} from './health/resource-health.js';
import {Broker} from './coordinator.js';
import {CustodyHolder} from './custody-holder.js';
import {validateCustodyStartup} from './custody-client.js';
import {releaseSealedBroker,type ParkedCustody} from './broker-custody.js';
import {CUSTODY_ENV,CUSTODY_PROTOCOL,emptyCustodyResult,parseCustodyDescriptor} from './custody-protocol.js';
import {brokerStartupDiagnostics} from './startup-diagnostics.js';
import {STARTUP_SERVING_METHODS} from './startup-routes.js';
import {MEMBER_RULES} from '../integration/member-rules.js';
import {acquireBrokerOwner,brokerEndpointIdentity,sameBrokerEndpoint,removeBrokerEndpoint,type BrokerOwner,type BrokerEndpointIdentity} from './broker-owner.js';
import {delay} from '../shared/time.js';
import {shutdownResponsiveBroker} from './broker-shutdown.js';
import {nativeProcessProbe,probeProcesses,processIdentity} from '../process/process.js';
import {withWindowsIdentitySession} from '../process/windows/windows-identity-session.js';

export async function runService(home=bridgeHome()):Promise<void>{
  if(!installationEnabled(home))return;
  requireBrokerUpgradeComplete(home);
  await ensureHome(home);
  if(!installationEnabled(home))return;
  requireBrokerUpgradeComplete(home);
  let halted=false;
  const halt=()=>{halted=true;},signals:NodeJS.Signals[]=process.platform==='win32'?['SIGINT','SIGTERM','SIGBREAK']:['SIGINT','SIGTERM'];
  for(const signal of signals)process.on(signal,halt);
  let owner:BrokerOwner|undefined;
  let runtime:Awaited<ReturnType<typeof registerRuntimeProcess>>|undefined,ownership:Awaited<ReturnType<typeof registerCurrentProcess>>|undefined;
  try{
    const inherited=z.array(z.object({pid:z.number().int().positive(),startedAt:z.string(),name:z.string()})).safeParse(process.env.NXBRIDGE_SERVICE_ORIGIN?JSON.parse(process.env.NXBRIDGE_SERVICE_ORIGIN):undefined);
    const origin=inherited.success?inherited.data:await serviceOrigin();
    const self=await processIdentity(process.pid),startupToken=process.env.NXBRIDGE_BROKER_STARTUP_TOKEN;

    const entered=await withBrokerStartup(home,origin,async()=>{
      if(halted||!installationEnabled(home))return;
      try{return owner=await acquireBrokerOwner(home,self,{buildId:runtimeManifest()?.buildId});}catch(error){if(error instanceof BridgeError&&error.code==='broker_owner_busy')return;throw error;}
    },startupToken,true);
    if(!entered||!owner)return;
    if(!installationEnabled(home))return;
    requireBrokerUpgradeComplete(home);

    if(!process.env[CUSTODY_ENV])await requireNoOtherBroker(home,self,owner.previous);
    runtime=await registerRuntimeProcess(home,{role:'broker',lockAware:true});
    ownership=ownedProcesses(home).records.find(record=>record.role==='broker'&&record.identity.pid===owner!.record.pid&&record.identity.startedAt===owner!.record.startedAt)??await registerCurrentProcess(home,'broker');
    while(!halted&&installationEnabled(home)){
      requireBrokerUpgradeComplete(home);
      const displaced=await withWindowsIdentitySession(home,()=>serveOwnedBroker(home,owner!,origin,runtime!,ownership!,startupToken));
      if(!displaced||halted)break;

      let lastShutdown=0;
      let stoppedReplacement:{endpoint:BrokerEndpointIdentity;pid:number;startedAt:string}|undefined;
      while(!halted&&installationEnabled(home)){
        requireBrokerUpgradeComplete(home);
        owner.assertCurrent();
        const observed=brokerEndpointIdentity(ipcAddress(home));
        if(!observed)break;
        if(stoppedReplacement&&sameBrokerEndpoint(observed,stoppedReplacement.endpoint)&&
          (await probeProcesses([nativeProcessProbe(stoppedReplacement)],1500))[0]==='dead'){
          removeBrokerEndpoint(observed,owner.assertCurrent);continue;
        }
        if(Date.now()-lastShutdown>=10000){
          lastShutdown=Date.now();
          const result=await shutdownResponsiveBroker(home,{exclude:{pid:owner.record.pid,startedAt:owner.record.startedAt},deadline:performance.now()+2000}).catch(()=>undefined);
          if(result?.state==='stopping'&&result.pid&&result.generation&&sameBrokerEndpoint(brokerEndpointIdentity(observed.address),observed))
            stoppedReplacement={endpoint:observed,pid:result.pid,startedAt:result.generation};
        }
        await delay(1000);
      }
      if(!halted&&installationEnabled(home))await requireNoOtherBroker(home,{pid:owner.record.pid,startedAt:owner.record.startedAt},owner.previous);
    }
  }catch(error){
    if(owner&&owner.record.state!=='released'){
      const code=(error as {code?:string}).code??'broker_start_failed',previous=owner.previous?.failure;
      const count=previous?.code===code&&Date.now()-previous.at<60000?previous.count+1:1;
      owner.record.failure={code,at:Date.now(),count,retryAt:Date.now()+Math.min(30000,1000*2**Math.min(count,5))};
      try{owner.update('degraded',undefined,code);}catch{                         }
    }
    throw error;
  }finally{
    try{if(ownership)forgetOwnedProcess(ownership);if(runtime&&existsSync(runtime.file))unlinkSync(runtime.file);}
    finally{owner?.release();for(const signal of signals)process.off(signal,halt);}
  }
}

async function serveOwnedBroker(home:string,writer:BrokerOwner,origin:ServiceOrigin,runtime:Awaited<ReturnType<typeof registerRuntimeProcess>>,ownership:Awaited<ReturnType<typeof registerCurrentProcess>>,startupToken?:string):Promise<boolean|undefined>{
  const custodyEnv=process.env[CUSTODY_ENV];
  const descriptor=custodyEnv?parseCustodyDescriptor(custodyEnv):undefined;
  const trace=descriptor&&process.platform==='win32'?brokerStartupDiagnostics(home,descriptor.buildId,descriptor.expected):undefined;
  let broker:Broker|undefined,started:Promise<void>|undefined,server:Awaited<ReturnType<typeof listenServiceBroker>>|undefined;
  let store:Store|undefined;
  let holder:CustodyHolder|undefined,sealing:Promise<ParkedCustody>|undefined,stopping:Promise<string[]>|undefined,closeWork:Promise<void>|undefined;
  let irreversible=false,ready=false,fullyStarted=false,closing=false,starting=true;
  let displaced=false,endpoint:BrokerEndpointIdentity|undefined,ownershipWatch:NodeJS.Timeout|undefined;
  let finished!:()=>void;const closed=new Promise<void>(resolve=>{finished=resolve;});
  const signals:NodeJS.Signals[]=process.platform==='win32'?['SIGINT','SIGTERM','SIGBREAK']:['SIGINT','SIGTERM'];
  const closeStore=()=>{store?.close();store=undefined;};
  const close=()=>closeWork??=(async()=>{
    closing=true;
    clearInterval(ownershipWatch);
    try{
      holder?.close();
      await started?.catch(()=>{});await sealing?.catch(()=>{});
      try{if(!irreversible)await(stopping??broker?.stop());}
      finally{

        closeStore();await server?.close();
      }
    }finally{for(const signal of signals)process.off(signal,terminate);finished();}
  })();
  const reportClose=(error:unknown)=>{process.stderr.write('协调器关闭未完成：'+describeError(error)+'\n');process.exitCode=1;};
  const terminate=()=>{
    closing=true;

    if(!starting)void close().catch(reportClose);
  };
  for(const signal of signals)process.on(signal,terminate);
  try{

  delete process.env.NXBRIDGE_BROKER_STARTUP_TOKEN;delete process.env[CUSTODY_ENV];
  const environmentWork=()=>neutralEnvironmentAsync({NXBRIDGE_HOME:home,NXBRIDGE_SERVICE_ORIGIN:process.env.NXBRIDGE_SERVICE_ORIGIN});
  const environment=await(trace?trace.measure('persistent_environment',environmentWork):environmentWork());
  if(closing)return displaced;
  for(const key of Object.keys(process.env))delete process.env[key];Object.assign(process.env,environment.env);
  if(closing)return displaced;
  const validate=()=>validateCustodyStartup(home,descriptor!,startupToken,origin);
  const incoming=descriptor?await(trace?trace.measure('validate_custody',validate):validate()):undefined;
  if(descriptor)await requireNoOtherBroker(home,writer.record,writer.previous,incoming?.claim?descriptor.expected:undefined);
  if(closing)return displaced;
  let custodyResult={...emptyCustodyResult(),held:incoming?.offered??0};
  trace?.mark('listen','begin');
  const checkWriter=()=>{
    fileWork.writerChecks++;
    writer.assertCurrent();
    if(endpoint&&!sameBrokerEndpoint(brokerEndpointIdentity(endpoint.address),endpoint))
      throw new BridgeError('broker_endpoint_changed','公开协调器入口已改变，暂停业务并保留写入权，等待原入口安全退出。');
  };
  const fence=(error:unknown)=>{
    if(closing)return;
    displaced=error instanceof BridgeError&&error.code==='broker_endpoint_changed';
    if(displaced)writer.update('degraded',undefined,'broker_endpoint_changed');
    else process.exitCode=1;
    process.stderr.write('协调器暂停：'+describeError(error)+'\n');
    terminate();
  };
  try{const listening=await withBrokerStartup(home,origin,async()=>closing?undefined:server=await listenServiceBroker(home,async(method,params,socket)=>{
    if(closing)throw new BridgeError('stopping','协调器正在关闭。');
    try{checkWriter();}catch(error){fence(error);throw error;}

    if(!broker||!ready||!fullyStarted&&!STARTUP_SERVING_METHODS.has(method))throw new BridgeError('starting','协调器正在恢复，请稍后重试。');
    if(method==='broker.handoff.prepare'){
      if(closing||stopping||!holder)throw new BridgeError('stopping','协调器正在关闭。');
      if(sealing)throw new BridgeError('handoff_busy','协调器正在交接。');
      return holder.prepare(params);
    }
    if(method==='shutdown'){
      const options=z.object({releaseOwned:z.boolean().default(false),reason:z.enum(['shutdown','uninstall','test_cleanup','external_release']).default('shutdown'),requester:z.object({pid:z.number().int().positive(),command:z.string().max(256)}).optional(),startupToken:z.string().optional(),expectedBroker:z.object({pid:z.number().int().positive(),generation:z.string().optional()}).optional()}).parse(params??{});
      if(options.expectedBroker&&(options.expectedBroker.pid!==process.pid||options.expectedBroker.generation!==undefined&&options.expectedBroker.generation!==runtime?.record.generation))throw new BridgeError('broker_changed','协调器代次已改变，未停止新的协调器。');

      if(options.reason!=='uninstall'||installationEnabled(home))await assertStartupReservation(home,options.startupToken);
      if(sealing||irreversible)throw new BridgeError('handoff_busy','协调器正在交接。');
      if(stopping||closing)throw new BridgeError('stopping','协调器正在关闭。');
      holder?.close();
      const actor=options.reason+(options.requester?' (requester pid '+options.requester.pid+', '+options.requester.command+')':'');
      const {startupToken:_token,...recordedOptions}=options;store!.event('shutdown.requested',recordedOptions);
      const nativeRetirementNotes:import('../storage/process-retirements.js').NativeRetirementNote[]|undefined=options.reason==='uninstall'?[]:undefined;
      stopping=broker.stop(options.releaseOwned,options.reason==='uninstall'?null:{reason:options.reason==='external_release'?'external_release':'broker_shutdown',actor},nativeRetirementNotes);
      try{return{stopping:true,notes:await stopping,...(nativeRetirementNotes?.length?{nativeRetirementNotes}:{})};}
      finally{setTimeout(()=>void close().catch(reportClose),20);}
    }
    const result=await broker.dispatch(method,params,{connected:()=>!socket.destroyed&&socket.writable,connection:socket});
    return method==='ping'?{...result as object,handoff:{protocol:CUSTODY_PROTOCOL,busyPreflight:true,
      upgradeHold:broker.upgradeHold,...custodyResult,...(!fullyStarted?{pending:true}:{})}}:result;

  },writer),startupToken,!descriptor);if(!listening)return false;server=listening;}
  catch(error){
    trace?.mark('listen','failed');
    if(error instanceof BridgeError&&error.code==='already_running')return false;throw error;
  }
  if(closing||!installationEnabled(home))return displaced;
  trace?.mark('listen','end');
  const boundServer=server;
    endpoint=boundServer.identity;
    try{checkWriter();}catch(error){fence(error);return displaced;}
    writer.update('starting',endpoint);
    ownershipWatch=setInterval(()=>{try{checkWriter();}catch(error){fence(error);}},1000);
    trace?.mark('register','end',undefined,runtime.record.generation);
    if(descriptor){

      const {updater,expiresAt}=descriptor;
      const [state]=await probeProcesses([nativeProcessProbe(updater)]);
      if(state!=='alive'||Date.now()>=expiresAt||observeStartupReservation(home,startupToken!,updater)!=='current')
        throw new BridgeError('broker_reservation_lost','无法确认更新者仍持有交接启动预约，未打开协调器账本。');
    }
    if(closing||!installationEnabled(home))return displaced;
    checkWriter();
    store=Store.openBroker(path.join(home,'nxbridge.db'));
    await store.prepareMemberships(checkWriter);
    if(closing)return displaced;
    const configurationReload=new ConfigurationReload(home),config=configurationReload.load();
    const removedSockets=removeDanglingCodexSockets(home);if(removedSockets.length)store.event('socket.dangling.cleaned',{paths:removedSockets});
    if(closing)return displaced;
    const windowsIndependent=process.platform!=='win32'||ownedProcesses(home).records.some(value=>value.role==='broker'&&value.windowsIndependent&&value.identity.pid===process.pid&&value.identity.startedAt===ownership!.identity.startedAt);
    const resources=new ResourceHealth(resourceSampler(home));
    broker=new Broker(store,config,createHostAdapters({config,home,startupBroker:{pid:ownership.identity.pid,startedAt:ownership.identity.startedAt,generationFormat:ownership.identity.generationFormat}}),home,origin,{entry:runtime.record.entry,generation:runtime.record.generation,buildId:runtime.record.buildId,windowsIndependent},resources,configurationReload,()=>holder?.inProgress===true);
    broker.installRoomSupport(MEMBER_RULES,true);
    holder=new CustodyHolder(home,ownership.identity,options=>{
      if(closing||stopping)throw new BridgeError('stopping','协调器正在关闭。');
      const pending=(async()=>{
        const parked=await broker!.sealForHandoff({...options,commit:()=>{
          if(closing||stopping)throw new BridgeError('stopping','协调器正在关闭。');
          checkWriter();options.commit();irreversible=true;
        }});
        store=undefined;clearInterval(ownershipWatch);
        return releaseSealedBroker(parked,boundServer,writer);
      })();
      sealing=pending;
      return pending.finally(()=>{sealing=undefined;});
    },terminate,true);
    const claim=async()=>incoming?.claim?.();
    const acquisition=await(trace?trace.measure('claim',claim):claim());
    if(acquisition)custodyResult=acquisition.result;
    if(closing){acquisition?.close();return displaced;}

    started=broker.start(acquisition,trace,()=>{ready=true;});await started;
    if(closing)return displaced;
    writer.update('serving',endpoint);
    trace?.mark('ready','end',undefined,runtime.record.generation);
    fullyStarted=true;
  }catch(error){closing=true;trace?.mark('startup','failed');throw error;}
  finally{
    starting=false;
    try{trace?.finish();}catch(error){closing=true;throw error;}
    finally{if(closing||!fullyStarted)await close().catch(reportClose);}
  }

  if(fullyStarted)await closed;
  return displaced;
}
