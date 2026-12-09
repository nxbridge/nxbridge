import path from 'node:path';
import {atomicJson,readJson} from '../shared/files.js';
import {BridgeError} from '../shared/errors.js';

export interface BrokerUpgradePending {buildId:string;createdAt:number;repairLegacy?:boolean}
type SetupState=Record<string,unknown>&{brokerUpgradePending?:BrokerUpgradePending};
const stateFile=(home:string)=>path.join(home,'setup-state.json');

function readUpgradeState(home:string):SetupState|undefined{
  try{return readJson<SetupState>(stateFile(home));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
}

export function readBrokerUpgradePending(home:string):BrokerUpgradePending|undefined{
  const pending=readUpgradeState(home)?.brokerUpgradePending;
  if(pending!==undefined&&(!pending||typeof pending.buildId!=='string'||!pending.buildId||!Number.isFinite(pending.createdAt)||
    pending.repairLegacy!==undefined&&typeof pending.repairLegacy!=='boolean'))
    throw new BridgeError('broker_upgrade_pending','待完成的协调器升级记录无法核验。');
  return pending;
}


export function clearBrokerUpgradePending(home:string,expectedBuildId:string,expectedCreatedAt?:number):void{
  const state=readUpgradeState(home),pending=state?.brokerUpgradePending;
  if(!state||pending===undefined)return;
  if(!pending||pending.buildId!==expectedBuildId||expectedCreatedAt!==undefined&&pending.createdAt!==expectedCreatedAt)
    throw new BridgeError('broker_changed','待完成的协调器升级目标已改变，保留启动限制。');
  delete state.brokerUpgradePending;
  atomicJson(stateFile(home),state);
}
