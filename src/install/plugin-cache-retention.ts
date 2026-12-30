import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { cp,rename,rm,unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {atomicJsonAsync,readJson,sameDirectory} from '../shared/files.js';
import { cacheBelongsTo, installedCacheDirectories, managedMarker, matchesManagedMarker } from './installation.js';
import { fileHashes } from './runtime-install.js';
import {BridgeError} from '../shared/errors.js';
import { atomicWriteFileAsync, retryWindowsFileOperationAsync } from '../storage/atomic-file.js';
import { syncDirectoryAsync } from '../storage/state-directory.js';
import { nativeProcessProbe, processIdentity, probeProcesses } from '../process/process.js';
import {withSetupRecoveryLock} from './setup-journal.js';

interface SavedCache {hostHome:string;directory:string;backup:string;files:Record<string,string>}
interface PendingCaches {owner:string;root:string;process:{pid:number;startedAt:string};caches:SavedCache[];phase?:'restored'}
const pendingFile=(home:string)=>path.join(home,'cache-retention-pending.json');
const fail=(file:string,reason:string):never=>{throw new BridgeError('cache_retention_pending',`${reason}：${file}。现有缓存及恢复资料已保留，请重新运行 nxbridge update 恢复；不要删除恢复记录。`);};

function safeParent(scope:string,file:string):void{

  for(let current=path.resolve(file);path.relative(scope,current)!=='';current=path.dirname(current)){
    if(path.dirname(current)===current)fail(file,'缓存恢复路径超出了原配置目录');
    try{
      if(!lstatSync(current).isDirectory())fail(file,'缓存恢复路径包含链接或非目录');
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
}

function backupRoot(home:string,root:string):string{
  const directory=path.resolve(root),parent=path.dirname(directory);
  if(path.basename(parent)!=='cache-retention-backups'||!sameDirectory(path.dirname(parent),home))fail(directory,'缓存副本路径不在本次安装的 cache-retention-backups 内');
  try{safeParent(path.dirname(parent),directory);}catch{fail(directory,'无法核验 cache-retention-backups 内的副本路径');}
  return directory;
}


export async function recoverRetainedCaches(home:string,dryRun=false):Promise<string[]>{
  if(!existsSync(pendingFile(home)))return[];
  return dryRun?restoreRetainedCaches(home,true):withSetupRecoveryLock(home,()=>restoreRetainedCaches(home));
}
async function restoreRetainedCaches(home:string,dryRun=false):Promise<string[]>{
  const file=pendingFile(home);if(!existsSync(file))return[];
  const value=(()=>{try{return readJson<PendingCaches>(file);}catch{return fail(file,'缓存恢复记录无法读取');}})();
  if(!matchesManagedMarker(value?.owner,home)||!Array.isArray(value.caches)||!value.process||!Number.isSafeInteger(value.process.pid)||value.process.pid<=0||typeof value.process.startedAt!=='string'||typeof value.root!=='string'||value.phase!==undefined&&value.phase!=='restored')fail(file,'缓存恢复记录的归属或格式无效');
  if(value.process.pid!==process.pid&&(await probeProcesses([nativeProcessProbe(value.process)]))[0]!=='dead')fail(file,'原安装进程尚未退出或无法核验');
  if(dryRun)fail(file,'检测到中断的旧缓存保留，本次预览未修改文件');
  const savedRoot=backupRoot(home,value.root);
  const restored:string[]=[];
  if(value.phase!=='restored')for(const cache of value.caches){
    let changed=false;
    const root=path.join(cache.hostHome,'plugins','cache','nxbridge-local','nxbridge');
    if(!sameDirectory(path.dirname(cache.directory),root)||!sameDirectory(path.dirname(cache.backup),savedRoot))fail(file,'缓存恢复位置与原安装记录不符');
    safeParent(cache.hostHome,cache.directory);safeParent(savedRoot,cache.backup);
    if(existsSync(cache.directory)){
      const current=fileHashes(cache.directory);
      if(Object.entries(current).some(([file,hash])=>cache.files[file]!==hash))fail(cache.directory,'旧缓存位置已有不同内容，未覆盖');
      if(!isDeepStrictEqual(current,cache.files)){
        changed=true;
        const contents=new Map<string,Buffer>();
        if(!isDeepStrictEqual(fileHashes(cache.backup,[],contents),cache.files))fail(cache.backup,'旧缓存副本已改变');

        for(const [name,content] of contents)if(!Object.hasOwn(current,name)){
          const destination=path.join(cache.directory,name),parent=path.dirname(destination);
          safeParent(cache.hostHome,parent);mkdirSync(parent,{recursive:true});
          await atomicWriteFileAsync(destination,content,{exclusive:true});
        }
        if(!isDeepStrictEqual(fileHashes(cache.directory),cache.files))fail(cache.directory,'补齐期间旧缓存发生变化');
      }
    }else{
      changed=true;

      const stage=path.join(path.dirname(root),'.nxbridge-restore-'+randomUUID());
      try{
        await cp(cache.backup,stage,{recursive:true});
        if(!isDeepStrictEqual(fileHashes(stage),cache.files))fail(cache.backup,'旧缓存副本已改变');
        safeParent(cache.hostHome,cache.directory);
        mkdirSync(root,{recursive:true});await retryWindowsFileOperationAsync(()=>rename(stage,cache.directory),cache.directory);await syncDirectoryAsync(root);
      }finally{await removeDirectory(stage);}
    }
    if(changed)restored.push(cache.directory);
  }

  if(value.phase!=='restored')await atomicJsonAsync(file,{...value,phase:'restored'});
  await removeDirectory(savedRoot);await retryWindowsFileOperationAsync(()=>unlink(file),file);await syncDirectoryAsync(home);
  return value.phase==='restored'?value.caches.map(cache=>cache.directory):restored;
}

const removeDirectory=(directory:string)=>retryWindowsFileOperationAsync(()=>rm(directory,{recursive:true,force:true,maxRetries:3,retryDelay:80}),directory);


export function compareCacheVersions(left:string,right:string):number{
  if(left==='local'||right==='local')return left===right?0:left==='local'?1:-1;
  const parse=(value:string)=>/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  const a=parse(left),b=parse(right),order=(x:string,y:string)=>x===y?0:x<y?-1:1;
  if(!a||!b||[a[4],b[4]].some(pre=>pre?.split('.').some(part=>/^0\d+$/.test(part))))return order(left,right);
  for(let i=1;i<=3;i++){const x=BigInt(a[i]!),y=BigInt(b[i]!);if(x!==y)return x<y?-1:1;}
  if(a[4]===b[4])return 0;if(!a[4]||!b[4])return !a[4]?1:-1;
  const x=a[4].split('.'),y=b[4].split('.');
  for(let i=0;i<Math.max(x.length,y.length);i++){
    if(x[i]===undefined||y[i]===undefined)return x[i]===undefined?-1:1;
    if(x[i]===y[i])continue;
    const xn=/^\d+$/.test(x[i]!),yn=/^\d+$/.test(y[i]!);
    return xn&&yn?BigInt(x[i]!)<BigInt(y[i]!)?-1:1:xn!==yn?xn?-1:1:order(x[i]!,y[i]!);
  }
  return 0;
}

export async function withRetainedCodexCaches<T>(home:string,hostHomes:string[],targetVersion:string,work:()=>Promise<T>,onUnowned?:(directory:string)=>T):Promise<{value:T;restored:string[];unretained:string[]}>{
  return withSetupRecoveryLock(home,()=>retainCodexCaches(home,hostHomes,targetVersion,work,onUnowned));
}
async function retainCodexCaches<T>(home:string,hostHomes:string[],targetVersion:string,work:()=>Promise<T>,onUnowned?:(directory:string)=>T):Promise<{value:T;restored:string[];unretained:string[]}>{
  if(existsSync(pendingFile(home)))fail(pendingFile(home),'上次缓存保留尚未恢复');
  const all=[...new Set(hostHomes.flatMap(hostHome=>installedCacheDirectories(hostHome,'codex')))];
  for(const directory of all)if(!cacheBelongsTo(directory,'codex',home)){

    if(onUnowned)return{value:onUnowned(directory),restored:[],unretained:[]};
    fail(directory,'旧缓存无法核验为本次安装所有');
  }
  const directories=all.filter(directory=>compareCacheVersions(path.basename(directory),targetVersion)<0),unretained=all.filter(directory=>compareCacheVersions(path.basename(directory),targetVersion)>=0);
  const root=path.join(home,'cache-retention-backups',randomUUID()),caches:SavedCache[]=[];
  let published=false;
  try{
    for(const directory of directories){
      const hostHome=path.resolve(directory,'../../../../..');
      safeParent(hostHome,directory);backupRoot(home,root);
      const backup=path.join(root,String(caches.length)),files=fileHashes(directory);
      await cp(directory,backup,{recursive:true});
      if(!isDeepStrictEqual(fileHashes(backup),files))fail(backup,'旧缓存复制过程中发生变化');
      caches.push({hostHome,directory,backup,files});
    }
    if(!caches.length)return{value:await work(),restored:[],unretained};
    const identity=await processIdentity(process.pid),record:PendingCaches={owner:managedMarker(home),root,process:{pid:identity.pid,startedAt:identity.startedAt},caches};
    await atomicJsonAsync(pendingFile(home),record,{exclusive:true});published=true;
  }catch(error){

    let referenced=published;
    if(!referenced)try{referenced=JSON.parse(readFileSync(pendingFile(home),'utf8')).root===root;}
    catch(readError){referenced=(readError as NodeJS.ErrnoException).code!=='ENOENT';}
    if(!referenced&&existsSync(root))await removeDirectory(backupRoot(home,root));throw error;
  }
  let value:T,restored:string[];
  try{value=await work();}finally{restored=await restoreRetainedCaches(home);}
  return{value,restored,unretained};
}


export async function pruneRetainedCodexCaches(home:string,directories:string[],active:string[],restored:string[],nativeProcesses:()=>Promise<{pid:number;startedAt:string}[]>):Promise<{removed:string[];retained:string[];notes:string[]}>{
  const old=directories.filter(directory=>!active.some(current=>sameDirectory(current,directory))&&!restored.some(current=>sameDirectory(current,directory)));
  const removed:string[]=[],retained=directories.filter(directory=>restored.some(current=>sameDirectory(current,directory))),notes:string[]=[];
  if(!old.length)return{removed,retained,notes};
  return withSetupRecoveryLock(home,async()=>{
    let live:{pid:number;startedAt:string}[];
    try{live=await nativeProcesses();}catch{notes.push('无法核验本次安装已登记的 Codex 原生进程，旧插件缓存暂时保留。');return{removed,retained:[...retained,...old],notes};}
    if(live.length){notes.push('本次安装已登记的 Codex 原生进程仍在运行，旧插件缓存已保留；这些进程退出后的下次 update 会重新核验并清理。');return{removed,retained:[...retained,...old],notes};}
    for(const directory of old){
      if(!cacheBelongsTo(directory,'codex',home)){notes.push(`旧缓存归属无法核验，已保留 ${directory}`);retained.push(directory);continue;}
      safeParent(path.resolve(directory,'../../../../..'),directory);
      await removeDirectory(directory);removed.push(directory);
    }
    return{removed,retained,notes};
  });
}
