import {lstatSync} from 'node:fs';
import {brokerOwnerFile,probeBrokerOwner,type BrokerOwnerRecord} from './broker-owner.js';
import {brokerConstructionReceipt,verifyBrokerConstruction} from './broker-legacy.js';
import {shutdownResponsiveBroker} from './broker-shutdown.js';
import {observeStartupReservation,type StartupReservation} from './broker-startup.js';
import {currentLinuxBootId} from '../process/owned-processes.js';
import {generationFormat} from '../process/process.js';
import {ownedProcessState,stopOwnedProcess,type OwnedIdentity} from '../process/process-stop.js';
import {BridgeError} from '../shared/errors.js';
import {delay} from '../shared/time.js';
import {remainingTime} from '../shared/time-budget.js';

const same=(a:OwnedIdentity|undefined,b:OwnedIdentity)=>a?.pid===b.pid&&a.startedAt===b.startedAt;
export function ownerFileIdentity(home:string):string|undefined{
  const stat=lstatSync(brokerOwnerFile(home),{bigint:true,throwIfNoEntry:false});
  if(stat?.isFile())return [stat.dev,stat.ino,stat.uid].join(':');
}

export async function waitForBrokerExit(home:string,identity:OwnedIdentity,deadline:number):Promise<void>{
  const original={generationFormat,...identity};
  for(;;){
    const state=await ownedProcessState(original),lock=probeBrokerOwner(home);
    if(state==='dead'&&lock.state!=='held')return;
    if(state==='unknown'||(lock.state==='held'&&!same(lock.owner,identity)))
      throw new BridgeError('broker_shutdown_unconfirmed','无法确认原协调器已经退出。');
    await delay(remainingTime(deadline,100));
  }
}


export async function stopBrokerOwner(home:string,owner:BrokerOwnerRecord,stamp:string|undefined,options:{
  startup:StartupReservation;updater:OwnedIdentity;tryRpc?:boolean;
}):Promise<void>{
  const {startup,updater}=options,deadline=performance.now()+22000;
  const verify=()=>{
    if(observeStartupReservation(home,startup.token,updater)!=='current')
      throw new BridgeError('broker_reservation_lost','维护预约已改变，未继续操作。');
    const lock=probeBrokerOwner(home);
    if(!stamp||stamp!==ownerFileIdentity(home)||lock.state!=='held'||!same(lock.owner,owner)||
      lock.owner?.generation!==owner.generation||lock.owner.state==='released'||
      (process.platform==='linux'&&(!owner.bootId||owner.bootId!==currentLinuxBootId())))
      throw new BridgeError('broker_owner_unverified','写入权文件或原代次已经改变，未发送停止信号。');
  };
  verify();
  if(options.tryRpc!==false){
    const response=await shutdownResponsiveBroker(home,{expected:owner,startupToken:startup.token,deadline:performance.now()+3500});
    if(response.state==='stopping'){await waitForBrokerExit(home,owner,deadline);return;}
    if(response.reason==='starting'||response.reason==='handoff_busy'||response.reason==='stopping')
      throw new BridgeError('broker_shutdown_unconfirmed','原协调器仍在响应，正在启动、关闭或交接。');
  }
  const prove=async()=>{
    verify();
    const receipt=brokerConstructionReceipt(home,owner);
    if(!receipt||!await verifyBrokerConstruction(home,owner,deadline))
      throw new BridgeError('broker_owner_unverified','无法核验原协调器的安装入口、用户和创建登记。');
    return()=>{
      verify();
      if(receipt!==brokerConstructionReceipt(home,owner))
        throw new BridgeError('broker_owner_unverified','原协调器的创建登记已改变，未发送停止信号。');
    };
  };
  const checked=await prove();
  try{await stopOwnedProcess(owner,{deadline:Date.now()+remainingTime(deadline,4000),beforeSignal:checked});}
  catch(error){
    if(process.platform==='win32'||(error as BridgeError).code!=='process_stop_pending')throw error;

    if(probeBrokerOwner(home).state!=='held'){await waitForBrokerExit(home,owner,deadline);return;}
    const checkedAgain=await prove();
    await stopOwnedProcess(owner,{force:true,deadline:Date.now()+remainingTime(deadline,5000),beforeSignal:checkedAgain});
  }
  await waitForBrokerExit(home,owner,deadline);
}
