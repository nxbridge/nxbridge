import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, readlinkSync, readdirSync } from 'node:fs';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import path from 'node:path';
import {BridgeError} from '../../shared/errors.js';
import { remainingTime } from '../../shared/time-budget.js';
import type { ProcessAncestry, ProcessIdentity } from '../process.js';
import {parseLsofFields} from './darwin-native.js';

const execute=promisify(execFile);
export const psEnvironment=(platform=process.platform):NodeJS.ProcessEnv=>{
  const env:NodeJS.ProcessEnv={...process.env,LC_TIME:'C',TZ:'UTC'};

  if(platform==='darwin')env.LC_CTYPE='UTF-8';
  delete env.LC_ALL;return env;
};

export const PS_IDENTITY_FIELDS='pid=,ppid=,stat=,lstart=,comm=';

export const normalizePsStart=(start:string)=>/^\s*[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d+:\d+:\d+\s+\d{4}\s*$/.test(start)?
  start.trim().split(/\s+/).map((value,index)=>index===2?value.padStart(2,' '):value).join(' '):start;
export function parsePsProcess(line:string):ProcessIdentity|undefined{
  const match=/^\s*(\d+)\s+(\d+)\s+(\S+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+?)\s*$/.exec(line);
  if(!match||!Number.isFinite(Date.parse(match[4]+' UTC')))return;
  const image=match[5]!,startedAt=normalizePsStart(match[4]!);
  return{pid:Number(match[1]),parentPid:Number(match[2]),state:match[3]![0],name:path.posix.basename(image),startedAt,procStart:startedAt,...(path.posix.isAbsolute(image)?{image}:{})};
}
export interface LinuxProcess extends ProcessIdentity {group:number;session:number}
export function parseProcMetadata(pid:number,stat:string,image?:string):LinuxProcess{

  const start=stat.indexOf('('),end=stat.lastIndexOf(')'),fields=stat.slice(end+2).trim().split(/\s+/),parentPid=Number(fields[1]),generation=fields[19];
  if(start<0||end<start||Number(stat.slice(0,start).trim())!==pid||!/^\d+$/.test(generation??'')||!Number.isSafeInteger(parentPid)||parentPid<0||!fields[0])throw new BridgeError('process_identity_invalid','无法解析 Linux 原生进程身份。');
  const group=Number(fields[2]),session=Number(fields[3]);
  if(!Number.isSafeInteger(group)||group<0||!Number.isSafeInteger(session)||session<0)throw new BridgeError('process_identity_invalid','无法解析 Linux 原生进程组。');
  return{pid,parentPid,name:stat.slice(start+1,end),startedAt:generation!,procStart:generation!,state:fields[0],group,session,...(image?{image}:{})};
}
export function parseProcProcess(pid:number,stat:string,image?:string):ProcessIdentity{
  const {group:_group,session:_session,...identity}=parseProcMetadata(pid,stat,image);return identity;
}

const linuxStat=(pid:number)=>readFileSync('/proc/'+pid+'/stat','utf8');

const linuxImage=(pid:number)=>readlinkSync('/proc/'+pid+'/exe');
export function readLinuxProcess(pid:number,includeImage=true):LinuxProcess|undefined{
  let source:string;try{source=linuxStat(pid);}catch(error){if(missing(error))return;throw error;}
  let image:string|undefined;if(includeImage)try{image=linuxImage(pid);}catch{                            }
  return parseProcMetadata(pid,source,image);
}


export async function selectLinuxProcesses(select:(value:LinuxProcess)=>boolean,deadline:number,includeImage=true):Promise<LinuxProcess[]>{
  const rows:LinuxProcess[]=[];let batch=0;
  for(const name of readdirSync('/proc')){
    if(!/^\d+$/.test(name))continue;
    if(batch++%64===0){remainingTime(deadline,2000);await yieldToIo();}
    const row=readLinuxProcess(Number(name),false);
    if(!row||ended(row)||!select(row))continue;
    if(includeImage)try{row.image=linuxImage(row.pid);}catch{                       }
    rows.push(row);
  }
  return rows;
}

interface PosixReader {
  platform:NodeJS.Platform;
  ps:(command:string,args:string[],options:{timeout:number;env:NodeJS.ProcessEnv;maxBuffer:number})=>Promise<{stdout:string}>;
  stat:(pid:number)=>string;
  image:(pid:number)=>string;
}
interface PosixCommandError {
  code?:string|number|null;
  stdout?:string;
  stderr?:string;
  signal?:string|null;
  killed?:boolean;
}
const reader:PosixReader={platform:process.platform,ps:execute,stat:linuxStat,image:linuxImage};
const missing=(error:unknown)=>['ENOENT','ESRCH'].includes((error as NodeJS.ErrnoException).code??'');
const ended=(row:ProcessIdentity)=>['Z','X'].includes(row.state??'');
function psPidsOutOfRange(error:unknown,pids:number[]):Set<string>|undefined{
  const value=error as PosixCommandError|undefined;
  if(value?.code!==1||value.killed||value.signal)return;
  const diagnosed=new Set<string>();
  for(const line of value.stderr?.trim().split(/\r?\n/)??[]){
    const match=/^ps: process id too large: ([1-9][0-9]*)$/.exec(line);
    if(!match||!pids.some(pid=>String(pid)===match[1]))return;
    diagnosed.add(match[1]!);
  }
  if(diagnosed.size)return diagnosed;
}
export async function readPosixAncestry(pid:number,depth:number,deadline:number,io:PosixReader=reader):Promise<ProcessAncestry>{
  const ancestors:ProcessIdentity[]=[],seen=new Set<number>();let current=pid,complete=false,reason='depth';
  const readOutput=async(command:string,args:string[],maxBuffer:number,allowPartial=false):Promise<string>=>{
    const timeout=remainingTime(deadline,2000);
    let stdout:string;
    try{({stdout}=await io.ps(command,args,{timeout,env:psEnvironment(io.platform),maxBuffer}));}
    catch(error){
      const value=error as PosixCommandError|null|undefined;

      if(value?.killed===true&&(value.code===null||typeof value.code==='number'))
        throw new BridgeError('timeout','系统进程身份查询超时。');
      if(value?.code!==1||value.signal||(!allowPartial&&(value.stdout?.trim()||value.stderr?.trim())))throw error;
      stdout=value.stdout??'';
    }
    remainingTime(deadline,2000);
    return stdout;
  };
  const readPs=async(pids:number[],fields=PS_IDENTITY_FIELDS):Promise<Map<number,ProcessIdentity>>=>{
    const rows=new Map<number,ProcessIdentity>();let pending=pids;
    while(pending.length){
      let stdout:string,absent:Set<string>|undefined;
      try{stdout=await readOutput(io.platform==='darwin'?'/bin/ps':'ps',['-ww','-o',fields,'-p',pending.join(',')],16*1024*1024);}
      catch(error){
        absent=io.platform==='darwin'?psPidsOutOfRange(error,pending):undefined;
        if(!absent)throw error;
        remainingTime(deadline,2000);stdout=(error as PosixCommandError).stdout??'';
      }
      const parsed=stdout.split('\n').flatMap(line=>{const row=parsePsProcess(line);return row?[row]:[];});
      const requested=parsed.filter(row=>pending.includes(row.pid));
      if(stdout.trim()&&!requested.length||parsed.some(row=>absent?.has(String(row.pid))))
        throw new BridgeError('process_identity_unknown','系统进程快照无法解析。');
      for(const row of requested)rows.set(row.pid,row);
      if(!absent)break;

      pending=pending.filter(pid=>!absent.has(String(pid))&&!rows.has(pid));
    }
    return rows;
  };
  while(current>0&&ancestors.length<depth){
    remainingTime(deadline,2000);
    if(seen.has(current))throw new BridgeError('process_identity_unknown','系统进程父链存在循环。');
    seen.add(current);let row:ProcessIdentity|undefined;
    if(io.platform!=='linux')row=(await readPs([current])).get(current);
    else{
      let stat:string|undefined;try{stat=io.stat(current);}catch(error){if(!missing(error))throw error;}
      if(stat!==undefined){
        let image:string|undefined;try{image=io.image(current);}catch{                                     }
        row=parseProcProcess(current,stat,image);
      }
    }
    if(!row||ancestors.length&&ended(row)){complete=true;reason=ancestors.length?'parent_missing':'missing';break;}
    const previous=ancestors.at(-1);
    const newer=previous&&(io.platform==='linux'?BigInt(row.startedAt)>BigInt(previous.startedAt):Date.parse(row.startedAt+' UTC')>Date.parse(previous.startedAt+' UTC'));
    if(newer){complete=true;reason='parent_reused';break;}
    ancestors.push(row);current=row.parentPid;
    if(current===0||io.platform==='darwin'&&current===1){complete=true;reason='root';break;}
  }

  const renamed=io.platform==='darwin'?ancestors.filter(value=>!value.image&&!ended(value)):[];
  if(renamed.length){
    const pids=renamed.map(value=>value.pid),kernel=await readPs(pids,PS_IDENTITY_FIELDS.replace('comm=','ucomm='));

    const stdout=await readOutput('/usr/sbin/lsof',['-nP','-a','-p',pids.join(','),'-d','txt','-F0pftn'],1024*1024,true);
    const images=new Map<number,Set<string>>();
    for(const {pid,fd,type,name} of parseLsofFields(stdout)){
      if(fd!=='txt'||type!=='REG'||!name||!path.posix.isAbsolute(name)||!matchesKernelName(kernel.get(pid)?.name,path.posix.basename(name)))continue;
      const candidates=images.get(pid)??new Set<string>();candidates.add(name);images.set(pid,candidates);
    }
    for(const value of renamed){
      const native=kernel.get(value.pid);if(!native)continue;
      if(native.startedAt!==value.startedAt)throw new BridgeError('process_identity_unknown','进程代次在程序映像核验期间变化。');

      const candidates=images.get(value.pid);if(candidates?.size===1)value.image=[...candidates][0];
      if(/\s/.test(value.name)||value.name===native.name&&value.image)value.name=value.image?path.posix.basename(value.image):native.name;
    }
  }


  const finalPs=io.platform!=='linux'&&(ancestors.length>1||renamed.length)?await readPs(ancestors.map(row=>row.pid)):undefined;
  if(ancestors.length>1||renamed.length)for(let index=0;index<ancestors.length;index++){
    const row=ancestors[index]!;let final:ProcessIdentity;
    try{if(finalPs){const found=finalPs.get(row.pid);if(!found)throw Object.assign(Error('进程已退出'),{code:'ENOENT'});final=found;}else final=parseProcProcess(row.pid,io.stat(row.pid));}catch(error){
      if(!missing(error))throw error;
      ancestors.splice(index);complete=true;reason=index?'parent_missing':'missing';break;
    }
    if(final.startedAt!==row.startedAt)throw new BridgeError('process_identity_unknown','进程代次在父链核验期间变化。');
    if(ended(final)){ancestors.splice(index);complete=true;reason=index?'parent_missing':'missing';break;}
    if(index+1<ancestors.length&&final.parentPid!==ancestors[index+1]!.pid){
      row.parentPid=final.parentPid;ancestors.splice(index+1);complete=final.parentPid<=1;reason=complete?'root':'parent_changed';break;
    }
  }
  return{ancestors,complete,reason,source:io.platform==='linux'?'proc':'ps'};
}

function matchesKernelName(kernel:string|undefined,name:string):boolean{

  if(kernel===undefined)return false;
  return name===kernel||Buffer.byteLength(kernel)===16&&name.startsWith(kernel);
}
