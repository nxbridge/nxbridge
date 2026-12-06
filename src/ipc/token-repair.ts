import {randomBytes} from 'node:crypto';
import {readdirSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type {StartupReservation} from '../broker/broker-startup.js';
import {ownedProcesses,ownedRecordPredatesBoot} from '../process/owned-processes.js';
import {ownedProcessState,stopOwnedProcess} from '../process/process-stop.js';
import {BridgeError} from '../shared/errors.js';
import {ipcAddress,ownedSocketDirectories,persistentSocketLocation} from '../shared/local-paths.js';
import {atomicWriteText} from '../storage/atomic-file.js';
import {delay} from '../shared/time.js';
import {ipcToken,ipcTokenFile,ipcAuthToken,ipcAuthTokenFile} from './token.js';

function invalidTokens(home:string):string[]{
  return [[ipcToken,ipcTokenFile],[ipcAuthToken,ipcAuthTokenFile]].flatMap(([read,file])=>{
    try{read!(home);return[];}catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      if(code==='ENOENT')return[];
      if(code==='ipc_token_invalid')return[file!(home)];
      throw error;
    }
  });
}


function listening(address:string):Promise<boolean>{
  return new Promise((resolve,reject)=>{
    const socket=net.createConnection(address);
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

async function repairableBroker(home:string):Promise<{pid:number;startedAt:string}|undefined>{
  const blocked=()=>new BridgeError('ipc_token_repair_blocked','本地 IPC 令牌已损坏，无法核验旧协调器的归属。请重启电脑后，再运行同样的命令。');
  const candidates=new Map<string,{pid:number;startedAt:string}>();
  for(const record of ownedProcesses(home).records.filter(value=>value.role==='broker'&&(process.platform!=='linux'||!ownedRecordPredatesBoot(value)))){
    const state=await ownedProcessState(record.identity);
    if(state==='dead')continue;
    if(state==='unknown'||record.releasedToUser)throw blocked();
    const {pid,startedAt}=record.identity;candidates.set(pid+':'+startedAt,{pid,startedAt});
  }
  if(candidates.size>1||!candidates.size&&await listening(ipcAddress(home)))throw blocked();
  return candidates.values().next().value;
}


export async function preflightIpcTokenRepair(home:string):Promise<boolean>{
  if(!invalidTokens(home).length)return false;
  await assertNoClaudeWorker(home);
  await repairableBroker(home);
  return true;
}


export async function repairIpcToken(home:string,startup:StartupReservation):Promise<boolean>{
  if(!invalidTokens(home).length)return false;
  await assertNoClaudeWorker(home);
  const broker=await repairableBroker(home);
  await startup.assertCurrent();
  const stoppingDeadline=performance.now()+15000;
  if(broker)await stopOwnedProcess(broker,{timeout:15000});

  while(await listening(ipcAddress(home))){
    const remaining=stoppingDeadline-performance.now();
    if(!broker||remaining<=0)throw new BridgeError('ipc_token_repair_blocked','旧协调器仍在监听，本地 IPC 令牌没有更换。请重启电脑后，再运行同样的命令。');
    await delay(Math.min(50,remaining));
  }
  await startup.assertCurrent();

  await assertNoClaudeWorker(home);
  const files=invalidTokens(home);if(!files.length)return false;
  for(const file of files)atomicWriteText(file,randomBytes(32).toString('hex'));
  return true;
}
