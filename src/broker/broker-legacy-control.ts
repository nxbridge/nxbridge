import {inspectLegacyBrokers,stopVerifiedLegacyBrokers,type VerifiedLegacyBroker} from './broker-legacy.js';
import {requireSocketAddressUnbound} from '../ipc/unix-socket.js';
import {brokerEndpointIdentity,probeBrokerOwner,removeBrokerEndpoint,withBrokerOwnerGuard} from './broker-owner.js';
import {observeStartupReservation,type StartupReservation} from './broker-startup.js';
import type {OwnedIdentity} from '../process/process-stop.js';
import {BridgeError} from '../shared/errors.js';
import {ipcAddress} from '../shared/local-paths.js';


export async function recoverLegacyBrokers(home:string,options:{
  startup:StartupReservation;updater:OwnedIdentity;serving?:OwnedIdentity;apply:boolean;deadline?:number;resources?:boolean;
  onStopped?:(target:VerifiedLegacyBroker)=>void;
}):Promise<VerifiedLegacyBroker[]>{
  const {startup,updater,serving}=options,deadline=options.deadline??performance.now()+45000,address=ipcAddress(home);
  const observed=brokerEndpointIdentity(address);
  const check=()=>inspectLegacyBrokers(home,{exclude:serving,deadline,resources:options.resources??options.apply});
  const initial=await check();
  if(initial.unverified.length)throw new BridgeError('broker_legacy_unverified','部分旧协调器的归属尚未核验，协调器切换等待确认。');
  if(!initial.verified.length)return [];
  if(!options.apply)throw new BridgeError('broker_legacy_repair_required','仍有已核验的旧协调器在运行，请使用 nxbridge repair 预览。');
  const verifyReservation=()=>{
    if(observeStartupReservation(home,startup.token,updater)!=='current')
      throw new BridgeError('broker_reservation_lost','维护预约已经改变，未继续停止旧协调器。');
  };
  await startup.assertCurrent(deadline);
  await stopVerifiedLegacyBrokers(home,initial.verified,target=>{
    verifyReservation();
    const current=probeBrokerOwner(home);
    if(current.state==='held'&&(!current.owner||current.owner.pid===target.pid&&current.owner.startedAt===target.startedAt))
      throw new BridgeError('broker_owner_unverified','当前写入权与旧协调器证据冲突，未停止该进程。');
  },deadline,options.onStopped);
  const requireClear=async()=>{
    const current=await check();
    if(current.verified.length||current.unverified.length)
      throw new BridgeError('broker_legacy_unverified','旧协调器仍存活或记录发生变化，保留原入口。');
  };
  await requireClear();
  if(!serving&&observed)await withBrokerOwnerGuard(home,async()=>{
    await requireClear();
    const current=brokerEndpointIdentity(address);
    if(!current)return;
    try{await requireSocketAddressUnbound(address,deadline);}
    catch(error){throw new BridgeError('broker_legacy_unverified',(error as Error).message);}

    if(!removeBrokerEndpoint(observed,verifyReservation))
      throw new BridgeError('broker_changed','核验期间公开入口已改变，保留当前入口。');
  });
  return initial.verified;
}
