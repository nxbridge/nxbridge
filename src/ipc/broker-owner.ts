import {embeddedSource} from "../shared/embedded-source.js";
import {createRequire} from 'node:module';
import {lstatSync,realpathSync,unlinkSync,type BigIntStats} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {atomicJson,readJson} from '../shared/files.js';
import {BridgeError} from '../shared/errors.js';
import {stateDirectory} from '../storage/state-directory.js';
import {processIdentity,type ProcessIdentity} from '../process/process.js';
import {currentLinuxBootId} from '../process/owned-processes.js';
import {CLI_PATH} from '../shared/package-location.js';
import {delay} from '../shared/time.js';

export interface BrokerEndpointIdentity {address:string;dev:string;ino:string;uid:string}
export interface BrokerOwnerRecord {
  version:1;generation:string;pid:number;startedAt:string;bootId?:string;entry:string;buildId?:string;
  state:'starting'|'serving'|'degraded'|'released';endpoint?:BrokerEndpointIdentity;reason?:string;
  failure?:{code:string;at:number;count:number;retryAt:number};
}
export interface BrokerOwner {
  readonly record:BrokerOwnerRecord;
  readonly previous:BrokerOwnerRecord|undefined;
  assertCurrent:()=>void;
  update:(state:BrokerOwnerRecord['state'],endpoint?:BrokerEndpointIdentity,reason?:string)=>void;
  release:()=>void;
}
const held=new Map<string,BrokerOwner>();
const acquiring=new Set<string>();
const key=(home:string)=>{let resolved=path.resolve(home);try{resolved=realpathSync.native(home);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}return process.platform==='win32'?resolved.toLowerCase():resolved;};
export const brokerOwnerFile=(home:string)=>path.join(home,'run','broker-owner.db');
const metadataFile=(home:string)=>path.join(home,'run','broker-owner.json');
const busy=(error:unknown)=>[5,6].includes(((error as {errcode?:number})?.errcode??0)&255);
const sameFile=(a:BigIntStats|undefined,b:BigIntStats)=>!!a&&a.isFile()&&a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid;
const changed=()=>new BridgeError('broker_owner_changed','协调器的写入权文件已经改变，已停止业务；请运行 nxbridge repair 查看状态。');

export function readBrokerOwner(home:string):BrokerOwnerRecord|undefined{
  if(!lstatSync(metadataFile(home),{throwIfNoEntry:false}))return;
  const value=readJson<BrokerOwnerRecord>(metadataFile(home));
  if(value.version!==1||!Number.isSafeInteger(value.pid)||value.pid<=0||typeof value.startedAt!=='string'||
    typeof value.generation!=='string'||!['starting','serving','degraded','released'].includes(value.state))
    throw new BridgeError('broker_owner_unverified','协调器归属记录无法核验，未启动第二个协调器。');
  return value;
}


export function probeBrokerOwner(home:string):{state:'missing'|'available'|'held';owner?:BrokerOwnerRecord}{
  const local=held.get(key(home));
  if(local){local.assertCurrent();return{state:'held',owner:local.record};}
  if(acquiring.has(key(home)))return{state:'held',owner:readBrokerOwner(home)};
  const filename=brokerOwnerFile(home),before=lstatSync(filename,{bigint:true,throwIfNoEntry:false});
  if(!before)return{state:'missing'};
  if(!before.isFile())throw changed();
  const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  let db:DatabaseSync|undefined;
  try{

    db=new Database(filename,{timeout:0,readOnly:true});
    db.prepare(                          embeddedSource("sql", `PRAGMA user_version`)).get();
    if(!sameFile(lstatSync(filename,{bigint:true,throwIfNoEntry:false}),before))throw changed();
    return{state:'available',owner:readBrokerOwner(home)};
  }catch(error){if(busy(error))return{state:'held',owner:readBrokerOwner(home)};throw error;}
  finally{db?.close();}
}


export async function acquireBrokerOwner(home:string,identity?:Pick<ProcessIdentity,'pid'|'startedAt'>,details?:{buildId?:string}):Promise<BrokerOwner>{
  return claimBrokerOwner(home,identity,true,details);
}


export async function withBrokerOwnerGuard<T>(home:string,work:()=>T|Promise<T>):Promise<T>{
  const guard=await claimBrokerOwner(home,{pid:process.pid,startedAt:''},false);
  try{return await work();}finally{guard.release();}
}

