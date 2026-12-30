import {embeddedSource} from "../shared/embedded-source.js";
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {createRequire} from 'node:module';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import {rename,rm} from 'node:fs/promises';
import path from 'node:path';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import {CLI_PATH,PACKAGE_ROOT} from '../shared/package-location.js';
import { cacheBelongsTo, inside, managedMarker, matchesManagedMarker } from './installation.js';
import { generationFormat,compareGeneration, processIdentity,processArguments,probeProcesses,type ProcessIdentity } from '../process/process.js';
import {ownedProcesses,ownedRecordPredatesBoot,currentLinuxBootId} from '../process/owned-processes.js';
import type {BrokerOwnerRecord} from '../ipc/broker-owner.js';
import {BridgeError} from '../shared/errors.js';
import { resolveNodeRuntime } from './node-runtime.js';
import { retryWindowsFileOperationAsync } from '../storage/atomic-file.js';
import {stateDirectory} from '../storage/state-directory.js';
import {storageError} from '../storage/storage-errors.js';
import {ROOM_SCHEMA_MANIFEST_ENTRY,ROOM_SCHEMA_VERSION} from '../shared/room-schema-version.js';
import { pruneRuntimeCaches } from './runtime-caches.js';

const execute=promisify(execFile),OWNER='nxbridge-publish-v1';
const digest=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
export interface RuntimeReference {buildId:string;directory:string;entry:string;version:string}
export interface RuntimeManifest {owner:typeof OWNER;buildId:string;version:string;files:Record<string,string>;dependencies:Record<string,string>}
export interface RuntimeCandidate extends RuntimeReference {manifest:RuntimeManifest;reused:boolean;source:string;identityRevision?:string}
export interface RuntimePointer extends RuntimeReference {owner:string;node:string;home:string;source?:string;previous?:RuntimeReference}
export interface RuntimeProcess {
  owner:string;pid:number;generation:string;generationFormat?:ProcessIdentity['generationFormat'];entry:string;buildId?:string;
  role?:'broker'|'claude-worker';lockAware?:1;
}
export interface InstallReceipt {owner:string;buildId:string;roots:{directory:string;files:Record<string,string>}[]}
const runtimeProcessFile=(home:string,pid:number,generation:string)=>path.join(home,'run','runtime-'+pid+'-'+generation.replace(/[^\w-]/g,'_')+'.json');


export function runtimeEntriesChanged(previous:RuntimeManifest|undefined,candidate:RuntimeCandidate,entries:string[]):boolean{
  const pending=[...entries],seen=new Set<string>();
  while(pending.length){
    const name=pending.pop()!;if(seen.has(name))continue;seen.add(name);
    if(previous?.files[name]!==candidate.manifest.files[name])return true;
    const source=readFileSync(path.join(candidate.directory,name),'utf8');

    for(const match of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)["'](\.{1,2}\/[^"']+)["']/g)){
      const dependency=path.posix.normalize(path.posix.join(path.posix.dirname(name),match[1]!));
      if(Object.hasOwn(candidate.manifest.files,dependency))pending.push(dependency);
    }
  }
  return false;
}

export function fileHashes(root:string,ignore:string[]=[],contents?:Map<string,Buffer>):Record<string,string>{
  const files:Record<string,string>={};
  const walk=(directory:string,prefix:string)=>{
    if(!lstatSync(directory).isDirectory())throw new BridgeError('runtime_path','发布目录不能是链接或非普通目录：'+directory);
    for(const item of readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
      const file=path.join(directory,item.name),relative=prefix+item.name;if(ignore.includes(relative))continue;
      if(item.isSymbolicLink())throw new BridgeError('runtime_path','发布文件不能通过链接引用目录外的内容：'+file);
      if(item.isDirectory())walk(file,relative+'/');else if(item.isFile()){const content=readFileSync(file);Object.defineProperty(files,relative,{value:digest(content),enumerable:true,writable:true,configurable:true});contents?.set(relative,content);}else throw new BridgeError('runtime_path','发布目录不能包含非普通文件：'+file);
    }
  };
  walk(root,'');return files;
}

