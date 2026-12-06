import {embeddedSource} from "../../shared/embedded-source.js";
import {randomUUID} from 'node:crypto';
import {closeSync,existsSync,fstatSync,lstatSync,openSync,readFileSync,readdirSync,renameSync,unlinkSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import type {DatabaseSync} from 'node:sqlite';
import {isDeepStrictEqual} from 'node:util';
import {parse} from 'smol-toml';
import {cacheBelongsTo,installedCacheDirectories,matchesManagedMarker} from '../../install/installation.js';
import {normalizedHome} from '../../integration/hooks/session-bindings.js';
import {currentLinuxBootId,predatesLinuxBoot} from '../../process/owned-processes.js';
import {codexAppServerArguments,codexArguments,matchesProcess,probeProcesses,processAncestors} from '../../process/process.js';
import {processStartWallClock} from '../../process/process-wall-time.js';
import {describeError} from '../../shared/errors.js';
import {readJson} from '../../shared/files.js';
import {statement} from '../../storage/sql-statements.js';
import {StorageBusyError,storageError} from '../../storage/storage-errors.js';
import type {Endpoint,Peer,SessionBinding} from '../../types.js';
import type {HookTrust} from './codex-hook-trust.js';
import {codexUserWindow} from './codex-lineage.js';

export interface CodexUserHookCandidate {
  peerId:string;
  name:string;
  sessionId:string;
  cwd:string;
  configHome:string;
  mode:'embedded'|'daemon'|'app-server';
  pid:number;
  procStart:string;
}

export interface CodexUserHookWindow extends CodexUserHookCandidate {
  cause:'content_change'|'trust_change'|'legacy';
  recovery:'resume_window'|'unload_then_resume'|'reload_backend_then_resume';
}

type LegacyProvenance={contentAt:number;configWriteAt?:number};
type ApprovalEntries=Record<string,string>;
type ApprovalProvenance={at:number;entries:ApprovalEntries};
type ApprovalCache=Map<string,{stamp:string;value?:ApprovalProvenance}>;
type KnownGeneration={window:CodexUserHookCandidate;bootId?:string};
type TrustProvenance={required:boolean;requiredAt?:number;trustedAt?:number;pending?:Record<string,KnownGeneration>};
type Mark=KnownGeneration&{at:number;cause:CodexUserHookWindow['cause'];backendReload:boolean};
type ConfigProvenance={
  version:1;
  legacy?:LegacyProvenance|null;
  contentAt?:number;
  declarationsAt?:number;
  approvals?:ApprovalEntries;
  approvalSnapshotAt?:number;
  approvalAt?:number;
  trust:Record<string,TrustProvenance>;
  marks:Record<string,Mark>;
};

export interface CodexUserHookContentChange {
  configHome:string;
  at:number;
  declarationsChanged:boolean;
  legacy:LegacyProvenance|null;
  approvals?:ApprovalEntries;
  windows:CodexUserHookCandidate[];
  bootId?:string;
}

const generation=(window:Pick<CodexUserHookCandidate,'pid'|'procStart'>)=>JSON.stringify([window.pid,window.procStart]);
const nativeKey=(window:Pick<CodexUserHookCandidate,'configHome'|'pid'|'procStart'>)=>JSON.stringify([window.configHome,window.pid,window.procStart]);
const windowKey=(window:CodexUserHookCandidate)=>JSON.stringify([window.configHome,window.sessionId,window.pid,window.procStart]);
const projectKey=(cwd:string)=>process.platform==='win32'?path.resolve(cwd).toLowerCase():path.resolve(cwd);
const validPid=(pid:number|null|undefined):pid is number=>typeof pid==='number'&&Number.isSafeInteger(pid)&&pid>0;
const emptyState=():ConfigProvenance=>({version:1,trust:{},marks:{}});
const isRecord=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const modeRank={embedded:0,'app-server':1,daemon:2};
const validTime=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>0;
const optionalTime=(value:unknown)=>value===undefined||validTime(value);
const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const provenanceFile=(home:string)=>path.join(home,'codex-user-hook-generations.db');
const eventId='[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const eventFile=new RegExp(`^codex-user-hook-(deferred|quarantine)-(${eventId})\\.json$`,'i');
const userHookEventPath=(home:string,kind:'deferred'|'quarantine',id:string)=>path.join(home,`codex-user-hook-${kind}-${id}.json`);

export function deferredCodexUserHookJournal(home:string,id:string):string{
  if(!new RegExp(`^${eventId}$`,'i').test(id))throw Error('Codex 用户 hooks 待提交记录身份无效。');
  return userHookEventPath(home,'deferred',id);
}

export function isCodexUserHookStorageBusy(error:unknown):boolean{
  return storageError(error,'codex_user_hook_generations') instanceof StorageBusyError;
}


export function codexUserHookCandidates(peers:readonly Peer[],endpoints:readonly Endpoint[],bindings:readonly SessionBinding[]=[]):CodexUserHookCandidate[]{
  const known=new Map(peers.filter(peer=>codexUserWindow(peer)&&peer.sessionId).map(peer=>[peer.id,peer]));
  const windows=new Map<string,CodexUserHookCandidate>();
  const boundSessions=new Map<string,SessionBinding[]>();
  const put=(peer:Peer,window:Omit<CodexUserHookCandidate,'peerId'|'name'|'cwd'>)=>{
    const candidate={...window,peerId:peer.id,name:peer.name,cwd:peer.cwd};
    const key=windowKey(candidate);
    const previous=windows.get(key);
    if(previous&&modeRank[previous.mode]>modeRank[candidate.mode])return;
    windows.set(key,candidate);
  };
  for(const binding of bindings){
    const peer=known.get(binding.peerId);
    if(!peer||binding.host!=='codex'||!binding.configHome||!validPid(binding.pid)||!binding.procStart||!binding.sessionId)continue;
    const configHome=normalizedHome(binding.configHome),native={configHome,pid:binding.pid,procStart:binding.procStart},key=JSON.stringify([peer.id,nativeKey(native)]);
    const matches=boundSessions.get(key)??[];
    matches.push(binding);boundSessions.set(key,matches);
    put(peer,{...native,sessionId:binding.sessionId,mode:binding.threadId?'daemon':'embedded'});
  }
  for(const endpoint of endpoints){
    const peer=known.get(endpoint.peerId),identity=endpoint.daemon?endpoint:endpoint.native??endpoint;
    if(!peer?.sessionId||endpoint.mode==='claude-inbox'||!endpoint.configHome||!validPid(identity.pid)||!identity.procStart)continue;
    const configHome=normalizedHome(endpoint.configHome),native={configHome,pid:identity.pid,procStart:identity.procStart};
    const matchingBindings=boundSessions.get(JSON.stringify([peer.id,nativeKey(native)]))??[];
    const sessions=matchingBindings.length?matchingBindings.map(binding=>binding.sessionId):[peer.sessionId];
    for(const sessionId of sessions)put(peer,{...native,sessionId,mode:endpoint.daemon?'daemon':endpoint.mode==='app-server'||endpoint.processKind==='app-server'?'app-server':'embedded'});
  }
  return [...windows.values()];
}

function registeredCandidates(home:string):CodexUserHookCandidate[]{
  const file=path.join(home,'nxbridge.db');
  if(!existsSync(file))return [];
  const db=new Database(file,{readOnly:true,timeout:1500});
  const rows=<T>(sql:string)=>db.prepare(sql).all().flatMap(row=>{
    try{return [JSON.parse(String(row.data)) as T];}catch{return [];}
  });
  try{
    db.exec('BEGIN');
    return codexUserHookCandidates(
      rows<Peer>(                          embeddedSource("sql", `SELECT data FROM peers WHERE host='codex'`)),
      rows<Endpoint>(                          embeddedSource("sql", `SELECT e.data FROM endpoints e JOIN peers p ON p.id=e.peer_id WHERE p.host='codex'`)),
      db.prepare(                          embeddedSource("sql", `SELECT 1 FROM sqlite_schema WHERE name='window_bindings'`)).get()?
        rows<SessionBinding>(                          embeddedSource("sql", `SELECT w.data FROM window_bindings w JOIN peers p ON p.id=w.peer_id WHERE p.host='codex'`)):[],
    );
  }finally{db.close();}
}

const ownedCaches=(home:string,configHome:string)=>installedCacheDirectories(configHome,'codex').filter(directory=>cacheBelongsTo(directory,'codex',home));

function regularFileMtime(file:string):number|undefined{
  const stat=lstatSync(file,{throwIfNoEntry:false});
  return stat?.isFile()&&stat.mtimeMs>0?stat.mtimeMs:undefined;
}


function approvalProvenance(configHome:string,now:number,cache?:ApprovalCache):ApprovalProvenance|undefined{
  const file=path.join(configHome,'config.toml');
  for(let attempt=0;attempt<2;attempt++){
    let handle:number|undefined;
    let stamp:string|undefined;
    try{
      const entry=lstatSync(file,{throwIfNoEntry:false});
      if(!entry?.isFile()||entry.mtimeMs<=0||entry.mtimeMs>now){cache?.delete(configHome);return;}
      const identity=(stat:typeof entry)=>`${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      stamp=identity(entry);
      const previous=cache?.get(configHome);
      if(previous?.stamp===stamp)return previous.value;
      handle=openSync(file,'r');
      if(identity(fstatSync(handle))!==stamp){cache?.delete(configHome);continue;}
      const text=readFileSync(handle,'utf8');

      if(identity(fstatSync(handle))!==stamp||identity(lstatSync(file))!==stamp){cache?.delete(configHome);continue;}
      const config=parse(text) as {hooks?:{state?:Record<string,{trusted_hash?:string;trusted_content_hash?:string}>}};
      const entries:ApprovalEntries={};
      for(const [key,state] of Object.entries(config.hooks?.state??{})){
        if(!key.startsWith('nxbridge@nxbridge-local:')||typeof state?.trusted_hash!=='string'||!state.trusted_hash)continue;
        const hash=state.trusted_hash.includes('/')||typeof state.trusted_content_hash!=='string'?
          state.trusted_hash:state.trusted_hash+'/'+state.trusted_content_hash;
        entries[key]=hash;
      }
      const value={at:entry.mtimeMs,entries};
      cache?.set(configHome,{stamp,value});
      return value;
    }catch(error){
      if(attempt===0&&stamp&&error instanceof Error&&(!(error as NodeJS.ErrnoException).code||(error as NodeJS.ErrnoException).code==='ENOENT')){cache?.delete(configHome);continue;}

      if(stamp&&error instanceof Error&&!(error as NodeJS.ErrnoException).code)cache?.set(configHome,{stamp});
      return;
    }
    finally{if(handle!==undefined)closeSync(handle);}
  }
}

function legacyProvenance(caches:readonly string[],now:number,approval?:ApprovalProvenance):LegacyProvenance|null{
  let contentAt=0;
  for(const cache of caches){
    let cacheAt=0,valid=true;
    for(const entry of readdirSync(cache,{recursive:true,withFileTypes:true})){
      if(!entry.isFile()&&!entry.isDirectory()){valid=false;break;}
      if(entry.isFile()){
        const at=regularFileMtime(path.join(entry.parentPath,entry.name));
        if(at&&at<=now)cacheAt=Math.max(cacheAt,at);
      }
    }
    if(valid)contentAt=Math.max(contentAt,cacheAt);
  }
  if(!contentAt)return null;

  if(approval&&approval.at>=contentAt&&Object.keys(approval.entries).length)return {contentAt,configWriteAt:approval.at};
  return {contentAt};
}

export function planCodexUserHookContentChange(home:string,configHome:string,before:Record<string,string>,after:Record<string,string>):CodexUserHookContentChange{
  const scope=normalizedHome(configHome),at=Date.now();
  const declarationsChanged=[...new Set([...Object.keys(before),...Object.keys(after)])].some(file=>
    (file==='.codex-plugin/plugin.json'||file.startsWith('hooks/'))&&before[file]!==after[file]);
  let state:ConfigProvenance|undefined;

  try{state=readTarget(home,scope);}catch{}
  let approval:ApprovalProvenance|undefined;
  let legacy=state?.legacy??null,windows:CodexUserHookCandidate[]=[];
  try{
    if(state?.legacy===undefined||state.approvals===undefined)approval=approvalProvenance(scope,at);
    if(state?.legacy===undefined)legacy=legacyProvenance(ownedCaches(home,scope),at,approval);
  }catch(error){process.stderr.write(`nxbridge：未能核对 ${scope} 的历史钩子缓存（${describeError(error)}）。安装将继续记录本次插件变化。\n`);}
  try{windows=registeredCandidates(home).filter(window=>window.configHome===scope);}
  catch(error){process.stderr.write(`nxbridge：未能读取 ${home} 里的窗口登记（${describeError(error)}）。协调器可按插件写入时间补录旧窗口。\n`);}
  return {configHome:scope,at,declarationsChanged,legacy,approvals:approval?.entries,windows,bootId:currentLinuxBootId()};
}

function provenance<T>(home:string,write:boolean,read:(db:DatabaseSync)=>T):T{

  const db=new Database(provenanceFile(home),{readOnly:!write,timeout:0});
  try{
    if(write){

      db.exec(                          embeddedSource("sql", `CREATE TABLE IF NOT EXISTS config_provenance (config_home TEXT PRIMARY KEY, data TEXT NOT NULL)`));
      db.exec('BEGIN IMMEDIATE');
    }else db.exec('BEGIN');
    const result=read(db);
    if(write)db.exec('COMMIT');
    return result;
  }finally{db.close();}
}

function readProvenance<T>(home:string,empty:()=>T,read:(db:DatabaseSync)=>T):T{
  if(!existsSync(provenanceFile(home)))return empty();

  return provenance(home,false,db=>statement(db,                          embeddedSource("sql", `SELECT 1 FROM sqlite_schema WHERE type='table' AND name='config_provenance'`)).get()?read(db):empty());
}

function validWindow(window:unknown):window is CodexUserHookCandidate{
  return isRecord(window)&&typeof window.pid==='number'&&validPid(window.pid)&&typeof window.name==='string'&&
    typeof window.mode==='string'&&Object.hasOwn(modeRank,window.mode)&&
    [window.procStart,window.configHome,window.sessionId,window.peerId,window.cwd].every(field=>typeof field==='string'&&field.length>0);
}

function validKnown(entry:unknown):entry is KnownGeneration{
  return isRecord(entry)&&validWindow(entry.window)&&(entry.bootId===undefined||typeof entry.bootId==='string');
}

function validLegacy(value:unknown):value is LegacyProvenance|null{
  return value===null||isRecord(value)&&validTime(value.contentAt)&&
    (value.configWriteAt===undefined||validTime(value.configWriteAt)&&value.configWriteAt>=value.contentAt);
}

function validApprovals(value:unknown):value is ApprovalEntries|undefined{
  return value===undefined||isRecord(value)&&Object.values(value).every(hash=>typeof hash==='string');
}

function decode(data:unknown):ConfigProvenance{
  if(data===undefined)return emptyState();
  const value=JSON.parse(String(data)) as ConfigProvenance;
  if(value?.version!==1||!isRecord(value.trust)||!isRecord(value.marks)||
    ![value.contentAt,value.declarationsAt,value.approvalAt,value.approvalSnapshotAt].every(optionalTime)||
    (value.legacy!==undefined&&!validLegacy(value.legacy))||
    Object.values(value.trust).some(entry=>!entry||typeof entry.required!=='boolean'||![entry.requiredAt,entry.trustedAt].every(optionalTime)||
      (entry.pending!==undefined&&(!isRecord(entry.pending)||!Object.values(entry.pending).every(validKnown))))||
    Object.values(value.marks).some(mark=>!validKnown(mark)||!validTime(mark.at)||typeof mark.backendReload!=='boolean'||
      !['content_change','trust_change','legacy'].includes(mark.cause))||
    !validApprovals(value.approvals))
    throw Error('Codex 用户 hooks 代次记录无法读取，已保留原始证据。');
  return value;
}

function get(db:DatabaseSync,configHome:string):ConfigProvenance{
  return decode(statement(db,                          embeddedSource("sql", `SELECT data FROM config_provenance WHERE config_home=?`)).get(configHome)?.data);
}

function readTarget(home:string,configHome:string):ConfigProvenance{
  return readProvenance(home,emptyState,db=>get(db,configHome));
}

function set(db:DatabaseSync,configHome:string,state:ConfigProvenance):void{
  statement(db,                          embeddedSource("sql", `INSERT INTO config_provenance(config_home,data) VALUES (?,?) ON CONFLICT(config_home) DO UPDATE SET data=excluded.data WHERE config_provenance.data<>excluded.data`)).run(configHome,JSON.stringify(state));
}

type ReadStates={states:Map<string,ConfigProvenance>;invalid:Map<string,Error>};
const emptyRead=():ReadStates=>({states:new Map(),invalid:new Map()});

function readStates(db:DatabaseSync):ReadStates{
  const result=emptyRead();
  for(const row of statement(db,                          embeddedSource("sql", `SELECT config_home,data FROM config_provenance`)).all()){
    const configHome=String(row.config_home);
    try{result.states.set(configHome,decode(row.data));}
    catch(error){result.invalid.set(configHome,new Error(`无法读取 ${configHome} 的 Codex 用户 hooks 通知记录。`,{cause:error}));}
  }
  return result;
}

function readAll(home:string):ReadStates{
  return readProvenance(home,emptyRead,readStates);
}

function mark(state:ConfigProvenance,window:CodexUserHookCandidate,at:number,cause:Mark['cause'],backendReload:boolean):void{
  const key=windowKey(window),previous=state.marks[key],bootId=currentLinuxBootId();
  if(previous&&at<previous.at){
    if(backendReload)previous.backendReload=true;
    return;
  }
  const strongest=previous&&modeRank[previous.window.mode]>modeRank[window.mode]?{...window,mode:previous.window.mode}:window;
  state.marks[key]={window:strongest,at,cause,backendReload:!!(backendReload||previous?.backendReload),bootId:previous?.bootId??bootId};
}

export function publishCodexUserHookContentChange(home:string,change:CodexUserHookContentChange):void{
  provenance(home,true,db=>{
    const state=get(db,change.configHome);
    if(state.legacy===undefined)state.legacy=change.legacy;
    if(state.approvals===undefined)state.approvals=change.approvals;
    state.contentAt=Math.max(state.contentAt??0,change.at);
    if(change.declarationsChanged)state.declarationsAt=Math.max(state.declarationsAt??0,change.at);
    if(!predatesLinuxBoot(change.bootId))for(const window of change.windows)mark(state,window,change.at,'content_change',change.declarationsChanged);
    set(db,change.configHome,state);
  });
}

class InvalidDeferredJournal extends Error{
  constructor(file:string,cause?:unknown){super(`Codex 用户 hooks 待提交安装日志无效（${file}）。`,{cause});}
}

function readDeferred(home:string,file:string,id:string):CodexUserHookContentChange{
  if(!lstatSync(file).isFile())throw new InvalidDeferredJournal(file);
  let intent:{version?:number;kind?:string;host?:string;owner?:string;temporaryToken?:string;hookRefresh?:unknown[];userHookContent?:CodexUserHookContentChange};
  try{intent=readJson(file);}
  catch(error){if(error instanceof SyntaxError)throw new InvalidDeferredJournal(file,error);throw error;}
  const change=intent?.userHookContent;
  if(intent?.version!==2||intent.kind!=='cache'||intent.host!=='codex'||!matchesManagedMarker(intent.owner,home)||
    intent.temporaryToken!==id||!Array.isArray(intent.hookRefresh)||typeof change?.configHome!=='string'||!path.isAbsolute(change.configHome)||
    !validTime(change.at)||typeof change.declarationsChanged!=='boolean'||!Array.isArray(change.windows)||
    !validLegacy(change.legacy)||!validApprovals(change.approvals)||(change.bootId!==undefined&&typeof change.bootId!=='string')||
    change.windows.some(window=>!validWindow(window)||window.configHome!==change.configHome))
    throw new InvalidDeferredJournal(file);
  return change;
}

function replayDeferred(home:string):{errors:unknown[];quarantined?:string[]}{
  const records:{file:string;change:CodexUserHookContentChange}[]=[],errors:unknown[]=[],quarantined:string[]=[];
  let names:string[];
  try{names=readdirSync(home);}
  catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT'?{errors,quarantined}:{errors:[error]};}
  for(const name of names){
    const match=eventFile.exec(name);
    if(!match)continue;
    const file=path.join(home,name);
    if(match[1]?.toLowerCase()==='quarantine'){
      quarantined.push(file);
      continue;
    }
    try{records.push({file,change:readDeferred(home,file,match[2]!)});}
    catch(error){
      if(!(error instanceof InvalidDeferredJournal)){
        if((error as NodeJS.ErrnoException).code!=='ENOENT')errors.push(error);
        continue;
      }
      const quarantine=userHookEventPath(home,'quarantine',randomUUID());
      try{
        renameSync(file,quarantine);
        quarantined.push(quarantine);
      }catch(renameError){if((renameError as NodeJS.ErrnoException).code!=='ENOENT')errors.push(renameError);}
    }
  }
  for(const {file,change} of records.sort((a,b)=>a.change.at-b.change.at)){
    try{publishCodexUserHookContentChange(home,change);}
    catch(error){
      errors.push(isCodexUserHookStorageBusy(error)?error:new Error(`暂无法补录 Codex 用户 hooks 待提交安装日志（${file}），已保留记录。`,{cause:error}));
      continue;
    }
    try{unlinkSync(file);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')errors.push(error);}
  }
  return {errors,quarantined:quarantined.sort()};
}

function reportUserRecordErrors(errors:readonly unknown[]):void{
  const hard=errors.filter(error=>!isCodexUserHookStorageBusy(error));
  if(hard.length)throw new AggregateError(hard,hard.map(describeError).join('\n'));
  if(errors.length)throw errors[0];
}

const defaultIo={
  now:Date.now,
  probes:probeProcesses,
  wallClock:processStartWallClock,
  serverMode:async (window:CodexUserHookCandidate):Promise<'app-server'|'embedded'|undefined>=>{
    try{
      const [native]=await processAncestors(window.pid,1,1500);
      if(!native||!matchesProcess({procStart:window.procStart},native))return;
      return codexAppServerArguments(await codexArguments(native,1500))?'app-server':'embedded';
    }catch{return undefined;}
  },
};

export class CodexUserHookGenerations {
  private current:CodexUserHookWindow[]=[];
  private living:CodexUserHookCandidate[]=[];
  private quarantined:readonly string[]=[];
  private work?:Promise<void>;
  private modes=new Map<string,'app-server'|'embedded'>();
  private approvalCache:ApprovalCache=new Map();

  constructor(private home:string,private io=defaultIo){

    try{this.updateView(readAll(home).states);}catch{}
  }

  windows():readonly CodexUserHookWindow[]{return this.current;}
  liveWindows():readonly CodexUserHookCandidate[]{return this.living;}
  quarantinedFiles():readonly string[]{return this.quarantined;}
  get ledgerPath():string{return provenanceFile(this.home);}

  observeTrust(configHome:string,cwd:string,trust:HookTrust,candidates:readonly CodexUserHookCandidate[]):void{
    if(trust==='unknown')return;
    const scope=normalizedHome(configHome);
    if(!ownedCaches(this.home,scope).length)return;
    const key=projectKey(cwd),now=this.io.now();
    const scoped=candidates.filter(window=>window.configHome===scope&&projectKey(window.cwd)===key);
    const approval=trust==='trusted'?approvalProvenance(scope,now,this.approvalCache):undefined;
    const update=(state:ConfigProvenance):boolean=>{
      const before=JSON.stringify(state),previous=state.trust[key];
      if(trust==='required'){
        const pending=previous?.pending??{};
        for(const window of scoped)pending[windowKey(window)]={window,bootId:currentLinuxBootId()};
        state.trust[key]={...previous,required:true,requiredAt:previous?.requiredAt??now,pending};
      }else{
        let provenAt:number|undefined;
        if(approval&&approval.at>=(state.approvalSnapshotAt??0)&&!isDeepStrictEqual(state.approvals,approval.entries)){
          const previousApprovals=state.approvals;
          if(previousApprovals&&Object.entries(approval.entries).some(([hook,hash])=>previousApprovals[hook]!==hash)){

            state.approvalAt=Math.max(state.approvalAt??0,approval.at);
            provenAt=approval.at;
          }
          state.approvals=approval.entries;
          state.approvalSnapshotAt=approval.at;
        }
        if(previous?.required){

          if(!provenAt&&previous.requiredAt!==undefined&&state.approvalAt&&state.approvalAt>=previous.requiredAt)provenAt=state.approvalAt;
          const at=provenAt??now;
          state.trust[key]={required:false,trustedAt:at};
          for(const {window,bootId} of Object.values(previous.pending??{}))if(!predatesLinuxBoot(bootId))mark(state,window,at,'trust_change',false);

          if(!provenAt)for(const window of scoped)mark(state,window,at,'trust_change',false);
        }
      }
      return before!==JSON.stringify(state);
    };
    if(!update(readTarget(this.home,scope)))return;
    provenance(this.home,true,db=>{
      const state=get(db,scope);
      if(update(state))set(db,scope,state);
    });
    const result=readAll(this.home);
    this.updateView(result.states);
    reportUserRecordErrors([...result.invalid.values()]);
  }

  refresh(candidates:readonly CodexUserHookCandidate[]):Promise<void>{
    if(this.work)return this.work;
    const work=this.reconcile(candidates).finally(()=>{if(this.work===work)this.work=undefined;});
    return this.work=work;
  }

  private async reconcile(candidates:readonly CodexUserHookCandidate[]):Promise<void>{
    const {errors,quarantined}=replayDeferred(this.home);
    if(quarantined)this.quarantined=quarantined;
    try{await this.reconcileHealthy(candidates,errors);}
    catch(error){errors.push(error);}
    reportUserRecordErrors(errors);
  }

  private async reconcileHealthy(candidates:readonly CodexUserHookCandidate[],errors:unknown[]):Promise<void>{
    const initial=readAll(this.home),{states}=initial,byHome=new Map<string,CodexUserHookCandidate[]>();
    const eligible=new Map(candidates.map(window=>[windowKey(window),window]));
    for(const state of states.values())for(const trust of Object.values(state.trust))for(const {window,bootId} of Object.values(trust.pending??{})){
      const key=windowKey(window);
      if(!eligible.has(key)&&!predatesLinuxBoot(bootId))eligible.set(key,window);
    }
    for(const window of eligible.values()){
      const group=byHome.get(window.configHome)??[];
      group.push(window);byHome.set(window.configHome,group);
    }
    if(!states.size&&!byHome.size){this.living=[];this.modes.clear();this.updateView(states);errors.push(...initial.invalid.values());return;}
    const targets=new Map<string,CodexUserHookCandidate>();
    for(const state of states.values())for(const {window,bootId} of Object.values(state.marks))if(!predatesLinuxBoot(bootId))targets.set(generation(window),window);
    for(const window of eligible.values())targets.set(generation(window),window);
    const identities=[...targets.values()],check=identities.length?this.io.probes(identities):Promise.resolve([]);
    const [probes,startedAt]=await Promise.all([check,this.io.wallClock()]);
    const live=new Map(identities.map((window,index)=>[generation(window),probes[index]]));
    const work=new Map<string,readonly string[]>();
    for(const configHome of byHome.keys()){
      const caches=ownedCaches(this.home,configHome);
      if(caches.length)work.set(configHome,caches);
    }
    const living=[...eligible.values()].filter(window=>work.has(window.configHome)&&live.get(generation(window))==='alive');
    const preview=readAll(this.home);
    const seeds=new Map<string,{legacy?:LegacyProvenance|null;approval?:ApprovalProvenance}>();
    if(!existsSync(path.join(this.home,'setup-pending.json'))){
      for(const [configHome,caches] of work){
        if(preview.invalid.has(configHome))continue;
        const state=preview.states.get(configHome);
        if(state?.legacy!==undefined&&state.approvals!==undefined)continue;
        const now=this.io.now(),approval=approvalProvenance(configHome,now,this.approvalCache);
        seeds.set(configHome,{legacy:state?.legacy===undefined?legacyProvenance(caches,now,approval):undefined,approval});
      }
    }
    const removeDead=(generations:Record<string,KnownGeneration>)=>{
      for(const [key,{window,bootId}] of Object.entries(generations))if(predatesLinuxBoot(bootId)||live.get(generation(window))==='dead')delete generations[key];
    };
    const merge=({states:latest,invalid}:ReadStates):Map<string,ConfigProvenance>=>{
      const changed=new Map<string,ConfigProvenance>();
      for(const configHome of new Set([...latest.keys(),...work.keys()])){
        if(invalid.has(configHome))continue;
        const current=latest.get(configHome),state=current??emptyState(),before=JSON.stringify(state),seed=seeds.get(configHome);
        if(state.legacy===undefined&&seed?.legacy!==undefined)state.legacy=seed.legacy;
        if(state.approvals===undefined&&seed?.approval){
          state.approvals=seed.approval.entries;
          state.approvalSnapshotAt=seed.approval.at;
        }
        for(const window of (work.has(configHome)?byHome.get(configHome):undefined)??[]){
          if(live.get(generation(window))==='dead')continue;
          const started=startedAt(window.procStart);
          if(started===undefined)continue;
          const legacyAt=state.legacy&&(state.legacy.configWriteAt??state.legacy.contentAt);
          if(legacyAt&&started<legacyAt)mark(state,window,legacyAt,'legacy',true);
          if(state.contentAt&&started<state.contentAt)mark(state,window,state.contentAt,'content_change',!!state.declarationsAt&&started<state.declarationsAt);
          const trustAt=Math.max(state.approvalAt??0,state.trust[projectKey(window.cwd)]?.trustedAt??0);
          if(trustAt&&started<trustAt)mark(state,window,trustAt,'trust_change',false);
        }
        removeDead(state.marks);
        for(const trust of Object.values(state.trust))if(trust.pending)removeDead(trust.pending);
        if(before!==JSON.stringify(state))changed.set(configHome,state);
      }
      return changed;
    };
    if(merge(preview).size)provenance(this.home,true,db=>{

      for(const [configHome,state] of merge(readStates(db)))set(db,configHome,state);
    });
    const modes=new Map<string,'app-server'|'embedded'>(),toProbe=new Map<string,CodexUserHookCandidate>();
    const collectMode=(window:CodexUserHookCandidate)=>{
      if(window.mode==='daemon')return;
      const key=generation(window),known=modes.get(key)??this.modes.get(key);
      if(window.mode==='app-server')modes.set(key,'app-server');
      else if(known)modes.set(key,known);
      else if(live.get(key)==='alive')toProbe.set(key,window);
    };
    const collectPersisted=(states:ReadStates['states'])=>{
      for(const state of states.values())for(const {window,bootId} of Object.values(state.marks))
        if(!predatesLinuxBoot(bootId))collectMode(window);
    };
    for(const window of eligible.values())if(live.get(generation(window))!=='dead')collectMode(window);
    collectPersisted(readAll(this.home).states);
    await Promise.all([...toProbe].map(async ([key,window])=>{
      if(modes.has(key))return;
      const mode=await this.io.serverMode(window);
      if(mode)modes.set(key,mode);
    }));

    let result=readAll(this.home);
    collectPersisted(result.states);
    const refinements=(states:ReadStates['states'])=>{
      return [...states].flatMap(([configHome,state])=>{
        const marks=Object.values(state.marks).filter(({window,bootId})=>window.mode==='embedded'&&!predatesLinuxBoot(bootId)&&modes.get(generation(window))==='app-server');
        return marks.length?[{configHome,state,marks}]:[];
      });
    };
    if(refinements(result.states).length)result=provenance(this.home,true,db=>{
      const latest=readStates(db);
      collectPersisted(latest.states);
      for(const {configHome,state,marks} of refinements(latest.states)){
        for(const {window} of marks)window.mode='app-server';
        set(db,configHome,state);
      }
      return latest;
    });
    this.modes=modes;
    this.living=living.map(window=>window.mode==='embedded'&&modes.get(generation(window))==='app-server'?{...window,mode:'app-server'}:window);
    this.updateView(result.states);
    errors.push(...result.invalid.values());
  }

  private updateView(states:Map<string,ConfigProvenance>):void{
    this.current=[...states.values()].flatMap(state=>Object.values(state.marks).map(({window,cause,backendReload})=>{
      const mode=window.mode==='embedded'?(this.modes.get(generation(window))??window.mode):window.mode;
      return {...window,mode,cause,recovery:mode==='embedded'?'resume_window':backendReload?'reload_backend_then_resume':'unload_then_resume'};
    }));
  }
}
