import {embeddedSource} from "../shared/embedded-source.js";
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {closeSync,lstatSync,openSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {cleanInstanceEnvironment} from '../process/environment.js';
import {processOwnershipEnvironment} from '../process/owned-processes.js';
import {launchCachedWindowsMaintenance} from '../process/windows/windows-background.js';
import {readJson} from '../shared/files.js';
import {readBrokerUpgradePending,type BrokerUpgradePending} from './broker-upgrade.js';

const startupTicketMs=5000;
const launcherFile=(home:string)=>path.join(home,'run','broker-upgrade-resume.db');
const readTicket=(db:DatabaseSync)=>db.prepare(                          embeddedSource("sql", `SELECT token,expires_at AS expiresAt FROM runner WHERE slot=1`)).get() as
  {token:string;expiresAt:number}|undefined;

export function enabledBrokerUpgradePending(home:string):BrokerUpgradePending|undefined{
  const filename=path.join(home,'setup-state.json');
  let state:{disabled?:boolean;brokerUpgradePending?:unknown};
  try{state=readJson(filename);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  if(state.disabled||!state.brokerUpgradePending)return;
  return readBrokerUpgradePending(home);
}

function lockLauncher(home:string,create:boolean):DatabaseSync|undefined{
  const file=launcherFile(home),stat=lstatSync(file,{throwIfNoEntry:false});
  if(stat?!stat.isFile():!create)return;
  const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db=new Database(file,{timeout:0});
  try{
    db.exec(                          embeddedSource("sql", `BEGIN EXCLUSIVE`));
    return db;
  }catch(error){
    db.close();
    if([5,6].includes(((error as {errcode?:number}).errcode??0)&255))return;
    throw error;
  }
}

function launchTicket(home:string):string|undefined{
  const db=lockLauncher(home,true);
  if(!db)return;
  try{
    db.exec(                          embeddedSource("sql", `CREATE TABLE IF NOT EXISTS runner(slot INTEGER PRIMARY KEY CHECK(slot=1),token TEXT NOT NULL,expires_at INTEGER NOT NULL)`));
    const now=Date.now(),current=readTicket(db);
    if(current&&current.expiresAt>now&&current.expiresAt-now<=startupTicketMs)return;
    const token=randomUUID();
    db.prepare(                          embeddedSource("sql", `INSERT OR REPLACE INTO runner(slot,token,expires_at) VALUES(1,?,?)`)).run(token,now+startupTicketMs);
    db.exec(                          embeddedSource("sql", `COMMIT`));
    return token;
  }finally{db.close();}
}


export function holdBrokerUpgradeResume(home:string,token:string):(()=>void)|undefined{
  const db=lockLauncher(home,false);if(!db)return;
  try{
    if(readTicket(db)?.token===token){
      db.exec(                          embeddedSource("sql", `DELETE FROM runner WHERE slot=1`));
      return ()=>{try{db.exec(                          embeddedSource("sql", `COMMIT`));}finally{db.close();}};
    }
  }catch(error){db.close();throw error;}
  db.close();
}


export function scheduleBrokerUpgradeResume(home:string,runtime:(buildId:string)=>{entry:string}|undefined,deadline?:number):void{
  try{
    if(deadline!==undefined&&performance.now()>=deadline)return;
    const pending=enabledBrokerUpgradePending(home),target=pending&&runtime(pending.buildId);
    if(!target)return;
    const token=launchTicket(home);
    if(!token)return;
    const args=['--no-warnings',target.entry,'service-resume-upgrade',token],logfile=path.join(home,'run','broker.log');
    const env={...cleanInstanceEnvironment(process.env).env,...processOwnershipEnvironment(),NXBRIDGE_HOME:home};
    if(process.platform==='win32'&&launchCachedWindowsMaintenance(process.execPath,args,home,env,logfile,deadline))return;
    const fd=openSync(logfile,'a',0o600);
    try{
      const child=spawn(process.execPath,args,{env,cwd:home,detached:true,windowsHide:true,stdio:['ignore',fd,fd]});
      child.on('error',()=>{});
      child.unref();
    }finally{closeSync(fd);}
  }catch{                                 }
}
