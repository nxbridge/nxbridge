import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {release,uptime} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {currentLinuxBootId} from './owned-processes.js';

export type CreationBoot = {domain:'windows';machine:string;uptime:number}|{domain:'linux'|'wsl2';machine:string;bootId:string};
const run=promisify(execFile);
const digest=(machine:string)=>createHash('sha256').update(machine.toLowerCase()).digest('hex');
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
let windowsMachine:Promise<string|undefined>|undefined;

export async function currentCreationBoot():Promise<CreationBoot|undefined>{
  if(process.platform==='win32'){
    const root=process.env.SystemRoot;
    if(!root||!path.isAbsolute(root))return;
    windowsMachine??=run(path.join(root,'System32','reg.exe'),['query','HKLM\\SOFTWARE\\Microsoft\\Cryptography','/v','MachineGuid','/reg:64'],
      {encoding:'utf8',windowsHide:true,timeout:3000}).then(({stdout})=>{
      const guid=/\bMachineGuid\s+REG_SZ\s+([0-9a-f-]{36})\s*$/im.exec(stdout)?.[1];
      return guid&&uuid.test(guid)?digest(guid):undefined;
    },()=>undefined);
    const machine=await windowsMachine;
    if(machine)return{domain:'windows',machine,uptime:uptime()};
  }else if(process.platform==='linux'){
    const kernel=release(),domain=/microsoft-standard.*wsl2/i.test(kernel)?'wsl2':
      /microsoft|wsl/i.test(kernel)||process.env.WSL_DISTRO_NAME||process.env.WSL_INTEROP?undefined:'linux';
    const bootId=currentLinuxBootId();
    const distro=process.env.WSL_DISTRO_NAME;
    if(!domain||!bootId||!uuid.test(bootId)||domain==='wsl2'&&!distro)return;
    let machine:string;
    try{machine=readFileSync('/etc/machine-id','utf8').trim();}catch{return;}
    if(/^[0-9a-f]{32}$/i.test(machine))return{domain,machine:digest(domain==='wsl2'?JSON.stringify([machine,distro]):machine),bootId};
  }
}

export function creationBootChanged(before:CreationBoot,current:CreationBoot|undefined):boolean{
  if(!current||!/^[0-9a-f]{64}$/.test(before.machine)||before.machine!==current.machine||before.domain!==current.domain)return false;
  if(before.domain==='windows')return current.domain==='windows'&&Number.isFinite(before.uptime)&&current.uptime>=0&&before.uptime>current.uptime;
  return current.domain!=='windows'&&uuid.test(before.bootId)&&uuid.test(current.bootId)&&before.bootId.toLowerCase()!==current.bootId.toLowerCase();
}
