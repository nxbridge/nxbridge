import {embeddedSource} from "../shared/embedded-source.js";
import { createRequire } from 'node:module';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { compareGeneration, generationFormat, processIdentity, probeProcesses } from '../process/process.js';
import {delay} from '../shared/time.js';
import {BridgeError} from '../shared/errors.js';
import {remainingTime} from '../shared/time-budget.js';
import {stateDirectory} from '../storage/state-directory.js';
import type {SealedCustody} from './custody-protocol.js';

export type StartupOwner={pid:number;startedAt:string};
type Owner=StartupOwner;
type Reservation={pid:number;generation:string;token:string;expires_at?:number};
export type StartupReservation=(()=>Promise<void>)&{token:string;assertCurrent:(deadline?:number)=>Promise<void>};

export const BROKER_STARTUP_LEASE_MS=120000;
const filename=(home:string)=>path.join(home,'run','broker-startup.db');
const active=new Map<string,{home:string;deadline:number}>();
const leaked=(row:Reservation)=>row.pid===process.pid&&!active.has(row.token);
const changed=Symbol('reservation_changed');
const sqliteBusy=(error:unknown)=>(((error as {errcode?:number}|null)?.errcode??0)&0xff)===5;
let ownIdentity:ReturnType<typeof processIdentity>|undefined;
function currentIdentity(){return ownIdentity??=processIdentity(process.pid).catch(error=>{ownIdentity=undefined;throw error;});}

async function retryBusy<T>(work:()=>T,deadline:number):Promise<T>{
  for(;;)try{return work();}catch(error){
    if((error as {errcode?:number}).errcode!==5)throw error;
    const left=deadline-performance.now();
    if(left<=0)throw new BridgeError('broker_startup_busy','协调器启动或交接仍在进行，未停止 Codex；请稍后重试。');
    await delay(Math.min(50,left));
  }
}



async function locked<T>(home:string,work:(db:DatabaseSync)=>T|Promise<T>,prepareDirectory=true,proofDeadline?:number):Promise<T>{
  const filename=path.join(home,'run','broker-startup.db');
  if(prepareDirectory)stateDirectory(path.dirname(filename),0o700);
  const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const deadline=Math.min(proofDeadline??Infinity,performance.now()+15000);
  const db=new Database(filename,{timeout:0});
  const exec=(sql:string)=>retryBusy(()=>db.exec(sql),deadline);
  const commit=()=>retryBusy(()=>{

    if(proofDeadline!==undefined)remainingTime(deadline,15000);
    db.exec(                          embeddedSource("sql", `COMMIT`));
  },deadline);
  try{
    const columns=await retryBusy(()=>db.prepare(                          embeddedSource("sql", `PRAGMA table_info(reservation)`)).all(),deadline);
    if(!columns.some(row=>row.name==='expires_at')){
      await exec(                          embeddedSource("sql", `BEGIN IMMEDIATE`));
      db.exec(                          embeddedSource("sql", `CREATE TABLE IF NOT EXISTS reservation(slot INTEGER PRIMARY KEY CHECK(slot=1),pid INTEGER NOT NULL,generation TEXT NOT NULL,token TEXT NOT NULL,expires_at INTEGER NOT NULL DEFAULT 0)`));
      if(!db.prepare(                          embeddedSource("sql", `PRAGMA table_info(reservation)`)).all().some(row=>row.name==='expires_at'))db.exec(                          embeddedSource("sql", `ALTER TABLE reservation ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0`));

      await commit();
    }
    await exec(                          embeddedSource("sql", `BEGIN IMMEDIATE`));
    const result=await work(db);


    if(Number(db.prepare(                          embeddedSource("sql", `SELECT total_changes() AS n`)).get()!.n))await commit();
    else db.exec(                          embeddedSource("sql", `ROLLBACK`));
    return result;
  }catch(error){if(db.isTransaction)db.exec(                          embeddedSource("sql", `ROLLBACK`));throw error;}
  finally{db.close();}
}

function snapshot(home:string,readOnly=false):Reservation|undefined{
  const file=filename(home);
  const present=readOnly?statSync(file,{throwIfNoEntry:false})!==undefined:existsSync(file);
  if(!present)return;
  const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

  const db=new Database(file,{timeout:0,readOnly});
  try{return db.prepare(                          embeddedSource("sql", `SELECT * FROM reservation WHERE slot=1`)).get() as Reservation|undefined;}
  catch(error){
    if((!readOnly&&(error as {errcode?:number}).errcode===5)||/no such table: reservation/.test(String(error)))return;
    throw error;
  }
  finally{db.close();}
}