export function pluginFileHashes(root:string,host:'codex'|'claude',contents?:Map<string,Buffer>):Record<string,string>{
  return fileHashes(root,host==='claude'?['.orphaned_at']:[],contents);
}
export function runtimeManifest(root=PACKAGE_ROOT):RuntimeManifest|undefined{
  try{
    const file=path.join(root,'publish.json');if(!lstatSync(file).isFile())return;
    const value=readJson<RuntimeManifest>(file);return value.owner===OWNER&&typeof value.buildId==='string'&&typeof value.version==='string'&&!!value.files?value:undefined;
  }catch{return;}
}
interface RuntimeMarker {owner:string;identityRevision?:string}
function ownedRuntimeMarker(home:string,directory:string):RuntimeMarker|undefined{
  const root=path.join(home,'runtime'),marker=path.join(directory,'.nxbridge-runtime.json');
  try{
    if(!inside(root,directory)||!sameDirectory(path.dirname(directory),root)||!lstatSync(root).isDirectory()||!lstatSync(directory).isDirectory()||
      !inside(realpathSync.native(root),realpathSync.native(directory))||!lstatSync(marker).isFile())return;
    const value=readJson<RuntimeMarker>(marker);
    if(matchesManagedMarker(value.owner,home)&&runtimeManifest(directory)?.buildId===path.basename(directory))return value;
  }catch{return;}
}
export function ownsRuntime(home:string,directory:string):boolean{return !!ownedRuntimeMarker(home,directory);}
export function activeRuntime(home:string):RuntimePointer|undefined{
  try{const value=readJson<RuntimePointer>(path.join(home,'bin','runtime.json'));return matchesManagedMarker(value.owner,home)?value:undefined;}catch{return;}
}

export function pendingBrokerRuntime(home:string,buildId:string|undefined):{entry:string;manifest:RuntimeManifest}|undefined{
  if(typeof buildId!=='string'||!buildId)return;
  const current=activeRuntime(home);
  if(!current||current.buildId!==buildId||typeof current.directory!=='string'||!current.directory||
    typeof current.entry!=='string'||!current.entry||!ownsRuntime(home,current.directory))return;
  const entry=path.join(current.directory,'nxbridge.mjs'),manifest=runtimeManifest(current.directory);
  if(manifest?.buildId!==buildId||!manifest.files['nxbridge.mjs']||!sameDirectory(current.entry,entry)||
    !lstatSync(entry,{throwIfNoEntry:false})?.isFile())return;
  return {entry,manifest};
}
export function installedEntry(home:string):{node:string;entry:string}{const current=activeRuntime(home);return current?{node:resolveNodeRuntime(current.node),entry:current.entry}:{node:process.execPath,entry:CLI_PATH};}

function roomLedgerPresent(home:string):boolean{
  const file=path.join(home,'nxbridge.db');
  if(!existsSync(file))return false;
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  let db:InstanceType<typeof DatabaseSync>|undefined;
  try{db=new DatabaseSync(file,{readOnly:true,timeout:0});return Number(db.prepare(                          embeddedSource("sql", `PRAGMA user_version`)).get()?.user_version??0)>=ROOM_SCHEMA_VERSION;}
  catch(error){throw storageError(error,'runtime.ledger');}
  finally{db?.close();}
}
const writerUnavailable=()=>new BridgeError('schema_newer','当前账本需要支持房间的协调器，请使用支持此账本的 nxbridge 版本。');

export function assertRuntimeLedgerCompatibility(home:string,manifest:RuntimeManifest):void{
  if(!manifest.files[ROOM_SCHEMA_MANIFEST_ENTRY]&&roomLedgerPresent(home))throw writerUnavailable();
}

