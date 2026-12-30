import {beginUpgradeRetry,canResumeUpgrade,pausedUpgrade,readUpgradeRetry,retryForOwner,saveUpgradeRetry,settleUpgradeRetry,upgradeOwner} from '../ipc/broker-upgrade-retry.js';
import {reserveBrokerStartup} from '../broker/broker-startup.js';
import {probeBackgroundContext} from '../hosts/background-preflight.js';
import {brokerCall} from '../ipc/ipc.js';
import {clearBrokerUpgradePending,sameBrokerUpgrade} from '../ipc/broker-upgrade.js';
import {enabledBrokerUpgradePending,holdBrokerUpgradeResume} from '../ipc/broker-upgrade-trigger.js';
import {forgetOwnedProcess,registerCurrentProcess} from '../process/owned-processes.js';
import {processIdentity} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';
import {sameDirectory} from '../shared/files.js';
import {bridgeHome} from '../shared/local-paths.js';
import {CLI_PATH} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {pendingBrokerRuntime} from './runtime-install.js';
import {updateBroker} from './setup-broker.js';

const maxRetryMs=30000,startupWaitMs=90000,reservationPollMs=3000;

async function borrowStartup(home:string,keepTrying:()=>boolean){
  const owner=await processIdentity(process.pid),deadline=performance.now()+startupWaitMs;
  while(keepTrying()){
    try{return await reserveBrokerStartup(home,owner);}
    catch(error){
      if(!(error instanceof BridgeError)||!['broker_start_pending','broker_startup_busy'].includes(error.code)||performance.now()>=deadline)throw error;
      await delay(Math.min(reservationPollMs,deadline-performance.now()));
    }
  }
}


export async function resumeBrokerUpgrade(token:string,home=bridgeHome()):Promise<void>{
  const original=enabledBrokerUpgradePending(home);
  if(!original)return;
  const current=()=>{
    const pending=enabledBrokerUpgradePending(home);
    if(!pending||!sameBrokerUpgrade(original,pending))return;
    const runtime=pendingBrokerRuntime(home,pending.buildId);
    return runtime&&sameDirectory(runtime.entry,CLI_PATH)?runtime:undefined;
  };
  if(!current())return;
  const release=holdBrokerUpgradeResume(home,token);
  if(!release)return;
  let ownership:Awaited<ReturnType<typeof registerCurrentProcess>>|undefined;
  try{
    ownership=await registerCurrentProcess(home,'host-control');
    const read=()=>retryForOwner(readUpgradeRetry(home,original),upgradeOwner(home)?.id);
    let state=read(),verified=false;
    const preflight=async()=>{
      if(verified)return;
      await probeBackgroundContext(home);
      verified=true;
    };
    while(current()){
      if(!canResumeUpgrade(state,'activity')){
        if(pausedUpgrade(state))return;
        await delay(Math.max(0,Math.min(maxRetryMs,state.retryAt-Date.now())));
      }
      const startup=await borrowStartup(home,()=>!!current());
      if(!startup)return;
      try{
        const target=current();if(!target)return;

        state=read();
        if(!canResumeUpgrade(state,'activity'))continue;
        state=beginUpgradeRetry(state);
        saveUpgradeRetry(home,original,state);
        const result=await updateBroker(home,target.manifest,brokerCall,process.platform==='win32'?preflight:undefined,
          undefined,{startup,pending:original,repairLegacy:original.repairLegacy===true,onLegacyCleared:()=>{
            if(!current())throw new BridgeError('broker_changed','协调器升级目标或启用状态已改变，保留启用前核验。');
            clearBrokerUpgradePending(home,original.buildId,original.createdAt);
          }});
        if(result.restarted||!current())return;

        state=retryForOwner(settleUpgradeRetry(state,result),upgradeOwner(home)?.id);
        saveUpgradeRetry(home,original,state);
        if(pausedUpgrade(state))return;
      }finally{await startup();}
    }
  }finally{
    try{if(ownership)forgetOwnedProcess(ownership);}finally{release();}
  }
}