const reservationOwner=(row:Reservation)=>({pid:row.pid,procStart:row.generation,generationFormat});
async function probeReservationOwner(row:Reservation,deadline?:number){
  const owner=reservationOwner(row);
  if(deadline===undefined)return(await probeProcesses([owner]))[0];
  const timeout=remainingTime(deadline,1500);
  let timer:NodeJS.Timeout|undefined;
  try{

    return await Promise.race([probeProcesses([owner],timeout).then(([state])=>state),
      new Promise<'unknown'>(resolve=>{timer=setTimeout(()=>resolve('unknown'),timeout);})]);
  }finally{clearTimeout(timer);}
}

type StartupCheck={trustedToken?:string;deadline?:number;proofOnly?:boolean};
async function checked<T>(home:string,work:(db:DatabaseSync,row:Reservation|undefined)=>T|Promise<T>,options:StartupCheck={}):Promise<T>{
  const {trustedToken,deadline:outerDeadline,proofOnly}=options;
  const deadline=Math.min(outerDeadline??Infinity,performance.now()+15000);
  for(;;){
    const observed=snapshot(home),expired=!!observed?.expires_at&&observed.expires_at<=Date.now();
    let state:'alive'|'dead'|'unknown'|undefined;
    if(observed&&!expired){
      if(trustedToken===observed.token)state='alive';

      else if(!proofOnly){
        if(observed.pid===process.pid){
          const current=await currentIdentity().catch(()=>undefined);
          state=current?compareGeneration(observed.generation,generationFormat,{generation:current.startedAt}):'unknown';
        }
        else state=await probeReservationOwner(observed,outerDeadline===undefined?undefined:deadline);
      }
    }
    const result=await locked(home,db=>{
      if(outerDeadline!==undefined)remainingTime(deadline,15000);
      let row=db.prepare(                          embeddedSource("sql", `SELECT * FROM reservation WHERE slot=1`)).get() as Reservation|undefined;
      if(row?.token!==observed?.token||(row?.expires_at??0)!==(observed?.expires_at??0))return changed;
      if(row){
        if(expired||!!row.expires_at&&row.expires_at<=Date.now()||state==='dead'){
          db.prepare(                          embeddedSource("sql", `DELETE FROM reservation WHERE slot=1 AND token=?`)).run(row.token);return changed;
        }else{


          if(!row.expires_at){db.prepare(                          embeddedSource("sql", `UPDATE reservation SET expires_at=? WHERE slot=1 AND token=?`)).run(Date.now()+BROKER_STARTUP_LEASE_MS,row.token);return changed;}
        }
      }
      return work(db,row);
    },true,outerDeadline===undefined?undefined:deadline);
    if(result!==changed)return result as T;
    if(performance.now()>=deadline)throw new BridgeError('broker_startup_busy','协调器启动预约持续变化，请稍后重试。');
  }
}


export async function startupHeldElsewhere(home:string,timeout=1500):Promise<boolean>{
  const row=snapshot(home);if(!row||!row.expires_at||row.expires_at<=Date.now()||leaked(row))return false;
  if(row.pid===process.pid)return true;
  const [state]=await probeProcesses([reservationOwner(row)],timeout);
  return state!=='dead';
}


export function startupReservationNoticeObserver(home:string):()=>boolean{
  let busyUntil:number|undefined;
  return()=>{
    try{
      const row=snapshot(home,true);
      busyUntil=undefined;
      return reservationUnexpired(row);
    }catch(error){
      if(!sqliteBusy(error))return false;

      const now=performance.now();
      busyUntil??=now+BROKER_STARTUP_LEASE_MS;
      return now<busyUntil;
    }
  };
}

function reservationUnexpired(row:Reservation|undefined):row is Reservation&{expires_at:number}{
  return !!row?.expires_at&&row.expires_at>Date.now()&&!leaked(row);
}


export function observeStartupReservation(home:string,token:string,owner:Owner):'current'|'lost'|'busy'|'unverified'{
  try{
    const row=snapshot(home,true);
    return reservationUnexpired(row)&&row.token===token&&row.pid===owner.pid&&row.generation===owner.startedAt?'current':'lost';
  }catch(error){return sqliteBusy(error)?'busy':'unverified';}
}