export function installedBrokerEntry(home:string):{node:string;entry:string}{
  const current=activeRuntime(home);
  if(!current)return{node:process.execPath,entry:CLI_PATH};
  const node=resolveNodeRuntime(current.node);
  if(runtimeManifest(current.directory)?.files[ROOM_SCHEMA_MANIFEST_ENTRY]||!roomLedgerPresent(home))return{node,entry:current.entry};

  const previous=current.previous,manifest=previous&&runtimeManifest(previous.directory);
  if(previous&&manifest?.buildId===previous.buildId&&manifest.files[ROOM_SCHEMA_MANIFEST_ENTRY]&&ownsRuntime(home,previous.directory))
    return{node,entry:path.join(previous.directory,'nxbridge.mjs')};
  throw writerUnavailable();
}
export function publishSource(home:string,from?:string):{directory:string;repair:boolean}{
  if(from){const directory=path.resolve(from);return{directory:runtimeManifest(directory)?directory:path.join(directory,'publish'),repair:false};}
  if(!runtimeManifest(PACKAGE_ROOT))return{directory:path.join(PACKAGE_ROOT,'publish'),repair:false};
  const current=activeRuntime(home),source=current?.source;
  if(source&&existsSync(path.join(source,'publish.json'))&&!sameDirectory(source,PACKAGE_ROOT))return{directory:source,repair:false};
  return{directory:PACKAGE_ROOT,repair:ownsRuntime(home,PACKAGE_ROOT)};
}
export function requireRuntimeManifest(root:string):RuntimeManifest{
  const manifest=runtimeManifest(root);
  if(!manifest)throw new BridgeError('publish_missing','没有找到构建好的 publish 目录。请在工程目录里先运行 npm run build:publish，或用 --from 指定一个 publish 目录。');
  return manifest;
}
export function verifyPublish(root:string,contents?:Map<string,Buffer>):RuntimeManifest{
  const manifest=requireRuntimeManifest(root);
  if(!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(manifest.version))throw new BridgeError('publish_invalid','发布版本号无效。');
  const files=fileHashes(root,['publish.json','.nxbridge-runtime.json'],contents);

  for(const relative of Object.keys(files)){
    const name=path.posix.basename(relative);
    if((name==='.DS_Store'||name==='Thumbs.db')&&!Object.hasOwn(manifest.files,relative)){
      delete files[relative];contents?.delete(relative);
    }
  }
  const drift=()=>new BridgeError('runtime_drift','发布目录与构建清单不一致，未切换当前版本。');
  const entries=Object.entries(files);
  if(entries.length!==Object.keys(manifest.files).length||entries.some(([name,hash])=>!Object.hasOwn(manifest.files,name)||manifest.files[name]!==hash))throw drift();
  const buildId=(files:RuntimeManifest['files'],dependencies:RuntimeManifest['dependencies'])=>manifest.version+'-'+digest(JSON.stringify({files,dependencies})).slice(0,12);
  const dependencies=Object.fromEntries(Object.keys(manifest.dependencies??{}).sort().map(name=>[name,manifest.dependencies[name]!]));

  if(manifest.buildId!==buildId(files,dependencies)&&manifest.buildId!==buildId(manifest.files,manifest.dependencies))throw drift();
  for(const name of ['nxbridge.mjs','question-control.mjs','plugins/claude/bridge.cjs','plugins/codex/bridge.cjs','nxbridge-collaboration.md'])if(!files[name])throw new BridgeError('publish_missing','发布目录缺少必要运行文件：'+name);
  if(Object.keys(files).some(file=>file.startsWith('plugins/agy/')))for(const name of ['bridge.cjs','plugin.json','hooks.json','mcp_config.json'])
    if(!files['plugins/agy/'+name])throw new BridgeError('publish_missing','发布目录缺少 Gemini 插件文件：'+name);
  if(Object.keys(files).some(file=>/(?:^|\/)(?:node_modules|tests|native-tests)(?:\/|$)|\.map$|\.d\.ts$/.test(file)))throw new BridgeError('publish_invalid','发布目录包含开发文件或未内联的依赖。');
  return manifest;
}
async function prepareNative(home:string,directory:string):Promise<string|undefined>{
  const {stdout}=await execute(process.execPath,['--no-warnings',path.join(directory,'nxbridge.mjs'),'prepare-native'],{cwd:directory,env:{...process.env,NXBRIDGE_HOME:home},windowsHide:true,timeout:35000,maxBuffer:1024*1024});

  try{
    const revision=JSON.parse(stdout).windowsHelper?.revision;
    if(typeof revision==='string'&&/^[a-f0-9]{16}$/.test(revision))return revision;
  }catch{                       }
}
export async function stageRuntime(home:string,source:string,manifest=requireRuntimeManifest(source)):Promise<RuntimeCandidate>{
  assertRuntimeLedgerCompatibility(home,manifest);
  const {buildId,version}=manifest,root=path.join(home,'runtime'),directory=path.join(root,buildId),entry=path.join(directory,'nxbridge.mjs');
  if(!inside(root,directory)||!sameDirectory(path.dirname(directory),root))throw new BridgeError('publish_invalid','发布构建编号不能包含目录路径。');
  stateDirectory(root);
  if(!lstatSync(root).isDirectory())throw new BridgeError('runtime_path','私有运行时根目录不能是链接：'+root);
  if(existsSync(directory)){
    if(!ownsRuntime(home,directory))throw new BridgeError('runtime_conflict','目标运行时目录不属于本次安装，未覆盖。');
    const verified=verifyPublish(directory);
    const identityRevision=process.platform==='win32'?await prepareNative(home,directory):undefined;
    if(identityRevision){
      const file=path.join(directory,'.nxbridge-runtime.json');
      try{
        const marker=readJson<RuntimeMarker>(file);
        if(marker.identityRevision!==identityRevision)atomicJson(file,{...marker,identityRevision});
      }catch{                                  }
    }
    return{buildId,version,directory,entry,manifest:verified,reused:true,source,identityRevision};
  }
  for(const name of Object.keys(manifest.files))if(name.includes('\\')||path.posix.isAbsolute(name)||name.split('/').some(segment=>!segment||segment==='.'||segment==='..'||segment.includes(':')))throw new BridgeError('publish_invalid','发布清单引用了无效路径：'+name);
  const contents=new Map<string,Buffer>(),checked=verifyPublish(source,contents);
  if(checked.buildId!==buildId)throw new BridgeError('runtime_drift','发布目录在暂存期间更换了构建，未切换当前版本。');
  const work=path.join(root,'.stage-'+randomUUID());mkdirSync(work);
  try{

    for(const [relative,content] of contents){
      const destination=path.join(work,relative);
      mkdirSync(path.dirname(destination),{recursive:true});writeFileSync(destination,content,{flag:'wx'});
    }
    atomicJson(path.join(work,'publish.json'),checked);
    let identityRevision:string|undefined;
    if(process.platform==='win32')identityRevision=await prepareNative(home,work);
    else await execute(process.execPath,['--no-warnings',path.join(work,'nxbridge.mjs'),'--version'],{cwd:work,env:{...process.env,NXBRIDGE_HOME:home},windowsHide:true,timeout:15000,maxBuffer:1024*1024});
    atomicJson(path.join(work,'.nxbridge-runtime.json'),{owner:managedMarker(home),buildId,identityRevision});
    try{await retryWindowsFileOperationAsync(()=>rename(work,directory),directory);}
    catch(error){
      if(!ownsRuntime(home,directory))throw error;
      const published=verifyPublish(directory);
      return{buildId,version,directory,entry,manifest:published,reused:true,source,identityRevision};
    }
    return{buildId,version,directory,entry,manifest:checked,reused:false,source,identityRevision};
  }finally{await rm(work,{recursive:true,force:true});}
}
export function pointerDetails(home:string,candidate:RuntimeCandidate):Record<string,unknown>{
  const old=activeRuntime(home),previous=old?.buildId===candidate.buildId?old.previous:old?.buildId&&old.directory?{buildId:old.buildId,directory:old.directory,entry:old.entry,version:old.version}:undefined;
  return{buildId:candidate.buildId,directory:candidate.directory,version:candidate.version,source:candidate.source,...(previous?{previous}:{})};
}
export async function registerRuntimeProcess(home:string,options?:{role:'broker';lockAware:true}|{role:'claude-worker'}):Promise<{file:string;record:RuntimeProcess}>{
  const generation=(await processIdentity(process.pid)).startedAt,buildId=runtimeManifest()?.buildId;
  const record:RuntimeProcess={owner:managedMarker(home),pid:process.pid,generation,generationFormat,entry:CLI_PATH,
    ...(buildId?{buildId}:{}),...(options?{role:options.role}:{}),...(options?.role==='broker'?{lockAware:1}:{})};
  const file=runtimeProcessFile(home,process.pid,generation);atomicJson(file,record);return{file,record};
}