export function assertBrokerOwner(home:string):void{
  const owner=held.get(key(home));
  if(!owner||owner.record.state!=='serving')throw new BridgeError('broker_owner_unverified','协调器当前没有可服务的写入权。');
  owner.assertCurrent();
}

async function claimBrokerOwner(home:string,identity:Pick<ProcessIdentity,'pid'|'startedAt'>|undefined,publishMetadata:boolean,details?:{buildId?:string}):Promise<BrokerOwner>{
  const own=identity??await processIdentity(process.pid),homeKey=key(home);
  if(held.has(homeKey)||acquiring.has(homeKey))throw new BridgeError('broker_owner_busy','本进程已经持有或正在取得协调器写入权。');
  const filename=brokerOwnerFile(home);stateDirectory(path.dirname(filename),0o700);
  const before=lstatSync(filename,{bigint:true,throwIfNoEntry:false});
  if(before&&!before.isFile())throw changed();
  const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  acquiring.add(homeKey);
  let db:DatabaseSync|undefined;
  let record:BrokerOwnerRecord;
  try{
    db=new Database(filename,{timeout:0});

    const deadline=performance.now()+500;
    for(;;)try{
      db.exec(                          embeddedSource("sql", `PRAGMA journal_mode=DELETE;BEGIN EXCLUSIVE`));break;
    }catch(error){if(!busy(error)||performance.now()>=deadline)throw error;await delay(25);}
    const lock=db;
    const inode=lstatSync(filename,{bigint:true});
    if(!inode.isFile()||before&&!sameFile(inode,before))throw changed();
    const previous=publishMetadata?readBrokerOwner(home):undefined;
    record={version:1,generation:randomUUID(),pid:own.pid,startedAt:own.startedAt,bootId:currentLinuxBootId(),
      entry:CLI_PATH,buildId:details?.buildId,state:'starting',...(previous?.endpoint?{endpoint:previous.endpoint}:{})};
    if(publishMetadata)atomicJson(metadataFile(home),record);
    let released=false;
    const assertCurrent=()=>{
      if(released||!sameFile(lstatSync(filename,{bigint:true,throwIfNoEntry:false}),inode))throw changed();
    };
    const owner:BrokerOwner={record,previous,assertCurrent,update:(state,endpoint,reason)=>{
      assertCurrent();Object.assign(record,{state,...(endpoint?{endpoint}:{}),...(reason?{reason}:{})});
      if(state==='serving'){delete record.failure;delete record.reason;}
      if(publishMetadata)atomicJson(metadataFile(home),record);
    },release:()=>{
      if(released)return;
      try{if(publishMetadata&&sameFile(lstatSync(filename,{bigint:true,throwIfNoEntry:false}),inode))owner.update('released');}
      finally{released=true;held.delete(homeKey);try{lock.exec(                          embeddedSource("sql", `ROLLBACK`));}finally{lock.close();}}
    }};
    held.set(homeKey,owner);return owner;
  }catch(error){if(db?.isTransaction)db.exec(                          embeddedSource("sql", `ROLLBACK`));db?.close();
    if(busy(error))throw new BridgeError('broker_owner_busy','原协调器仍持有写入权；即使连接超时，也不会启动第二个协调器。');throw error;}
  finally{acquiring.delete(homeKey);}
}

export function brokerEndpointIdentity(address:string):BrokerEndpointIdentity|undefined{
  if(process.platform==='win32')return;
  const stat=lstatSync(address,{bigint:true,throwIfNoEntry:false});
  if(!stat)return;
  if(!stat.isSocket()||stat.uid!==BigInt(process.geteuid!()))
    throw new BridgeError('invalid_socket','协调器入口不是当前用户拥有的 Unix socket。');
  return{address,dev:String(stat.dev),ino:String(stat.ino),uid:String(stat.uid)};
}
export function sameBrokerEndpoint(a:BrokerEndpointIdentity|undefined,b:BrokerEndpointIdentity|undefined):boolean{
  return!!a&&!!b&&a.address===b.address&&a.dev===b.dev&&a.ino===b.ino&&a.uid===b.uid;
}


export function removeBrokerEndpoint(expected:BrokerEndpointIdentity,assertAuthority:()=>void):boolean{
  if(!sameBrokerEndpoint(brokerEndpointIdentity(expected.address),expected))return false;
  assertAuthority();
  if(!sameBrokerEndpoint(brokerEndpointIdentity(expected.address),expected))return false;
  unlinkSync(expected.address);return true;
}