export async function assertStartupReservation(home:string,token?:string,proofDeadline?:number):Promise<void>{
  const local=token?active.get(token):undefined;
  if(local&&performance.now()>=local.deadline)throw new BridgeError('broker_reservation_lost','协调器启动预约已到期，本次未继续交接。');
  if(proofDeadline!==undefined)remainingTime(proofDeadline,15000);
  await checked(home,(_db,row)=>{if(row?.token!==token)throw new BridgeError('broker_reservation_lost','协调器启动预约已经改变，本次未继续交接。');},
    {trustedToken:token,deadline:proofDeadline,proofOnly:proofDeadline!==undefined});
}

export async function startupReservationDeadline(home:string,token:string,owner:Owner):Promise<number>{
  return checked(home,(_db,row)=>{
    if(!row?.expires_at||row.token!==token||row.pid!==owner.pid||row.generation!==owner.startedAt)
      throw new BridgeError('broker_reservation_lost','协调器启动预约的进程代次或期限已改变。');
    return row.expires_at;
  });
}

export async function currentStartupToken(home:string,custody?:SealedCustody):Promise<string>{
  const row=snapshot(home);
  if(!row||!active.has(row.token)||active.get(row.token)!.home!==path.resolve(home))throw new BridgeError('broker_reservation_lost','本调用方没有有效的协调器启动预约。');
  await assertStartupReservation(home,row.token);
  if(custody){
    const {updater,expiresAt}=custody.descriptor;
    if(row.token!==custody.startupToken||row.pid!==updater.pid||row.generation!==updater.startedAt||
      !row.expires_at||row.expires_at<expiresAt||expiresAt<=Date.now())
      throw new BridgeError('broker_reservation_lost','协调器交接凭据与当前启动预约不符。');
  }
  return row.token;
}


export async function reserveBrokerStartup(home:string,owner:Owner,waitDeadline?:number):Promise<StartupReservation>{
  const token=randomUUID();
  for(;;){
    try{
      await checked(home,(db,current)=>{
        if(current&&!(owner.pid===process.pid&&current.generation===owner.startedAt&&leaked(current)))throw new BridgeError('broker_start_pending','另一个调用方正在启动或交接协调器，本次未重复启动。');
        db.prepare(                          embeddedSource("sql", `INSERT OR REPLACE INTO reservation(slot,pid,generation,token,expires_at) VALUES(1,?,?,?,?)`)).run(owner.pid,owner.startedAt,token,Date.now()+BROKER_STARTUP_LEASE_MS);
      },{deadline:waitDeadline});
      break;
    }catch(error){
      if(waitDeadline===undefined||!(error instanceof BridgeError)||!['broker_start_pending','broker_startup_busy','timeout'].includes(error.code))throw error;
      const remaining=waitDeadline-performance.now();
      if(remaining<=1)throw new BridgeError('broker_startup_busy','等待协调器启动或交接结束已超时，本次未切换协调器；请稍后重新运行同样的命令。');
      await delay(Math.min(750,remaining));
    }
  }
  active.set(token,{home:path.resolve(home),deadline:performance.now()+BROKER_STARTUP_LEASE_MS});
  const filename=path.join(home,'run','broker-startup.db');
  const remove=async(attempt:number):Promise<void>=>{
    if(!existsSync(filename))return;
    try{await locked(home,async db=>{db.prepare(                          embeddedSource("sql", `DELETE FROM reservation WHERE slot=1 AND token=?`)).run(token);});}
    catch{

      if(attempt<3)setTimeout(()=>void remove(attempt+1),500).unref();
    }
  };
  const release=async()=>{active.delete(token);await remove(0);};
  return Object.assign(release,{token,assertCurrent:(deadline?:number)=>assertStartupReservation(home,token,deadline)});
}

export async function withBrokerStartup<T>(home:string,origin:Owner[],start:()=>Promise<T>,token?:string,requireToken=false):Promise<T|undefined>{
  return checked(home,(_db,owner)=>{


    if(owner&&(requireToken||token!==undefined)&&owner.token!==token)return;
    if(!owner&&token&&!requireToken)return;
    if(owner&&!origin.some(p=>p.pid===owner.pid&&p.startedAt===owner.generation))return;
    return start();
  },{trustedToken:token});
}


export function withWorkerSocketStartup<T>(home:string,listen:()=>Promise<T>):Promise<T>{

  return locked(home,listen,false);
}