export function runtimeProcessRecords(home:string):{records:{file:string;record:RuntimeProcess}[];notes:string[];recordIssues?:{file:string;reason:string}[]}{
  const run=path.join(home,'run'),records:{file:string;record:RuntimeProcess}[]=[],recordIssues:{file:string;reason:string}[]=[];
  let names:string[];
  try{names=readdirSync(run);}catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return{records,notes:[]};throw error;
  }
  for(const name of names.filter(value=>/^runtime-\d+-.+\.json$/.test(value))){
    const file=path.join(run,name);
    try{
      if(!lstatSync(file).isFile())throw new Error('非普通文件');
      const record=readJson<RuntimeProcess>(file);
      if(!matchesManagedMarker(record?.owner,home)||!Number.isSafeInteger(record.pid)||record.pid<=0||
        typeof record.generation!=='string'||!record.generation||typeof record.entry!=='string'||!path.isAbsolute(record.entry)||
        (record.role!==undefined&&record.role!=='broker'&&record.role!=='claude-worker')||
        (record.lockAware!==undefined&&(record.lockAware!==1||record.role!=='broker'))||
        path.basename(runtimeProcessFile(home,record.pid,record.generation))!==name)throw new Error('字段无效');
      records.push({file,record});
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')recordIssues.push({file,reason:'无法核验运行时登记 '+file+'。'});}
  }
  return{records,notes:recordIssues.map(issue=>issue.reason),...(recordIssues.length?{recordIssues}:{})};
}

