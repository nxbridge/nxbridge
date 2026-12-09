import path from 'node:path';
import {reserveBrokerStartup} from '../broker/broker-startup.js';
import {verifyBackgroundContext} from '../hosts/background-preflight.js';
import {brokerCall} from '../ipc/ipc.js';
import {clearBrokerUpgradePending,type BrokerUpgradePending} from '../ipc/broker-upgrade.js';
import {enabledBrokerUpgradePending,holdBrokerUpgradeResume} from '../ipc/broker-upgrade-trigger.js';
import {forgetOwnedProcess,registerCurrentProcess} from '../process/owned-processes.js';
import {processIdentity} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import {bridgeHome} from '../shared/local-paths.js';
import {CLI_PATH} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {pendingBrokerRuntime} from './runtime-install.js';
import {updateBroker} from './setup-broker.js';

const maxRetryMs=30000,maxAttempts=3,startupWaitMs=90000,reservationPollMs=3000;
type RetryState=Pick<BrokerUpgradePending,'buildId'|'createdAt'>&{attempts:number;retryAt:number};
const sameIntent=(prior:Pick<BrokerUpgradePending,'buildId'|'createdAt'>,current:Pick<BrokerUpgradePending,'buildId'|'createdAt'>)=>
  prior.buildId===current.buildId&&prior.createdAt===current.createdAt;

async function borrowStartup(home:string,keepTrying:()=>boolean){
  const owner=await processIdentity(process.pid),deadline=performance.now()+startupWaitMs;
  while(keepTrying()){
    try{return await reserveBrokerStartup(home,owner);}
    catch(error){
      if(!(error instanceof BridgeError)||!['restart_in_progress','broker_startup_busy'].includes(error.code)||performance.now()>=deadline)throw error;
      await delay(Math.min(reservationPollMs,deadline-performance.now()));
    }
  }
}


export async function resumeBrokerUpgrade(token:string,home=bridgeHome()):Promise<void>{
  const original=enabledBrokerUpgradePending(home);
  if(!original)return;
  const current=()=>{
    const pending=enabledBrokerUpgradePending(home);
    if(!pending||!sameIntent(original,pending)||original.repairLegacy!==pending.repairLegacy)return;
    const runtime=pendingBrokerRuntime(home,pending.buildId);
    return runtime&&sameDirectory(runtime.entry,CLI_PATH)?runtime:undefined;
  };
  if(!current())return;
  const release=holdBrokerUpgradeResume(home,token);
  if(!release)return;
  let ownership:Awaited<ReturnType<typeof registerCurrentProcess>>|undefined;
  try{
    ownership=await registerCurrentProcess(home,'host-control');
    const file=path.join(home,'run','broker-upgrade-retry.json');
    let attempts=0,retryAt=0;
    try{
      const prior=readJson<RetryState>(file);
      if(prior&&sameIntent(original,prior)&&Number.isSafeInteger(prior.attempts)&&prior.attempts>=0&&Number.isFinite(prior.retryAt)){
        attempts=prior.attempts;retryAt=prior.retryAt;
      }
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    for(let run=0;run<maxAttempts;run++){
      if(!current())return;
      const wait=Math.min(maxRetryMs,retryAt-Date.now());
      if(wait>0)await delay(wait);
      const startup=await borrowStartup(home,()=>!!current());
      if(!startup)return;
      try{
        const target=current();if(!target)return;
        const nextDelay=Math.min(maxRetryMs,2000*2**Math.min(attempts,4));
        attempts=Math.min(attempts+1,Number.MAX_SAFE_INTEGER);
        const save=(at:number)=>{retryAt=at;atomicJson(file,{buildId:original.buildId,createdAt:original.createdAt,attempts,retryAt});};
        save(Date.now()+nextDelay);
        const result=await updateBroker(home,target.manifest,brokerCall,process.platform==='win32'?()=>verifyBackgroundContext(home):undefined,
          undefined,{startup,repairLegacy:original.repairLegacy===true,onLegacyCleared:()=>{
            if(!current())throw new BridgeError('broker_changed','协调器升级目标或启用状态已改变，保留启用前核验。');
            clearBrokerUpgradePending(home,original.buildId,original.createdAt);
          }});
        if(result.restarted||!current())return;
        save(Date.now()+nextDelay);
      }finally{await startup();}
    }
  }finally{
    try{if(ownership)forgetOwnedProcess(ownership);}finally{release();}
  }
}
