import {execFile} from 'node:child_process';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {psEnvironment} from '../process/posix/posix-process.js';
import {readWindowsFileOwners} from '../process/windows/windows-hook-identity.js';
import {BridgeError} from '../shared/errors.js';
import {remainingTime} from '../shared/time-budget.js';

export type BrokerResourceHolder={pid:number;startedAt?:string};
const execute=promisify(execFile);
const lockKey=(device:bigint,inode:bigint)=>{
  const major=(device>>8n&0xfffn)|(device>>32n&0xfffff000n);
  const minor=(device&0xffn)|(device>>12n&0xffffff00n);
  return major.toString(16)+':'+minor.toString(16)+':'+inode;
};


export function linuxDbLockHolders(table:string,keys:Set<string>):number[]{
  const pids=new Set<number>();
  for(const line of table.split('\n')){
    const match=/^\d+:\s+(?:POSIX|OFDLCK)\s+ADVISORY\s+(?:READ|WRITE)\s+(-?\d+)\s+([\da-f]+):([\da-f]+):(\d+)\s/i.exec(line);
    if(!match)continue;
    const pid=Number(match[1]);
    const resource=match[2]!.toLowerCase().replace(/^0+(?=.)/,'')+':'+match[3]!.toLowerCase().replace(/^0+(?=.)/,'')+':'+match[4];
    if(keys.has(resource)){
      if(!Number.isSafeInteger(pid)||pid<=0)throw new BridgeError('broker_resource_unverified','账本内核锁没有可核验的进程身份。');
      pids.add(pid);
    }
  }
  return [...pids];
}


export async function brokerResourceHolders(home:string,deadline:number):Promise<BrokerResourceHolder[]>{
  const files=['nxbridge.db','nxbridge.db-shm','nxbridge.db-wal','nxbridge.db-journal'].flatMap(name=>{
    const file=path.join(home,name),stat=lstatSync(file,{bigint:true,throwIfNoEntry:false});
    if(!stat)return [];
    if(!stat.isFile())throw new BridgeError('broker_resource_unverified','账本资源不是普通文件，无法核验占用进程。');
    return[{file:realpathSync.native(file),key:lockKey(stat.dev,stat.ino)}];
  });
  if(!files.length)return [];
  if(process.platform==='linux')return linuxDbLockHolders(readFileSync('/proc/locks','utf8'),new Set(files.map(row=>row.key))).map(pid=>({pid}));
  if(process.platform==='win32'){
    const found=new Map<string,BrokerResourceHolder>();
    for(const {file} of files)for(const row of await readWindowsFileOwners(file,deadline)){
      if(!Number.isSafeInteger(row.pid)||row.pid<=0||!/^\d+$/.test(row.startedAt))
        throw new BridgeError('broker_resource_unverified','Windows 未返回完整的账本占用代次。');
      found.set(row.pid+':'+row.startedAt,row);
    }
    return [...found.values()];
  }
  if(process.platform==='darwin'){
    let stdout:string;
    try{({stdout}=await execute('/usr/sbin/lsof',['-nP','-F0p','--',...files.map(row=>row.file)],{
      env:psEnvironment('darwin'),timeout:remainingTime(deadline,6000),maxBuffer:1024*1024
    }));}
    catch(error){
      const failure=error as {code?:number;stderr?:string;stdout?:string;killed?:boolean};
      if(failure.code!==1||failure.stderr?.trim()||failure.killed)throw new BridgeError('broker_resource_unverified','无法核验 macOS 的账本占用快照。');
      stdout=failure.stdout??'';
    }
    return [...new Set(stdout.split('\0').flatMap(field=>{
      const match=/^\s*p([1-9]\d*)$/.exec(field);
      const pid=Number(match?.[1]);
      return Number.isSafeInteger(pid)&&pid>0?[pid]:[];
    }))].map(pid=>({pid}));
  }
  throw new BridgeError('broker_resource_unverified','当前系统无法查询账本资源的内核持有者。');
}