type BrokerGeneration=Pick<ProcessIdentity,'pid'|'startedAt'>;

export async function requireNoOtherBroker(home:string,self?:BrokerGeneration,previous?:BrokerOwnerRecord,sealed?:BrokerGeneration):Promise<void>{
  const snapshot=ownedProcesses(home),candidates:{pid:number;procStart:string;generationFormat?:ProcessIdentity['generationFormat']}[]=[];
  if(snapshot.notes.length)throw new BridgeError('broker_legacy_unverified','协调器归属记录无法核验；未启动第二个协调器。请运行 nxbridge repair 查看状态。');
  const add=(pid:number,startedAt:string,format?:ProcessIdentity['generationFormat'])=>{

    if(format===undefined||format===generationFormat){
      if(self?.pid===pid&&self.startedAt===startedAt)return;
      if(previous?.state==='released'&&previous.pid===pid&&previous.startedAt===startedAt)return;
      if(sealed?.pid===pid&&sealed.startedAt===startedAt)return;
    }
    candidates.push({pid,procStart:startedAt,generationFormat:format});
  };
  for(const record of snapshot.records)if(record.role==='broker'&&!ownedRecordPredatesBoot(record))add(record.identity.pid,record.identity.startedAt,record.identity.generationFormat);
  const runtime=runtimeProcessRecords(home);
  if(runtime.notes.length){
    const joined=runtime.notes.join('；');
    throw new BridgeError('broker_legacy_unverified',joined+(/[。！？]$/.test(joined)?'':'。')+'请运行 nxbridge repair 查看状态。');
  }
  for(const {record:row} of runtime.records){
    if(row.role==='claude-worker')continue;
    if(!row.role){
      const known=snapshot.records.find(record=>!ownedRecordPredatesBoot(record)&&record.identity.pid===row.pid&&record.identity.startedAt===row.generation);
      if(known&&known.role!=='broker')continue;
      if(!known)try{
        const identity=await processIdentity(row.pid);
        const state=compareGeneration(row.generation,row.generationFormat,{generation:identity.startedAt});
        if(state==='dead')continue;
        if(state==='unknown'){add(row.pid,row.generation,row.generationFormat);continue;}
        const args=await processArguments(identity,1500),entry=args.findIndex(arg=>sameDirectory(arg,row.entry));
        if(entry>=0&&args[entry+1]==='claude-worker')continue;
      }catch(error){if((error as {code?:string}).code==='process_missing')continue;}
    }
    add(row.pid,row.generation,row.generationFormat);
  }


  if(previous&&previous.state!=='released'&&!(previous.bootId&&currentLinuxBootId()&&previous.bootId!==currentLinuxBootId()))
    add(previous.pid,previous.startedAt,generationFormat);
  const states=await probeProcesses(candidates,1500);
  const retained=new Set(candidates.flatMap(({pid},index)=>states[index]==='dead'?[]:[pid]));
  if(retained.size)throw new BridgeError('broker_legacy_unverified','原协调器仍存活或身份尚未确认（PID '+[...retained].join(', ')+'）；本次未重复启动。请运行 nxbridge repair 修复。');
}

