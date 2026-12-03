import {embeddedSource} from "../shared/embedded-source.js";
import { existsSync, readFileSync, mkdirSync, chmodSync, unlinkSync, lstatSync, readdirSync, renameSync, rmdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile, atomicWriteText, retryWindowsFileOperation } from '../storage/atomic-file.js';
import {stateDirectory,syncDirectory} from '../storage/state-directory.js';
import { managedMarker, matchesManagedMarker, inside, ownsFile, cacheBelongsTo, type ManagedFile } from './installation.js';
import { pluginFileHashes, type InstallReceipt } from './runtime-install.js';
import { processIdentity, liveProcess } from '../process/process.js';
import {BridgeError,describeError} from '../shared/errors.js';
import {sameDirectory} from '../shared/files.js';
import type { DatabaseSync } from 'node:sqlite';
import {captureCodexHookRefresh,publishCodexHookRefresh,type CodexHookRefresh} from '../hosts/codex/codex-hook-refresh.js';
import {deferredCodexUserHookJournal,planCodexUserHookContentChange,publishCodexUserHookContentChange,type CodexUserHookContentChange} from '../hosts/codex/codex-user-hook-generations.js';

type Checkpoint=(step:string)=>void;
interface Write {file:string;before:string|null;after:string}
interface Base {version:1|2;owner:string;process:{pid:number;startedAt:string};label:string;hookRefresh?:CodexHookRefresh[]}
interface FilesIntent extends Base {kind:'files';writes:Write[];hookRefreshHomes?:string[]}
interface CacheIntent extends Base {kind:'cache';host:'codex'|'claude';hostHome:string;source:string;target:string;before:Record<string,string>;after:Record<string,string>;temporaryToken?:string;userHookContent?:CodexUserHookContentChange}
type Intent=FilesIntent|CacheIntent;
interface CacheSnapshot {current:Record<string,string>;contents:Map<string,Buffer>}
const pendingFile=(home:string)=>path.join(home,'setup-pending.json');
const text=(file:string)=>{
  try{if(!lstatSync(file).isFile())conflict([file],'目标不再是原来的普通文件');return readFileSync(file,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;if((error as NodeJS.ErrnoException).code==='ENOTDIR')conflict([file],'目标的上级目录被替换为文件');throw error;}
};
const json=(value:unknown)=>JSON.stringify(value,null,2)+'\n';
let identity:ReturnType<typeof processIdentity>|undefined;
const owner=()=>identity??=processIdentity(process.pid);
const key=(value:string)=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
const same=(a:string,b:string)=>key(a)===key(b);

function conflict(files:string[],reason='文件与提交前或预定内容不符'):never{
  throw new BridgeError('setup_recovery_conflict',`中断的安装尚未恢复：${reason}。未覆盖以下文件：\n${files.join('\n')}\n请先保存这些文件的副本，再依据 setup-pending.json 中的提交前/预定内容（缓存的预定内容在记录的 source 目录）恢复这些文件，然后再运行一次同样的命令。不要删除配置或修改权限；恢复记录仍保留。`);
}

function safeTree(scope:string,file:string):void{
  try{if(lstatSync(file).isSymbolicLink())conflict([file],'恢复路径被替换为链接');}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  let parent=file;while(!existsSync(parent))parent=path.dirname(parent);
  let base:string,actual:string;
  try{base=realpathSync.native(scope);actual=realpathSync.native(parent);}catch{conflict([file],'无法核验恢复路径，请先恢复它原来的上级目录');}
  if(!same(base,actual)&&!inside(base,actual))conflict([file],'恢复路径实际指向记录目录之外');
}

function snapshot(directory:string,host:'codex'|'claude',contents?:Map<string,Buffer>):Record<string,string>{
  try{return pluginFileHashes(directory,host,contents);}catch(error){conflict([directory],`无法核验插件目录，请先恢复该目录：${error instanceof Error?error.message:String(error)}`);}
}

function cacheChanges(intent:CacheIntent,current:Record<string,string>):string[]{
  return [...new Set([...Object.keys(current),...Object.keys(intent.before),...Object.keys(intent.after)])].filter(file=>current[file]!==intent.before[file]&&current[file]!==intent.after[file]);
}

function cacheCommittedAt(intent:CacheIntent,at:number):number{
  for(const file of new Set([...Object.keys(intent.before),...Object.keys(intent.after)])){
    if(intent.before[file]===intent.after[file])continue;
    let target=path.join(intent.target,file);
    if(intent.after[file]===undefined){
                                           
      while(target!==intent.target&&!existsSync(target))target=path.dirname(target);
    }
    const info=lstatSync(target,{throwIfNoEntry:false});
    if(info&&!info.isSymbolicLink())at=Math.max(at,info.mtimeMs);
  }
  return at;
}

function removeEmptyDirectories(directory:string):void{
  if(!existsSync(directory))return;
  for(const item of readdirSync(directory,{withFileTypes:true}))if(item.isDirectory()){
    const child=path.join(directory,item.name);removeEmptyDirectories(child);
    if(!readdirSync(child).length)retryWindowsFileOperation(()=>rmdirSync(child),child);
  }
}

function finish(home:string,intent:Intent,checkpoint:Checkpoint):void{
  const file=pendingFile(home);
  if(intent.kind==='cache'&&intent.version===2&&intent.userHookContent){
    const deferred=deferredCodexUserHookJournal(home,intent.temporaryToken!),earlier=text(deferred);
    if(earlier!==null){
                                            
      if(earlier!==text(file))conflict([file,deferred],'钩子待补录日志身份冲突');
    }else{
      try{publishCodexUserHookContentChange(home,intent.userHookContent);}
      catch{
                                                   
        retryWindowsFileOperation(()=>renameSync(file,deferred),file);
        try{syncDirectory(home);}
        catch(error){process.stderr.write(`nxbridge：钩子待补录日志已移交（${deferred}）。无法确认目录已同步到磁盘（${describeError(error)}）。\n`);}
        checkpoint(intent.label+':user-hook-generations');
        return;
      }
    }
    checkpoint(intent.label+':user-hook-generations');
  }
  retryWindowsFileOperation(()=>unlinkSync(file),file);
}

function apply(home:string,intent:Intent,checkpoint:Checkpoint=()=>{},cached?:CacheSnapshot):void{
  if(intent.kind==='files'){
    const changed=intent.writes.filter(w=>{const value=text(w.file);return value!==w.before&&value!==w.after;});
    if(changed.length)conflict(changed.map(w=>w.file));
    for(let index=0;index<intent.writes.length;index++){
      const w=intent.writes[index]!;
      if(text(w.file)!==w.after){stateDirectory(path.dirname(w.file));atomicWriteText(w.file,w.after);}
      if(process.platform!=='win32'&&path.basename(w.file)==='nxbridge')chmodSync(w.file,0o755);
      checkpoint(intent.label+':write:'+index);
    }
  }else{
    if(intent.temporaryToken!==undefined&&(typeof intent.temporaryToken!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(intent.temporaryToken)))conflict([pendingFile(home)],'缓存临时令牌格式无效，请恢复原记录后重试');
                                               
    if(intent.host==='claude'){delete intent.before['.orphaned_at'];delete intent.after['.orphaned_at'];}
    if(!cached){
      safeTree(home,intent.source);safeTree(intent.hostHome,intent.target);
      const contents=new Map<string,Buffer>();
      if(!existsSync(intent.source)||!isDeepStrictEqual(snapshot(intent.source,intent.host,contents),intent.after))conflict([intent.source],'插件恢复来源缺失或已改变，请恢复该目录后重试');
                                                     
      if(intent.temporaryToken)for(const file of Object.keys(intent.after)){
        const temporary=path.join(intent.target,file)+'.'+intent.temporaryToken+'.tmp';
        if(existsSync(temporary)){safeTree(intent.hostHome,temporary);retryWindowsFileOperation(()=>unlinkSync(temporary),temporary);}
      }
      cached={current:existsSync(intent.target)?snapshot(intent.target,intent.host):{},contents};
    }
    const changed=cacheChanges(intent,cached.current);if(changed.length)conflict(changed.map(file=>path.join(intent.target,file)));
                                               
    for(const file of Object.keys(intent.before).filter(file=>intent.after[file]===undefined)){
      const target=path.join(intent.target,file);
      if(existsSync(target))retryWindowsFileOperation(()=>unlinkSync(target),target);
      checkpoint(intent.label+':remove:'+file);
    }
    removeEmptyDirectories(intent.target);checkpoint(intent.label+':removed');
    for(const [file,hash] of Object.entries(intent.after)){
      const content=cached.contents.get(file)!;
      const target=path.join(intent.target,file);
      if(cached.current[file]!==hash){stateDirectory(path.dirname(target));atomicWriteFile(target,content,{temporaryToken:intent.temporaryToken});}
      checkpoint(intent.label+':write:'+file);
    }
    checkpoint(intent.label+':copied');
  }
  const refreshHomes=intent.kind==='files'?intent.hookRefreshHomes??[]:intent.host==='codex'&&!isDeepStrictEqual(intent.before,intent.after)?[intent.hostHome]:[];
  if(refreshHomes.length){
                                          
    if(!intent.hookRefresh){
      intent.hookRefresh=refreshHomes.map(configHome=>captureCodexHookRefresh(home,configHome,randomUUID()));
      if(intent.kind==='cache'&&intent.version===2&&intent.userHookContent){
                                                    
        intent.userHookContent.at=cacheCommittedAt(intent,intent.userHookContent.at);
      }
      atomicWriteText(pendingFile(home),json(intent));
    }
    for(const refresh of intent.hookRefresh)publishCodexHookRefresh(home,refresh);
    checkpoint(intent.label+':hook-refresh');
  }
  finish(home,intent,checkpoint);
  checkpoint(intent.label+':complete');
}

function commit(home:string,intent:Omit<FilesIntent,'process'|'version'|'owner'>|Omit<CacheIntent,'process'|'version'|'owner'>,process:Base['process'],checkpoint:Checkpoint=()=>{},cached?:CacheSnapshot):void{
  if(existsSync(pendingFile(home)))throw new BridgeError('setup_pending','已有未完成的安装提交；请再运行一次同样的命令自动恢复。');
  const userHookContent=intent.kind==='cache'&&intent.host==='codex'&&!isDeepStrictEqual(intent.before,intent.after)?
    planCodexUserHookContentChange(home,intent.hostHome,intent.before,intent.after):undefined;
  const value={...intent,...(intent.kind==='cache'?{temporaryToken:randomUUID()}:{}),...(userHookContent?{userHookContent}:{}),version:userHookContent?2:1,owner:managedMarker(home),process} as Intent;
                                          
  atomicWriteText(pendingFile(home),json(value),{exclusive:true});checkpoint(value.label+':intent');
  apply(home,value,checkpoint,cached);
}

export async function recoverSetup(home:string,dryRun=false):Promise<string[]>{
  if(!existsSync(pendingFile(home)))return[];
                                              
                                    
  let lock:DatabaseSync|undefined;
  if(!dryRun){
    const file=path.join(home,'setup-recovery.db');
    try{const {DatabaseSync:RecoveryDatabase}=await import('node:sqlite');lock=new RecoveryDatabase(file);lock.exec(                          embeddedSource("sql", `BEGIN EXCLUSIVE`));}
    catch(error){lock?.close();if((error as {errcode?:number}).errcode===5)throw new BridgeError('setup_in_progress','另一个进程正在恢复安装，请等它结束后重试；没有停止该进程。');throw new BridgeError('setup_recovery_lock',`无法取得安装恢复锁 ${file}：${error instanceof Error?error.message:String(error)}。请先关闭正在恢复的 setup/update，再运行一次同样的命令；未修改配置或权限。`);}
  }
  try{
                                    
  if(!existsSync(pendingFile(home)))return[];
  let intent:Intent;try{intent=JSON.parse(readFileSync(pendingFile(home),'utf8'));}catch{conflict([pendingFile(home)],'恢复记录无法读取，请从备份恢复该记录后重试');}
                                        
  const knownVersion=intent?.version===1||intent?.version===2&&intent.kind==='cache'&&intent.host==='codex'&&
    typeof intent.temporaryToken==='string'&&!!intent.userHookContent&&sameDirectory(intent.userHookContent.configHome,intent.hostHome)&&
    Array.isArray(intent.userHookContent.windows)&&Number.isFinite(intent.userHookContent.at);
  if(!knownVersion||!matchesManagedMarker(intent.owner,home))conflict([pendingFile(home)],'恢复记录版本或归属无效，请使用对应版本恢复后重试');
  if(intent.process.pid!==process.pid&&liveProcess(intent.process.pid)){
    let live=false;try{live=(await processIdentity(intent.process.pid)).startedAt===intent.process.startedAt;}catch(error){if((error as BridgeError).code!=='process_missing')throw error;}
    if(live)throw new BridgeError('setup_in_progress',`进程 ${intent.process.pid} 正在安装，请等待它结束后重试；没有停止该进程。`);
  }
  if(dryRun)throw new BridgeError('setup_recovery_pending',`检测到中断的安装（${pendingFile(home)}）。去掉 --dry-run 再运行一次同样的命令，就会接着装完；这次没有写入任何内容。`);
  apply(home,intent);
  return['已自动完成中断的安装提交，保留原来的配对和用户配置。'];
  }finally{lock?.close();}
}

export async function commitActivation(home:string,state:{managedFiles?:ManagedFile[];[key:string]:any},files:ManagedFile[],receipt:InstallReceipt,checkpoint?:Checkpoint,hookRefreshHomes:string[]=[]):Promise<void>{
  const writer=await owner();
  for(const old of state.managedFiles??[]){const current=text(old.file);if(current!==null&&current!==old.content)conflict([old.file],'已登记的命令文件在提交前被修改');}
  for(const file of files)if(text(file.file)!==null&&!ownsFile(file.file,home))conflict([file.file],'新命令位置出现了不属于本次安装的文件');
  const obsolete=(state.managedFiles??[]).filter(old=>!files.some(f=>same(f.file,old.file)));
  const next={...state,managedFiles:[...files,...obsolete]};
  const outputs=[...files,{file:path.join(home,'setup-state.json'),content:json(next)},{file:path.join(home,'install-manifest.json'),content:json(receipt)}];
  const writes=outputs.map(f=>({file:f.file,before:text(f.file),after:f.content}));
  commit(home,{kind:'files',label:'activation',writes,...(hookRefreshHomes.length?{hookRefreshHomes}:{})},{pid:writer.pid,startedAt:writer.startedAt},checkpoint);state.managedFiles=next.managedFiles;
}

export async function commitCache(home:string,host:'codex'|'claude',hostHome:string,source:string,target:string,checkpoint?:Checkpoint):Promise<void>{
  const writer=await owner();
  if(!cacheBelongsTo(target,host,home))throw new BridgeError('cache_conflict',`${target} 无法核验为 ${home} 这套 nxbridge 安装的自有缓存，未覆盖。请确认当前 NXBRIDGE_HOME 与 ${host} 配置目录是否配套；若缓存属于另一套安装，请使用那套安装维护，或让不同安装使用独立的 ${host} 配置目录后重新执行 setup。`);
  safeTree(home,source);safeTree(hostHome,target);
                                              
  const contents=new Map<string,Buffer>(),before=snapshot(target,host),after=snapshot(source,host,contents);
  commit(home,{kind:'cache',label:'cache:'+host,host,hostHome,source,target,before,after},{pid:writer.pid,startedAt:writer.startedAt},checkpoint,{current:before,contents});
}

                                            
export async function repairCodexCache(home:string,hostHome:string,target:string,source?:string,checkpoint?:Checkpoint):Promise<boolean>{
  const writer=source?await owner():undefined;
  const fail=(reason:string):never=>{throw new BridgeError('cache_conflict',`${target} 的插件缓存不完整，${reason}，未覆盖无法核验的内容。请先等使用该配置目录的 Codex 会话退出，保存并将这个目录移到插件缓存目录之外，再用原 Codex 命令和配置目录执行 plugin add nxbridge@nxbridge-local --json；该命令会启用插件，如果原先禁用，请随后再次禁用。最后运行 nxbridge update。`);};
  try{safeTree(hostHome,target);}catch{fail('目录实际位置或链接无法核验');}
  if(cacheBelongsTo(target,'codex',home))return false;
  const currentContents=new Map<string,Buffer>();
  let before:Record<string,string>;
  try{before=existsSync(target)?pluginFileHashes(target,'codex',currentContents):{};}catch{fail('目录包含链接、特殊文件或无法读取的内容');}
  const metadata=(name:string):Record<string,unknown>|undefined=>{
    const content=currentContents.get(name);if(!content)return;
    try{const value=JSON.parse(content.toString('utf8'));return value&&typeof value==='object'&&!Array.isArray(value)?value:undefined;}catch{return;}
  };
  const runtime=metadata('runtime.json'),manifest=metadata('.codex-plugin/plugin.json');
  if(typeof runtime?.home==='string'&&!sameDirectory(runtime.home,home))fail('runtime.json 明确属于另一套安装');
  if(typeof manifest?.name==='string'&&manifest.name!=='nxbridge')fail('清单明确属于另一个插件');
  if(!source)return false;
  try{safeTree(home,source);}catch{fail('私有载荷来源无法核验：'+source);}
  const contents=new Map<string,Buffer>(),after=snapshot(source,'codex',contents);
  const unknown=Object.keys(before!).filter(file=>after[file]===undefined);if(unknown.length)fail('存在未登记的文件 '+unknown.join('、'));
                                            
  commit(home,{kind:'cache',label:'cache:codex',host:'codex',hostHome,source,target,before:before!,after},{pid:writer!.pid,startedAt:writer!.startedAt},checkpoint,{current:before!,contents});
  return true;
}
