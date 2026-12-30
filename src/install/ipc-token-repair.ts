import {randomBytes} from 'node:crypto';
import {readdirSync} from 'node:fs';
import {createLocalConnection} from '../ipc/local-connection.js';
import path from 'node:path';
import type {StartupReservation} from '../broker/broker-startup.js';
import {inspectLegacyBrokers,verifyBrokerConstruction} from '../broker/broker-legacy.js';
import {recoverLegacyBrokers} from '../broker/broker-legacy-control.js';
import {ownerFileIdentity,stopBrokerOwner} from '../broker/broker-owner-control.js';
import {ownedProcesses,ownedRecordPredatesBoot} from '../process/owned-processes.js';
import {ownedProcessState} from '../process/process-stop.js';
import {processIdentity} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';
import {ipcAddress,ownedSocketDirectories,persistentSocketLocation} from '../shared/local-paths.js';
import {atomicWriteText} from '../storage/atomic-file.js';
import {delay} from '../shared/time.js';
import {brokerEndpointIdentity,probeBrokerOwner,sameBrokerEndpoint,withBrokerOwnerGuard} from '../ipc/broker-owner.js';
import {ipcToken,ipcTokenFile} from '../ipc/token.js';

function invalidTokens(home:string):string[]{
  try{ipcToken(home);return[];}catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      if(code==='ENOENT')return[];
      if(code==='ipc_token_invalid')return[ipcTokenFile(home)];
      throw error;
  }
}


function listening(address:string):Promise<boolean>{
  return new Promise((resolve,reject)=>{
    const socket=createLocalConnection(address);
    socket.once('connect',()=>{socket.destroy();resolve(true);});
    socket.once('error',(error:NodeJS.ErrnoException)=>{if(['ENOENT','ECONNREFUSED'].includes(error.code??''))resolve(false);else reject(error);});
    socket.setTimeout(1000,()=>{
      socket.destroy();reject(new BridgeError('ipc_token_repair_blocked','无法确认旧的 nxbridge 后台是否已经退出。请重启电脑后，再运行同样的命令。'));
    });
  });
}

async function assertNoClaudeWorker(home:string):Promise<void>{
  if(process.platform!=='linux')return;
  const blocked=()=>new BridgeError('ipc_token_repair_blocked','本地 IPC 令牌已损坏，仍有后台 Claude 在使用旧连接。请重启电脑，或等后台 Claude 退出后，再运行同样的安装命令。');
  for(const record of ownedProcesses(home).records.filter(value=>value.role==='claude-worker'&&!ownedRecordPredatesBoot(value))){
    if(await ownedProcessState(record.identity)!=='dead')throw blocked();
  }

  for(const directory of workerSocketDirectories(home)){
    let names:string[];
    try{names=readdirSync(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
    for(const name of names.filter(value=>/^cc-[a-f0-9]{16}\.sock$/.test(value))){
      if(await listening(path.join(directory,name)))throw blocked();
    }
  }
}


function workerSocketDirectories(home:string):string[]{
  const directories=new Set(ownedSocketDirectories(home).map(directory=>path.resolve(directory)));
  try{directories.add(path.resolve(persistentSocketLocation(home,'cc-0000000000000000.sock')));}
  catch(error){if((error as BridgeError).code!=='socket_path_too_long')throw error;}
  return[...directories];
}

const blocked=()=>new BridgeError('ipc_token_repair_blocked','本地 IPC 令牌已损坏，无法核验原协调器及公开入口。');

async function repairableBroker(home:string,resources:boolean){
  const address=ipcAddress(home),endpoint=brokerEndpointIdentity(address),stamp=ownerFileIdentity(home),lock=probeBrokerOwner(home);
  if(stamp!==ownerFileIdentity(home))throw blocked();
  const legacy=await inspectLegacyBrokers(home,{resources});
  if(legacy.unverified.length)throw blocked();
  if(lock.state==='held'){
    if(!lock.owner||!await verifyBrokerConstruction(home,lock.owner,performance.now()+5000))throw blocked();
    return{owner:lock.owner,stamp,hasLegacy:legacy.verified.length>0};
  }
  if(!legacy.verified.length&&(endpoint&&!sameBrokerEndpoint(endpoint,lock.owner?.endpoint)||await listening(address)))throw blocked();
  return{owner:undefined,stamp,hasLegacy:legacy.verified.length>0};
}


export async function preflightIpcTokenRepair(home:string,resources=false):Promise<boolean>{
  if(!invalidTokens(home).length)return false;
  await assertNoClaudeWorker(home);
  await repairableBroker(home,resources);
  return true;
}


export async function repairIpcToken(home:string,startup:StartupReservation,resources=false):Promise<boolean>{
  if(!invalidTokens(home).length)return false;
  await assertNoClaudeWorker(home);
  const {owner,stamp,hasLegacy}=await repairableBroker(home,resources);
  const updater=await processIdentity(process.pid);
  await startup.assertCurrent();
  const stoppingDeadline=performance.now()+15000;
  if(owner)await stopBrokerOwner(home,owner,stamp,{startup,updater,tryRpc:false});
  if(hasLegacy)await recoverLegacyBrokers(home,{startup,updater,apply:true,resources,deadline:stoppingDeadline});

  while(await listening(ipcAddress(home))){
    const remaining=stoppingDeadline-performance.now();
    if(!(owner||hasLegacy)||remaining<=0)throw new BridgeError('ipc_token_repair_blocked','旧协调器仍在监听，本地 IPC 令牌没有更换。');
    await delay(Math.min(50,remaining));
  }
  await startup.assertCurrent();

  await assertNoClaudeWorker(home);
  return withBrokerOwnerGuard(home,async()=>{
    const legacy=await inspectLegacyBrokers(home,{resources});
    if(legacy.verified.length||legacy.unverified.length)throw blocked();
    await startup.assertCurrent();
    const files=invalidTokens(home);if(!files.length)return false;
    for(const file of files)atomicWriteText(file,randomBytes(32).toString('hex'));
    return true;
  });
}