export async function pruneRuntimes(home:string,removeAll=false,preparedRevision?:string):Promise<{removed:string[];protected:string[];notes:string[]}>{
  const root=path.join(home,'runtime'),run=path.join(home,'run'),protectedDirs=new Set<string>(),notes:string[]=[],removed:string[]=[];
  if(!existsSync(root))return{removed,protected:[],notes};
  const realRoot=realpathSync.native(root);
  const directories=readdirSync(root,{withFileTypes:true}).filter(item=>item.isDirectory()&&!item.name.startsWith('.')).map(item=>path.join(root,item.name));
  const records:{file:string;record:RuntimeProcess}[]=[];
  if(existsSync(run))for(const name of readdirSync(run).filter(name=>/^runtime-.*\.json$/.test(name))){
    const file=path.join(run,name);let record:RuntimeProcess;try{record=readJson(file);}catch{continue;}
    if(!matchesManagedMarker(record.owner,home))continue;
    records.push({file,record});
  }
  const states=await probeProcesses(records.map(({record})=>({pid:record.pid,procStart:record.generation,generationFormat:record.generationFormat})));
  for(const [index,{file,record}] of records.entries()){
    const state=states[index];
    const alive=state!=='dead';
    if(state==='unknown'){notes.push(`无法核验进程 ${record.pid} 的运行时引用，暂时保留。`);}
    if(!alive){try{unlinkSync(file);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}continue;}


    let realEntry=record.entry;
    try{realEntry=path.join(realpathSync.native(path.dirname(record.entry)),path.basename(record.entry));}catch{                         }
    for(const directory of directories){
      const physicalDirectory=path.join(realRoot,path.basename(directory));
      if(inside(directory,record.entry)||inside(physicalDirectory,record.entry)||inside(physicalDirectory,realEntry))protectedDirs.add(path.resolve(directory));
    }
  }

  const pointer=removeAll?undefined:activeRuntime(home),keep=[pointer?.directory,pointer?.previous?.directory].filter((value):value is string=>typeof value==='string');
  const retained=(directory:string)=>keep.some(value=>sameDirectory(value,directory));
  const retired=new Set<string|undefined>();
  for(const directory of directories){
    if(retained(directory)||protectedDirs.has(path.resolve(directory)))continue;
    const marker=ownedRuntimeMarker(home,directory);if(!marker)continue;
    retired.add(marker.identityRevision);
    rmSync(directory,{recursive:true,force:true});removed.push(directory);
  }
  if([...protectedDirs].some(directory=>!retained(directory)))notes.push('旧运行时仍被存活托管进程引用，已保留；该进程退出后会在下次更新时清理。');
  if(!removeAll){
    const deleted=new Set(removed),remaining=directories.filter(directory=>!deleted.has(directory));

    const builds=new Set(remaining.map(directory=>path.basename(directory)));
    const missing=records.some(({record},index)=>states[index]!=='dead'&&record.buildId&&!builds.has(record.buildId));
    if(!missing&&keep.every(directory=>builds.has(path.basename(directory))))await pruneRuntimeCaches(home,remaining,retired,preparedRevision);
  }
  return{removed,protected:[...protectedDirs],notes};
}
export function inspectRuntime(home:string):Record<string,unknown>{
  const pointer=activeRuntime(home);if(!pointer?.buildId)return{independent:false};
  const drift:string[]=[],missingCacheFiles:string[]=[];
  let activeDirectoryDrift:string|undefined;
  try{verifyPublish(pointer.directory);}catch(error){activeDirectoryDrift=error instanceof Error?error.message:String(error);drift.push(activeDirectoryDrift);}
  const receiptFile=path.join(home,'install-manifest.json');
  if(existsSync(receiptFile))try{
    const receipt=readJson<InstallReceipt>(receiptFile);
    if(matchesManagedMarker(receipt.owner,home))for(const root of receipt.roots){

      const claudeCache=cacheBelongsTo(root.directory,'claude',home);
      const actual=existsSync(root.directory)?claudeCache?pluginFileHashes(root.directory,'claude'):fileHashes(root.directory):{};
      for(const file of new Set([...Object.keys(root.files),...Object.keys(actual)])){
        if(claudeCache&&file==='.orphaned_at')continue;
        if(actual[file]!==root.files[file]){
          const fullPath=path.join(root.directory,file);
          drift.push(fullPath);
          if(actual[file]===undefined&&root.files[file]!==undefined)missingCacheFiles.push(fullPath);
        }
      }
    }
  }catch(error){drift.push(String(error));}
  return{independent:true,buildId:pointer.buildId,entry:pointer.entry,source:pointer.source,previous:pointer.previous??null,drift,
    ...(activeDirectoryDrift?{activeDirectoryDrift}:{}),missingCacheFiles,
    liveLoading:'磁盘上的文件和正在运行的 broker 分别核对版本；已打开的 MCP 连接和 Codex 会话是否已加载新版，需要各自确认。'};
}
