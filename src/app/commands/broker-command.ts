import {lstatSync} from 'node:fs';
import {brokerEndpointIdentity,probeBrokerOwner,remountedBrokerEndpoint,sameBrokerEndpoint} from '../../broker/broker-owner.js';
import {linuxAddressBound} from '../../ipc/unix-socket.js';
import {ownerFileIdentity,stopBrokerOwner,waitForBrokerExit} from '../../broker/broker-owner-control.js';
import {inspectLegacyBrokers,legacyBrokerView,verifyBrokerConstruction} from '../../broker/broker-legacy.js';
import {recoverLegacyBrokers} from '../../broker/broker-legacy-control.js';
import {shutdownResponsiveBroker} from '../../broker/broker-shutdown.js';
import {reserveBrokerStartup,type StartupReservation} from '../../broker/broker-startup.js';
import {activeRuntime,pendingBrokerRuntime,runtimeManifest} from '../../install/runtime-install.js';
import {clearUpgradeRetry,updateStep} from '../../ipc/broker-upgrade-retry.js';
import {scheduleBrokerUpgradeResume} from '../../ipc/broker-upgrade-trigger.js';
import {updateBroker} from '../../install/setup-broker.js';
import {brokerCall,installationEnabled} from '../../ipc/ipc.js';
import {clearBrokerUpgradePending,readBrokerUpgradePending} from '../../ipc/broker-upgrade.js';
import {preflightIpcTokenRepair,repairIpcToken} from '../../install/ipc-token-repair.js';
import {ipcTokenFile} from '../../ipc/token.js';
import {verifyBackgroundContext} from '../../hosts/background-preflight.js';
import {generationFormat,processIdentity} from '../../process/process.js';
import {ownedProcessState,type OwnedIdentity} from '../../process/process-stop.js';
import {BridgeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import {bridgeHome,ipcAddress} from '../../shared/local-paths.js';
import {CLI_PATH} from '../../shared/package-location.js';
import {buildRepairVerdict} from './doctor-verdict.js';
import {formatBrokerProgressLine} from '../cli-output.js';

type Serving=OwnedIdentity&{buildId?:string};
const code=(error:unknown)=>(error as NodeJS.ErrnoException|null)?.code??'broker_unverified';
const same=(a:OwnedIdentity|undefined,b:OwnedIdentity|undefined)=>!!a&&!!b&&a.pid===b.pid&&a.startedAt===b.startedAt;

export async function observe(home:string){
  const transport=await brokerCall<{pid:number;runtime?:{generation?:string;buildId?:string}}>('ping',{}, {home,start:false,timeout:1500})
    .then(value=>{
      if(!Number.isSafeInteger(value?.pid)||value.pid<=0||typeof value.runtime?.generation!=='string'||!value.runtime.generation)
        throw new BridgeError('broker_generation_unknown','协调器没有返回可核验的代次。');
      return{serving:{pid:value.pid,startedAt:value.runtime.generation,buildId:value.runtime.buildId}};
    }).catch(error=>({error:code(error),serving:undefined}));
  const lock=(()=>{
    try{
      const fileIdentity=ownerFileIdentity(home),observed=probeBrokerOwner(home);
      if(fileIdentity!==ownerFileIdentity(home))throw new BridgeError('broker_owner_changed','读取期间写入权文件已经改变。');
      return{...observed,fileIdentity};
    }catch(error){return{state:'unknown' as const,reason:code(error),owner:undefined,fileIdentity:undefined};}
  })();
  const {owner}=lock;
  const {serving}=transport;
  const error='error' in transport?transport.error:undefined;
  const attributed=owner&&same(owner,serving);
  let state='unknown';
  if(lock.state==='held'){
    if(serving)state=attributed?'serving':'conflict';
    else state=owner?.state==='starting'||owner?.state==='degraded'?owner.state:'unreachable';
  }else if(lock.state!=='unknown'){
    if(serving)state='legacy';
    else try{
      const endpoint=brokerEndpointIdentity(ipcAddress(home));
      if(error==='ENOENT'&&!endpoint||sameBrokerEndpoint(owner?.endpoint,endpoint))state='offline';
    }catch{                   }
  }
  return{state,enabled:installationEnabled(home),serving,lock,...(error?{ipcError:error}:{})};
}

async function gracefulStop(home:string,serving:Serving,startup:StartupReservation):Promise<void>{
  const stopped=await shutdownResponsiveBroker(home,{expected:serving,startupToken:startup.token});
  if(stopped.state!=='stopping'&&await ownedProcessState({generationFormat,...serving})!=='dead')
    throw new BridgeError(stopped.reason??'broker_shutdown_unconfirmed','未确认原协调器接受停止请求。');
  await waitForBrokerExit(home,serving,performance.now()+15000);
}

export async function brokerCommand(args:string[],home=bridgeHome()):Promise<unknown>{
  const [operation]=args;
  if(args.length!==1||operation!=='status'&&operation!=='stop'&&operation!=='restart')
    throw new BridgeError('invalid_arguments','用法为 nxbridge broker status|stop|restart。停止后，钩子和客户端仍可按需启动协调器。');
  if(operation==='status')return observe(home);
  if(operation==='restart'){
    const active=activeRuntime(home),manifest=active&&runtimeManifest(active.directory);
    if(!manifest||manifest.buildId!==active?.buildId)
      throw new BridgeError('broker_runtime_unverified','无法核验本次安装的协调器版本，请先完成 nxbridge setup。');
    const {error,...result}=await updateBroker(home,manifest,brokerCall,process.platform==='win32'?()=>verifyBackgroundContext(home):undefined,
      message=>{const line=process.stderr.isTTY?formatBrokerProgressLine(message):message;if(line)process.stderr.write(line+'\n');},{repairLegacy:false});
    return{...result,...(error?{error:result.failure?.code??'broker_restart_unconfirmed'}:{})};
  }
  const initial=await observe(home);
  if(initial.state==='offline')return{stopped:false,state:'offline'};
  const updater=await processIdentity(process.pid),startup=await reserveBrokerStartup(home,updater);
  try{
    const current=await observe(home);
    if(current.state==='offline')return{stopped:false,state:'offline'};
    if(!current.serving||current.state!=='serving'&&current.state!=='legacy')
      throw new BridgeError('broker_shutdown_unconfirmed','协调器未响应或代次不明确，请运行 nxbridge repair 查看。');
    await gracefulStop(home,current.serving,startup);
    return{stopped:true,generation:current.serving};
  }finally{await startup();}
}

export async function previewBrokerOwner(home:string,initial:Awaited<ReturnType<typeof observe>>,deadline:number){
  const owner=initial.lock.state==='held'&&initial.state!=='serving'?initial.lock.owner:undefined;
  if(owner)return{pid:owner.pid,startedAt:owner.startedAt,verified:await verifyBrokerConstruction(home,owner,deadline).catch(()=>false)};
}

export async function repairCommand(args:string[],home=bridgeHome()):Promise<unknown>{
  let apply=false,member:string|undefined,json=false;
  for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(arg==='--apply'&&!apply){apply=true;continue;}
    if(arg==='--json'&&!json){json=true;continue;}
    if(arg==='--member'&&!member&&args[i+1]&&!args[i+1]!.startsWith('-')){member=args[++i];continue;}
    throw new BridgeError('invalid_arguments','用法为 nxbridge repair [--member <托管成员 ID>] [--apply] [--json]。');
  }
  const withVerdict=(value:Record<string,unknown>)=>({...value,verdict:buildRepairVerdict(value)});
  if(member)return withVerdict(await brokerCall<Record<string,unknown>>('runtime.repair',{peer_id:member,apply},{home,start:false,mutation:apply,timeout:30000}));
  const initial=await observe(home);
  if(!apply){
    const ownerRecovery=await previewBrokerOwner(home,initial,performance.now()+5000);
    const address=ipcAddress(home);
    const candidate=initial.lock.state==='available'&&initial.ipcError==='ECONNREFUSED'&&
      remountedBrokerEndpoint(initial.lock.owner,brokerEndpointIdentity(address));
    const legacy=await inspectLegacyBrokers(home,{exclude:initial.serving,resources:true,ledgerMustBeClosed:!!candidate});
    const remounted=candidate&&!legacy.verified.length&&!legacy.unverified.length&&!linuxAddressBound(address);
    return withVerdict({preview:true,broker:initial,ownerRecovery,...(remounted?{remounted:true}:{}),
      legacy:{verified:legacy.verified.map(legacyBrokerView),unverified:legacy.unverified}});
  }
  const active=activeRuntime(home);
  if(!active&&!lstatSync(ipcTokenFile(home),{throwIfNoEntry:false}))
    throw new BridgeError('broker_runtime_unverified','未找到 nxbridge 安装，请先运行 nxbridge setup。');
  if(active&&!sameDirectory(active.entry,CLI_PATH))
    throw new BridgeError('broker_runtime_unverified','当前命令与已安装的协调器版本不一致，请运行 nxbridge update。');
  const updater=await processIdentity(process.pid),startup=await reserveBrokerStartup(home,updater);
  const legacyStopped:ReturnType<typeof legacyBrokerView>[]=[],stopped:{owner?:OwnedIdentity}={};
  try{
    let current=await observe(home);
    if(current.lock.state==='unknown')throw new BridgeError('broker_owner_unverified','无法核验协调器锁，修复等待确认。');
    if(current.lock.state==='held'&&current.state!=='serving'){
      if(!current.lock.owner)throw new BridgeError('broker_owner_unverified','写入权记录尚未就绪，修复等待确认。');
      const {pid,startedAt}=current.lock.owner;
      await stopBrokerOwner(home,current.lock.owner,current.lock.fileIdentity,{startup,updater});
      stopped.owner={pid,startedAt};
      current=await observe(home);
    }
    let endpointCleaned=false;
    await recoverLegacyBrokers(home,{startup,updater,serving:current.serving,apply:true,refused:current.ipcError==='ECONNREFUSED',
      onEndpointCleaned:()=>{endpointCleaned=true;},onStopped:value=>legacyStopped.push(legacyBrokerView(value))});
    if(current.state==='legacy'&&current.serving){
      await gracefulStop(home,current.serving,startup);
      stopped.owner=current.serving;
    }
    if(current.ipcError==='ipc_token_invalid'&&await preflightIpcTokenRepair(home,true))await repairIpcToken(home,startup,true);
    const ready=await observe(home);
    if(endpointCleaned&&(ready.ipcError!=='ENOENT'||ready.lock.state!=='available'||brokerEndpointIdentity(ipcAddress(home))))
      throw new BridgeError('broker_changed','清理后出现新的连接文件或写入者，已保留当前入口和待办。');
    if(!ready.enabled)return withVerdict({preview:false,repaired:endpointCleaned||!!stopped.owner||legacyStopped.length>0,broker:ready,stopped,legacyStopped});
    if(ready.state!=='serving'&&ready.state!=='offline')
      throw new BridgeError('broker_legacy_unverified','仍无法核验原公开入口，修复等待确认。');
    const pending=readBrokerUpgradePending(home);
    if(ready.state==='offline'&&process.platform==='win32')await verifyBackgroundContext(home);
    if(pending){
      const target=pendingBrokerRuntime(home,pending.buildId);
      if(!target)throw new BridgeError('broker_upgrade_pending','无法核验升级目标。'+updateStep);
      await startup.assertCurrent();
      if(ready.state==='serving'&&ready.serving?.buildId!==pending.buildId){

        clearUpgradeRetry(home);
        const scheduled=scheduleBrokerUpgradeResume(home,id=>id===pending.buildId?target:undefined);
        if(!scheduled)throw new BridgeError('broker_upgrade_pending','无法核验升级目标。'+updateStep);
        return withVerdict({preview:false,repaired:!!stopped.owner||legacyStopped.length>0,broker:ready,stopped,legacyStopped,brokerUpgradePending:true});
      }
      clearBrokerUpgradePending(home,pending.buildId,pending.createdAt);
    }
    if(ready.state==='serving')return withVerdict({preview:false,repaired:!!stopped.owner||legacyStopped.length>0,broker:ready,stopped,legacyStopped,
      ...(pending?{upgradeCompleted:true}:{})});
    await startup.assertCurrent();
    await brokerCall('ping',{}, {home,reserved:true});
    const observed=await observe(home);
    if(observed.state!=='serving')throw new BridgeError('broker_start_pending','未确认新协调器已经获得写入权。');
    return withVerdict({preview:false,repaired:true,broker:observed,stopped,legacyStopped,
      ...(pending&&observed.serving?.buildId===pending.buildId?{upgradeCompleted:true}:{})});
  }catch(error){
    return withVerdict({preview:false,repaired:false,error:code(error),message:(error as Error).message,broker:await observe(home),stopped,legacyStopped});
  }finally{await startup();}
}
