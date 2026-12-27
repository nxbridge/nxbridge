import {fileWork,readBytesByFamily} from '../../shared/workload.js';
import fs from 'node:fs';
import path from 'node:path';
import type { Store } from '../../storage/store.js';
import type { Endpoint, Host, Peer } from '../../types.js';
import { historyStores, matchesCodexRollout, zstdRolloutPath } from '../../hosts/history-layout.js';
import { borrowHookFile, observeRolloutHeaderSync, PatrolZstdHeader, readRolloutBytesSync, ROLLOUT_HEADER_BYTES, ROLLOUT_HEADER_PROBE, RolloutFrames } from '../../hosts/codex/codex-rollout.js';
import type { PatrolReads } from '../../hosts/codex/codex-patrol-reads.js';
import {JsonObjectProjection,decodeJsonText,type JsonProjection} from '../../shared/json-object-projection.js';
import {ProjectedJsonLines,type ProjectedJsonLine} from '../../shared/projected-json-lines.js';
import {deletionBoundary,deletionRoute,matchesDeletionRoute} from '../rooms/deleted-session-state.js';

export type SessionHistoryState='present'|'missing'|'unknown';
export interface SessionHistoryOptions {fresh?:boolean;patrol?:SessionHistoryPatrol}
interface HistoryCursor {scope:string;scan:ReturnType<typeof scanHistory>}
export interface SessionHistoryPatrol {
  reads:Pick<PatrolReads,'claim'>;
  resume?:HistoryCursor;
  paused?:HistoryCursor;
}
interface ReadPatrol {claim:(bytes:number)=>void;frames?:RolloutFrames}
const deferred=Symbol('历史读取额度不足');
export const sessionHistoryKey=(peerId:string):string=>'sessionHistory:'+peerId;

interface FilesystemIdentity {dev:string;ino:string;birthtime:string}
interface ClaudeIdentityTarget {sessionId:string;file:string;fileIdentity?:FilesystemIdentity}
export interface HistoryProof extends ClaudeIdentityTarget {host:Host;configHome:string;realHome:string;observedFile?:string;compressedFile?:string;stores:string[];storePaths?:Record<string,string>;storeIdentities?:Record<string,FilesystemIdentity>;
  room?:{id:string;membership:string;route:string;boundary?:string}}
interface AccessibleStores {names:string[];paths:Record<string,string>;identities:Record<string,FilesystemIdentity>}
interface NativeIdentity {ids:string[];unknown:boolean}
interface HistorySnapshot {
  sessions:Map<string,Set<string>>;compressed:Set<string>;unknown:boolean;at:number;
  versions?:{directories:Map<string,string>;files:Map<string,string>};
}
interface HistoryCache {snapshot?:HistorySnapshot;failures:number;retryAt:number}
interface HistoryResult {state:SessionHistoryState;file?:string;compressedFile?:string}
type NativeEndpoint=Endpoint&{nativeSession?:{transcriptPath?:string}};
type Identity='match'|'other'|'unknown';
const HEAD_BYTES=64*1024,SEARCH_ENTRIES=1024,SEARCH_BYTES=8*1024*1024,CACHE_HOMES=16,MISSING_TTL=30000;
const PATROL_BYTES=2*1024*1024;
const scans=new WeakMap<Store,Map<string,HistoryCache>>();
const verifications=new WeakMap<Store,Map<string,Promise<SessionHistoryState>>>();
const registrations=new WeakMap<Store,Map<string,Promise<void>>>();
const pathKey=(value:string)=>process.platform==='win32'?path.resolve(value).toLowerCase():path.resolve(value);
const claudeSid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const missing=(error:unknown)=>(error as NodeJS.ErrnoException)?.code==='ENOENT';
const nativeFile=(endpoint:Endpoint)=>(endpoint as NativeEndpoint).nativeSession?.transcriptPath;
const within=(root:string,file:string)=>{const relative=path.relative(root,file);return !!relative&&!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep);};

function context(peer:Peer,endpoint:Endpoint):{configHome:string;realHome:string}|undefined{
  if(!peer.sessionId||!['root','fork'].includes(peer.kind)||endpoint.peerId!==peer.id||!endpoint.configHome||!path.isAbsolute(endpoint.configHome))return;
  const configHome=pathKey(endpoint.configHome),realHome=pathKey(fs.realpathSync.native(configHome));
  if(!fs.statSync(realHome).isDirectory())return;
  return{configHome,realHome};
}


function readCodexIdentity(file:string,budget?:{bytes:number},patrol?:ReadPatrol,expectedStamp?:string):NativeIdentity{
  const borrowed=expectedStamp?undefined:borrowHookFile(file);
  const fd=borrowed?.handle.fd??fs.openSync(file,expectedStamp?fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK:'r');
  try{
    const stat=borrowed?.stat??fs.fstatSync(fd,{bigint:true}),size=Number(stat.size);
    if(!stat.isFile()||!Number.isSafeInteger(size)||expectedStamp&&fileStamp(stat)!==expectedStamp)return{ids:[],unknown:true};
    const {header}=observeRolloutHeaderSync((start,length)=>{
      patrol?.claim(length);
      const bytes=readRolloutBytesSync(fd,start,length,'sessionHistory');
      if(budget)budget.bytes-=bytes.length;
      return bytes;
    },size,undefined,patrol&&(patrol.frames??=new RolloutFrames(0,ROLLOUT_HEADER_BYTES)),borrowed?.headerEnd??(budget||patrol?undefined:ROLLOUT_HEADER_PROBE));
    if(patrol)patrol.frames=undefined;
    return header?{ids:[header.meta.id],unknown:false}:{ids:[],unknown:true};
  }finally{if(borrowed)borrowed.release();else fs.closeSync(fd);}
}

function matchedIdentity(identity:NativeIdentity,sessionId:string):Identity{
  return identity.ids.includes(sessionId)?'match':identity.unknown?'unknown':'other';
}


function accessibleStores(home:string,host:Host,previous:string[]=[]):AccessibleStores|undefined{
  const names:string[]=[],paths:Record<string,string>={},identities:Record<string,FilesystemIdentity>={};
  for(const name of historyStores[host]){
    const directory=path.join(home,name);let stat:fs.BigIntStats;
    try{stat=fs.statSync(directory,{bigint:true});}
    catch(error){if(name==='archived_sessions'&&missing(error)&&!previous.includes(name))continue;throw error;}
    if(!stat.isDirectory()||stat.ino===0n)return;
    names.push(name);paths[name]=pathKey(fs.realpathSync.native(directory));identities[name]=filesystemIdentity(stat);
  }
  return{names,paths,identities};
}

const filesystemIdentity=(stat:fs.BigIntStats):FilesystemIdentity=>({dev:String(stat.dev),ino:String(stat.ino),birthtime:String(stat.birthtimeNs)});
const sameFilesystemIdentity=(left:FilesystemIdentity|undefined,right:FilesystemIdentity|undefined)=>
  !!left&&!!right&&left.dev===right.dev&&left.ino===right.ino&&left.birthtime===right.birthtime;
const sameStores=(proof:HistoryProof,current:AccessibleStores)=>proof.stores.every(name=>sameFilesystemIdentity(proof.storeIdentities?.[name],current.identities[name]));
const fileStamp=(stat:fs.BigIntStats)=>[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
const yieldScan=()=>new Promise<void>(resolve=>setImmediate(resolve));

interface ClaudeHistoryRecord {sessionId?:string;type?:string;isSidechain?:boolean}
class SessionIdProjection implements JsonProjection {
  private reader=new JsonObjectProjection(this);
  private raw?:string;
  private row:ClaudeHistoryRecord={};
  private seen=new Set<number>();
  private ambiguous=false;
  field(parent:number,key:string|undefined):number{
    if(parent!==1)return 0;
    return key==='sessionId'?2:key==='type'?3:key==='isSidechain'?4:0;
  }
  start(position:number,marker:string):boolean{
    this.ambiguous ||= this.seen.has(position);this.seen.add(position);
    if(position===4)return marker==='t'||marker==='f';
    this.raw=marker==='"'?'':undefined;return this.raw!==undefined;
  }
  text(_position:number,raw:string):void{
    if(this.raw!==undefined)this.raw=this.raw.length+raw.length<=256?this.raw+raw:undefined;
  }
  end(position:number,value?:string):void{
    if(position===4)this.row.isSidechain=value==='true';
    else{
      const text=this.raw===undefined?undefined:decodeJsonText(this.raw);this.raw=undefined;
      this.row[position===2?'sessionId':'type']=text;
    }
  }
  push(bytes:Buffer):void{this.reader.push(bytes);}
  finish():ClaudeHistoryRecord|undefined{if(this.reader.finish()&&!this.ambiguous)return this.row;}
}

const rootClaudeRows=new Set(['user','assistant','system','attachment']);


class ClaudeIdentityScan {
  private offset=0;
  private size=0;
  private stamp?:string;
  private done=false;
  private corrupt=false;
  private owner?:string;
  private ownerFound=false;
  private firstId?:string;
  private mixed=false;
  private lines=new ProjectedJsonLines(HEAD_BYTES,()=>new SessionIdProjection());
  constructor(private file:string,private target:ClaudeIdentityTarget,private expectedStamp?:string){}

  private accept=(line:ProjectedJsonLine<ClaudeHistoryRecord>):false|void=>{
    if(line.kind==='invalid'){this.corrupt=true;this.done=true;return false;}
    if(line.kind==='row'||line.kind==='projection'){
      const {sessionId:id,type,isSidechain}=line.row;
      if(typeof id!=='string'||!id||isSidechain===true||!type||!rootClaudeRows.has(type))return;
      if(id===this.owner){
        this.ownerFound=true;
        if(id===this.target.sessionId){this.done=true;return false;}
      }
      this.firstId??=id;this.mixed ||= id!==this.firstId;
    }
  };

  private result():NativeIdentity{
    const id=this.owner?this.ownerFound?this.owner:undefined:this.mixed?undefined:this.firstId;
    return this.corrupt||!id?{ids:[],unknown:true}:{ids:[id],unknown:false};
  }

  step(budget:number,patrol?:ReadPatrol):NativeIdentity|undefined{
    const fd=fs.openSync(this.file,'r');
    try{
      const stat=fs.fstatSync(fd,{bigint:true}),stamp=fileStamp(stat),size=Number(stat.size);
      if(!stat.isFile()||!Number.isSafeInteger(size))return{ids:[],unknown:true};
      const previous=this.stamp??this.expectedStamp;
      if(previous&&stamp!==previous)throw new Error('读取期间历史发生变化');
      if(!this.stamp){
        const named=path.basename(this.file,'.jsonl'),{sessionId,file,fileIdentity}=this.target;

        if(claudeSid.test(named))this.owner=named.toLowerCase()===sessionId.toLowerCase()?sessionId:named;
        else if((pathKey(file)===pathKey(this.file)&&named===sessionId)||stat.ino!==0n&&sameFilesystemIdentity(fileIdentity,filesystemIdentity(stat)))
          this.owner=sessionId;
      }
      this.stamp=stamp;this.size=size;
      const stop=Math.min(this.size,this.offset+budget);
      const deadline=performance.now()+12;
      let buffer:Buffer|undefined;
      while(!this.done&&this.offset<stop){

        const probe=!patrol&&!this.offset&&this.owner===this.target.sessionId;
        const length=Math.min(probe?8192:HEAD_BYTES,stop-this.offset);patrol?.claim(length);
        if(!buffer||buffer.length<length)buffer=Buffer.allocUnsafe(length);
        const count=fs.readSync(fd,buffer,0,length,this.offset);
        readBytesByFamily.sessionHistory+=count;
        if(!count)throw new Error('读取期间历史发生变化');
        this.offset+=count;this.lines.push(buffer.subarray(0,count),this.accept);
        if(performance.now()>=deadline)break;
      }
      if(this.offset===this.size&&!this.done){this.lines.finish(this.accept);this.done=true;}
      if(fileStamp(fs.statSync(this.file,{bigint:true}))!==stamp)throw new Error('读取期间历史发生变化');
      if(this.done)return this.result();
    }finally{fs.closeSync(fd);}
  }

  async rest(patrol?:ReadPatrol):Promise<NativeIdentity>{
    for(;;){
      await yieldScan();
      const identity=this.step(1024*1024,patrol);if(identity)return identity;
    }
  }
}

interface KnownIdentity {stamp:string;fileIdentity:FilesystemIdentity;state?:Identity;pending?:Promise<Identity|undefined>}
const knownClaude=new WeakMap<Store,Map<string,KnownIdentity>>();
const identityKey=(file:string,target:ClaudeIdentityTarget)=>JSON.stringify([pathKey(file),target.sessionId,target.file,target.fileIdentity]);

function cacheKnownClaude(store:Store,key:string,entry:KnownIdentity):void{
  let cache=knownClaude.get(store);if(!cache){cache=new Map();knownClaude.set(store,cache);}
  cache.delete(key);cache.set(key,entry);
  if(cache.size>64)cache.delete(cache.keys().next().value!);
}

function knownClaudeIdentity(store:Store,file:string,target:ClaudeIdentityTarget):KnownIdentity{
  const stat=fs.statSync(file,{bigint:true}),stamp=fileStamp(stat),key=identityKey(file,target),fileIdentity=filesystemIdentity(stat);
  const previous=knownClaude.get(store)?.get(key);
  if(previous?.stamp===stamp){cacheKnownClaude(store,key,previous);return previous;}
  const scan=new ClaudeIdentityScan(file,target,stamp),immediate=scan.step(HEAD_BYTES);
  if(immediate)return{stamp,fileIdentity,state:matchedIdentity(immediate,target.sessionId)};
  const entry:KnownIdentity={stamp,fileIdentity};
  entry.pending=scan.rest().then(identity=>{
    entry.state=matchedIdentity(identity,target.sessionId);return entry.state;
  },()=>{
    const cache=knownClaude.get(store);if(cache?.get(key)===entry)cache.delete(key);
    return undefined;
  }).finally(()=>{entry.pending=undefined;});
  cacheKnownClaude(store,key,entry);
  return entry;
}


export async function matchesClaudeHistory(store:Store,file:string,sessionId:string):Promise<boolean>{
  const known=knownClaudeIdentity(store,file,{file,sessionId});
  return (known.pending?await known.pending:known.state)==='match';
}


interface DiscoveryCursor {file:string;stamp:string;claude?:ClaudeIdentityScan;frames?:RolloutFrames;compressed?:PatrolZstdHeader}
export interface HistoryDiscovery {resume?:DiscoveryCursor;paused?:DiscoveryCursor}

export async function matchesDiscoveredHistory(peer:Peer,file:string,stat:fs.BigIntStats,discovery:HistoryDiscovery,reads?:SessionHistoryPatrol['reads']){
  const sessionId=peer.sessionId!,stamp=fileStamp(stat),previous=discovery.resume;
  const cursor:DiscoveryCursor=previous?.file===file&&previous.stamp===stamp?previous:{file,stamp};
  if(cursor!==previous)previous?.compressed?.close();
  let left=PATROL_BYTES;
  const claim=(bytes:number)=>{
    if(!reads)return true;
    if(bytes>left||reads.claim(bytes,'session-history:'+peer.id,true)!==bytes)return false;
    left-=bytes;return true;
  };
  const patrol:ReadPatrol|undefined=reads&&{frames:cursor.frames,claim(bytes){if(!claim(bytes))throw deferred;}};
  try{
    if(peer.host==='claude'){
      const scan=cursor.claude??=new ClaudeIdentityScan(file,{file,sessionId},stamp);
      return matchedIdentity(scan.step(HEAD_BYTES,patrol)??await scan.rest(patrol),sessionId)==='match';
    }
    if(zstdRolloutPath(file)){
      if(!cursor.compressed||cursor.compressed.closed)cursor.compressed=new PatrolZstdHeader(file,stat,sessionId);
      const result=await cursor.compressed.step(claim);
      if(result===undefined)discovery.paused=cursor;
      return result===true;
    }
    return matchedIdentity(readCodexIdentity(file,undefined,patrol,stamp),sessionId)==='match';
  }catch(error){
    if(error!==deferred){cursor.compressed?.close();throw error;}
    discovery.paused={...cursor,frames:patrol?.frames};
    return false;
  }
}


const storeRoot=(proof:HistoryProof,name:string)=>proof.storePaths?.[name]??path.join(proof.realHome,name);
const withinStores=(proof:HistoryProof,file:string,directory=false)=>proof.stores.some(name=>within(storeRoot(proof,name),file)||directory&&pathKey(file)===storeRoot(proof,name));

function cacheFor(store:Store,proof:HistoryProof,stores:AccessibleStores):HistoryCache{
  let homes=scans.get(store);if(!homes){homes=new Map();scans.set(store,homes);}
  const original=path.basename(proof.file),extraName=/\.jsonl(?:\.|$)/i.test(original)?undefined:original;
  const key=JSON.stringify([proof.host,proof.realHome,stores.identities,extraName]);let cache=homes.get(key);
  if(!cache)cache={failures:0,retryAt:0};
  homes.delete(key);homes.set(key,cache);
  if(homes.size>CACHE_HOMES)homes.delete(homes.keys().next().value!);
  return cache;
}


export function recordSessionHistory(store:Store,peer:Peer,endpoint:Endpoint,file=nativeFile(endpoint)):void{
  const key=sessionHistoryKey(peer.id),previous=store.setting<HistoryProof>(key);
  let pending=registrations.get(store);if(!pending){pending=new Map();registrations.set(store,pending);}
  pending.delete(key);
  const same=previous&&previous.host===peer.host&&previous.sessionId===peer.sessionId&&endpoint.configHome&&path.isAbsolute(endpoint.configHome)&&previous.configHome===pathKey(endpoint.configHome)&&(!file||path.isAbsolute(file)&&previous.file===pathKey(file));
  if(previous&&!same)store.setSetting(key,null);
  let scope:ReturnType<typeof context>;
  try{scope=context(peer,endpoint);}catch{return;}
  if(!scope)return;
  if(same&&previous.realHome!==scope.realHome)store.setSetting(key,null);
  let proof:HistoryProof|undefined,invalid=false;
  try{
    if(!file||!path.isAbsolute(file))return;
    const filename=pathKey(file),realFile=fs.realpathSync.native(filename),stores=accessibleStores(scope.realHome,peer.host,same?previous.stores:[]);
    if(!stores)return;
    if(!stores.names.some(name=>within(stores.paths[name]!,realFile))){invalid=true;}
    else{
      const membership=store.cooperationFor(peer.id);
      const candidate:HistoryProof={host:peer.host,sessionId:peer.sessionId!,...scope,file:filename,stores:stores.names,storePaths:stores.paths,storeIdentities:stores.identities,
        ...(membership?.kind==='room'&&membership.membershipId?{room:{id:membership.id,membership:membership.membershipId,route:deletionRoute(endpoint),boundary:deletionBoundary(store,peer.id)}}:{}),
        ...(same&&previous.fileIdentity?{fileIdentity:previous.fileIdentity}:{})};
      const known=peer.host==='claude'?knownClaudeIdentity(store,filename,candidate):undefined;
      if(known?.pending){

        const job=known.pending.then(identity=>{
          if(identity===undefined||pending.get(key)!==job)return;
          const active=store.getPeer(peer.id),binding=store.endpoint(peer.id),currentStores=accessibleStores(candidate.realHome,peer.host,candidate.stores);
          if(active?.sessionId!==candidate.sessionId||active.host!==peer.host||active.kind!==peer.kind||binding?.epoch!==endpoint.epoch||
            candidate.room&&(!store.membershipMatches(peer.id,membership)||!matchesDeletionRoute(candidate.room.route,binding))||
            context(active,binding)?.realHome!==candidate.realHome||nativeFile(binding)&&pathKey(nativeFile(binding)!)!==filename||
            !currentStores||!sameStores(candidate,currentStores)||fs.realpathSync.native(filename)!==realFile||
            fileStamp(fs.statSync(filename,{bigint:true}))!==known.stamp)return;
          if(identity==='match'){
            const observed={...candidate,fileIdentity:known.fileIdentity};
            if(JSON.stringify(observed)!==JSON.stringify(previous))store.setSetting(key,observed);
          }
          else if(same)store.setSetting(key,null);
        }).catch(()=>{                   }).finally(()=>{if(pending.get(key)===job)pending.delete(key);});
        pending.set(key,job);return;
      }
      if((known?.state??matchedIdentity(readCodexIdentity(filename),candidate.sessionId))==='match')
        proof=known?{...candidate,fileIdentity:known.fileIdentity}:candidate;
      else invalid=true;
    }
  }catch{                                           }
  if(proof){if(JSON.stringify(proof)!==JSON.stringify(previous))store.setSetting(key,proof);}
  else if(invalid&&same)store.setSetting(key,null);
}

function auxiliaryDirectory(proof:HistoryProof,file:string):boolean{
  if(proof.host!=='claude')return false;
  const name=path.basename(file);

  const depth=path.relative(path.join(proof.realHome,'projects'),file).split(path.sep).length;
  return depth===2&&['memory','tool-results'].includes(name)||depth===3&&
    (name==='tool-results'||name==='subagents'&&claudeSid.test(path.basename(path.dirname(file))));
}


async function* scanHistory(store:Store,proof:HistoryProof,stores:AccessibleStores,claim?:(bytes:number)=>number):
  AsyncGenerator<void,{snapshot:HistorySnapshot;result:HistoryResult}>{
  const snapshot:HistorySnapshot={sessions:new Map(),compressed:new Set(),unknown:false,at:Date.now()};
  const pending=stores.names.map(name=>path.join(proof.realHome,name)),directories=new Map<string,string>(),files=new Map<string,string>();
  let remaining=SEARCH_ENTRIES,budget={bytes:SEARCH_BYTES},started=performance.now(),slice=started,left=PATROL_BYTES;
  const patrol:ReadPatrol|undefined=claim&&{claim(bytes){
    if(bytes>left||claim(bytes)!==bytes)throw deferred;
    left-=bytes;
  }};
  while(pending.length){
    const directory=pending.pop()!,stat=fs.statSync(directory,{bigint:true});
    if(!stat.isDirectory()||!withinStores(proof,fs.realpathSync.native(directory),true))throw new Error('历史目录身份无法确认');
    directories.set(directory,fileStamp(stat));

    fileWork.historyDirectories++;
    const entries=await fs.promises.readdir(directory,{withFileTypes:true});
    for(const entry of entries){
      if(remaining--<=0||budget.bytes<HEAD_BYTES||performance.now()-started>=20){

        if(patrol&&performance.now()-slice>=100){
          yield;slice=performance.now();left=PATROL_BYTES;
          if(fileStamp(fs.statSync(directory,{bigint:true}))!==directories.get(directory))throw new Error('读取期间历史目录发生变化');
        }
        else await yieldScan();
        remaining=SEARCH_ENTRIES;budget={bytes:SEARCH_BYTES};started=performance.now();
      }
      const file=path.join(directory,entry.name);
      if(entry.isDirectory()){if(!auxiliaryDirectory(proof,file))pending.push(file);continue;}
      if(!entry.isFile()){snapshot.unknown=true;continue;}
      if(entry.name!==path.basename(proof.file)&&!/\.jsonl(?:\.|$)/i.test(entry.name))continue;
      if(/\.jsonl\.(?:gz|gzip|zst|zstd|xz|bz2|br|zip|lz4|lzma)$/i.test(entry.name)){snapshot.compressed.add(file);continue;}
      const stat=fs.lstatSync(file,{bigint:true}),stamp=fileStamp(stat);
      if(!stat.isFile())throw new Error('读取期间历史发生变化');
      const scan=proof.host==='claude'?new ClaudeIdentityScan(file,proof,stamp):undefined;
      let identity:NativeIdentity|undefined;
      for(;;)try{

        if(!identity){
          identity=scan?(scan.step(HEAD_BYTES,patrol)??await scan.rest(patrol)):readCodexIdentity(file,budget,patrol);
          if(scan)budget.bytes-=HEAD_BYTES;
          if(fileStamp(fs.lstatSync(file,{bigint:true}))!==stamp)throw new Error('读取期间历史发生变化');
          files.set(file,stamp);
          snapshot.unknown||=identity.unknown;
          for(const id of identity.ids){let paths=snapshot.sessions.get(id);if(!paths){paths=new Set();snapshot.sessions.set(id,paths);}paths.add(file);}
          if(!identity.ids.includes(proof.sessionId))break;
          if(scan)cacheKnownClaude(store,identityKey(file,proof),{stamp,fileIdentity:filesystemIdentity(stat),state:'match'});
        }
        snapshot.at=Date.now();return{snapshot,result:snapshotResult(store,proof,snapshot,patrol)};
      }catch(error){
        if(error!==deferred)throw error;
        yield;slice=performance.now();left=PATROL_BYTES;
        if(fileStamp(fs.lstatSync(file,{bigint:true}))!==stamp)throw new Error('读取期间历史发生变化');
      }
    }
  }
  if(!snapshot.unknown&&!snapshot.compressed.size)snapshot.versions={directories,files};
  snapshot.at=Date.now();return{snapshot,result:snapshotResult(store,proof,snapshot)};
}


function currentMissingSnapshot(snapshot:HistorySnapshot):boolean{
  if(!snapshot.versions)return false;
  try{
    const {files,directories}=snapshot.versions;
    for(const [file,stamp] of files)if(fileStamp(fs.lstatSync(file,{bigint:true}))!==stamp)return false;
    for(const [directory,stamp] of directories)if(fileStamp(fs.statSync(directory,{bigint:true}))!==stamp)return false;
    return true;
  }catch{return false;}
}


function originalHistoryPath(scope:HistoryProof,file:string){
  if(!path.isAbsolute(file)||file.split(/[\\/]/).includes('..'))return false;
  return scope.stores.some(name=>[scope.configHome,scope.realHome].some(home=>{
    const root=path.join(home,name);
    if(!within(root,file))return false;
    const parts=path.relative(root,file).split(path.sep);
    if(scope.host==='claude')return parts.length===2&&pathKey(file)===pathKey(path.join(root,parts[0]!,scope.sessionId+'.jsonl'));
    return matchesCodexRollout(path.basename(file),scope.sessionId,name==='sessions'&&parts.length===1);
  }));
}


export async function unrecordedHistoryMissing(store:Store,peer:Peer,endpoint:Endpoint,paths:string[],physicalHome?:string,patrol?:SessionHistoryPatrol){
  try{
    const home=context(peer,endpoint);
    if(!home||home.realHome!==(physicalHome?pathKey(physicalHome):home.configHome))return;
    const stores=accessibleStores(home.realHome,peer.host);
    if(!stores)return;
    const sessionId=peer.sessionId!,file=paths[0]??sessionId+'.jsonl';
    const scope:HistoryProof={...home,host:peer.host,sessionId,file,stores:stores.names,storePaths:stores.paths,storeIdentities:stores.identities};

    if(paths.some(p=>!originalHistoryPath(scope,p)))return;
    const unchanged=()=>{
      const after=accessibleStores(home.realHome,peer.host,stores.names);
      return context(peer,endpoint)?.realHome===home.realHome&&!!after&&after.names.length===stores.names.length&&sameStores(scope,after)&&
        historyStores[peer.host].every(name=>{
          const dir=path.join(home.realHome,name);
          return after.paths[name]?after.paths[name]===dir:!fs.lstatSync(dir,{throwIfNoEntry:false});
        })&&paths.every(p=>!fs.lstatSync(p,{throwIfNoEntry:false}));
    };
    if(!unchanged())return;
    const key=JSON.stringify(scope),reads=patrol?.reads;
    const scan=patrol?.resume?.scope===key?patrol.resume.scan:scanHistory(store,scope,stores,reads?bytes=>reads.claim(bytes,'session-history:'+peer.id,true):undefined);
    const step=await scan.next();
    if(!step.done){if(patrol)patrol.paused={scope:key,scan};return;}
    const {snapshot,result}=step.value;
    if(result.state!=='missing'||!snapshot.versions)return;
    for(const p of snapshot.versions.files.keys()){
      const name=path.basename(p).toLowerCase(),sid=sessionId.toLowerCase()+'.jsonl';
      if(name===sid||name.endsWith('-'+sid))return;
    }
    return ()=>unchanged()&&currentMissingSnapshot(snapshot);
  }catch{return;}
}

function scopedProof(store:Store,peer:Peer,endpoint:Endpoint):HistoryProof|undefined{
  const proof=store.setting<HistoryProof>(sessionHistoryKey(peer.id));
  if(!proof||proof.host!==peer.host||proof.sessionId!==peer.sessionId)return;
  const scope=context(peer,endpoint),current=nativeFile(endpoint);
  if(!scope||scope.configHome!==proof.configHome||scope.realHome!==proof.realHome||current&&(!path.isAbsolute(current)||pathKey(current)!==proof.file))return;
  return proof;
}


export function roomHistoryRecorded(store:Store,peer:Peer,endpoint:Endpoint):boolean{
  const proof=store.setting<HistoryProof>(sessionHistoryKey(peer.id)),member=store.cooperationFor(peer.id);
  return !!proof?.room&&member?.kind==='room'&&proof.room.id===member.id&&proof.room.membership===member.membershipId&&
    proof.sessionId===peer.sessionId&&proof.host===peer.host&&proof.room.boundary===deletionBoundary(store,peer.id)&&matchesDeletionRoute(proof.room.route,endpoint);
}

function plainHistory(store:Store,proof:HistoryProof,file:string,patrol?:ReadPatrol):HistoryResult|undefined{
  try{
    if(!withinStores(proof,fs.realpathSync.native(file)))return{state:'unknown'};
    const identity=proof.host==='claude'?knownClaudeIdentity(store,file,proof).state:matchedIdentity(readCodexIdentity(file,undefined,patrol),proof.sessionId);
    return identity==='match'?{state:'present',file}:{state:'unknown'};
  }catch(error){if(!missing(error))throw error;}
}

function knownPaths(proof:HistoryProof){
  const plain=new Set([proof.file,proof.observedFile].filter((file):file is string=>!!file));
  const compressed=new Set<string>();
  if(proof.host==='codex')for(const file of plain)if(file.endsWith('.jsonl'))compressed.add(file+'.zst');
  if(proof.compressedFile)compressed.add(proof.compressedFile);
  return{plain,compressed};
}

function knownHistory(store:Store,proof:HistoryProof):HistoryResult|undefined{
  const {plain,compressed}=knownPaths(proof);
  for(const file of plain){const result=plainHistory(store,proof,file);if(result)return result;}
  for(const file of compressed){
    try{
      if(!withinStores(proof,fs.realpathSync.native(file))||!fs.lstatSync(file).isFile())return{state:'unknown'};
      return{state:'present',compressedFile:file};
    }catch(error){if(!missing(error))throw error;}
  }
}

function compressedMatches(proof:HistoryProof,file:string):boolean{
  const plain=path.basename(file).replace(/\.[^.]+$/,'');
  return plain===path.basename(proof.file)||plain===proof.sessionId+'.jsonl'||plain.endsWith('-'+proof.sessionId+'.jsonl');
}

function snapshotResult(store:Store,proof:HistoryProof,snapshot:HistorySnapshot,patrol?:ReadPatrol):HistoryResult{
  for(const file of snapshot.sessions.get(proof.sessionId)??[]){const result=plainHistory(store,proof,file,patrol);if(result)return result;}
  for(const file of snapshot.compressed){
    if(compressedMatches(proof,file)){
      try{if(fs.lstatSync(file).isFile())return{state:'present',compressedFile:pathKey(file)};}catch(error){if(!missing(error))throw error;}
    }
  }
  return{state:snapshot.versions?'missing':'unknown'};
}

function rememberFound(store:Store,peer:Peer,proof:HistoryProof,result:HistoryResult):HistoryResult{
  if(result.file||result.compressedFile){
    const observed=result.file&&pathKey(result.file),next={...proof,observedFile:observed===proof.file?undefined:observed,compressedFile:result.compressedFile};
    if(JSON.stringify(next)!==JSON.stringify(proof))store.setSetting(sessionHistoryKey(peer.id),next);
  }
  return result;
}

function rememberStores(store:Store,peer:Peer,proof:HistoryProof,stores:AccessibleStores):HistoryProof{
  if(!stores.names.some(name=>!proof.stores.includes(name)))return proof;

  const next={...proof,stores:stores.names,storePaths:stores.paths,storeIdentities:stores.identities};store.setSetting(sessionHistoryKey(peer.id),next);return next;
}

function evaluateSessionHistory(store:Store,peer:Peer,endpoint:Endpoint,checkMissing=false):HistoryResult{
  try{
    let proof=scopedProof(store,peer,endpoint);if(!proof)return{state:'unknown'};
    const known=knownHistory(store,proof);if(known)return rememberFound(store,peer,proof,known);
    const stores=accessibleStores(proof.realHome,peer.host,proof.stores);if(!stores||!sameStores(proof,stores))return{state:'unknown'};
    proof=rememberStores(store,peer,proof,stores);
    const cache=cacheFor(store,proof,stores),snapshot=cache.snapshot;
    if(!snapshot||Date.now()-snapshot.at>=MISSING_TTL)return{state:'unknown'};
    const result=snapshotResult(store,proof,snapshot);
    if(checkMissing&&result.state==='missing'&&!currentMissingSnapshot(snapshot)){cache.snapshot=undefined;return{state:'unknown'};}
    return rememberFound(store,peer,proof,result);
  }catch{return{state:'unknown'};}
}


export function sessionHistoryState(store:Store,peer:Peer,endpoint:Endpoint,_options:SessionHistoryOptions={}):SessionHistoryState{
  return evaluateSessionHistory(store,peer,endpoint).state;
}


export function sessionHistoryStillMissing(store:Store,peer:Peer,endpoint:Endpoint):boolean{
  return evaluateSessionHistory(store,peer,endpoint,true).state==='missing';
}


export function sessionHistoryPath(store:Store,peer:Peer,endpoint:Endpoint,_options:SessionHistoryOptions={}):string|undefined{
  return evaluateSessionHistory(store,peer,endpoint).file;
}


export function sessionHistoryCandidate(store:Store,peer:Peer,endpoint:Endpoint):boolean{
  const {file,compressedFile}=evaluateSessionHistory(store,peer,endpoint);
  return !!file||peer.host==='codex'&&!!compressedFile&&zstdRolloutPath(compressedFile);
}


export function sessionHistoryNeedsVerification(store:Store,peer:Peer,endpoint:Endpoint):boolean{
  try{
    let proof=scopedProof(store,peer,endpoint);if(!proof)return false;
    const {plain,compressed}=knownPaths(proof);
    for(const file of [...plain,...compressed]){
      if(!path.isAbsolute(file))return false;
      try{fs.lstatSync(file);return false;}catch(error){if(!missing(error))return false;}
    }
    const stores=accessibleStores(proof.realHome,peer.host,proof.stores);if(!stores||!sameStores(proof,stores))return false;
    proof=rememberStores(store,peer,proof,stores);
    for(const name of stores.names)fs.accessSync(path.join(proof.realHome,name),fs.constants.R_OK);
    const cache=cacheFor(store,proof,stores),snapshot=cache.snapshot;
    const discovered=new Set(snapshot?.sessions.get(proof.sessionId));
    for(const file of snapshot?.compressed??[])if(compressedMatches(proof,file))discovered.add(file);
    for(const file of discovered){try{fs.lstatSync(file);return false;}catch(error){if(!missing(error))return false;}}
    return Date.now()>=cache.retryAt;
  }catch{return false;}
}

function verificationScope(peer:Peer,endpoint:Endpoint,proof:HistoryProof):string{
  return JSON.stringify([peer.id,peer.host,peer.sessionId,peer.kind,peer.owner,peer.rootPeerId,peer.rootBinding,proof,{
    peerId:endpoint.peerId,epoch:endpoint.epoch,mode:endpoint.mode,address:endpoint.address,pid:endpoint.pid,procStart:endpoint.procStart,
    configHome:endpoint.configHome,native:endpoint.native,bridge:endpoint.bridge,bindingEpoch:endpoint.bindingEpoch,runtimeId:endpoint.runtimeId,
    active:endpoint.active,launchProfileId:endpoint.launchProfileId,processKind:endpoint.processKind,daemon:endpoint.daemon,transcriptPath:nativeFile(endpoint),
  }]);
}

async function verifyScopedHistory(store:Store,peer:Peer,endpoint:Endpoint,proof:HistoryProof,stores:AccessibleStores,cache:HistoryCache,scope:string,patrol?:SessionHistoryPatrol):Promise<SessionHistoryState>{
  try{
    const reads=patrol?.reads,key='session-history:'+peer.id;
    const scan=patrol?.resume?.scope===scope?patrol.resume.scan:scanHistory(store,proof,stores,reads?bytes=>reads.claim(bytes,key,true):undefined);
    const step=await scan.next();
    if(!step.done&&patrol){patrol.paused={scope,scan};return'unknown';}
    const current=scopedProof(store,peer,endpoint),after=accessibleStores(proof.realHome,peer.host,proof.stores);

    if(!step.done||!current||verificationScope(peer,endpoint,current)!==scope||!after||!sameStores(proof,after)||after.names.length!==stores.names.length)throw new Error('核验期间历史范围发生变化');
    const {snapshot,result}=step.value;
    if(result.state==='missing'&&!currentMissingSnapshot(snapshot))throw new Error('核验期间历史发生变化');
    cache.snapshot=snapshot;
    if(result.state==='unknown'){cache.failures=Math.min(cache.failures+1,6);cache.retryAt=Date.now()+Math.min(15000*2**(cache.failures-1),300000);}
    else{cache.failures=0;cache.retryAt=0;}
    return rememberFound(store,peer,current,result).state;
  }catch{
    cache.snapshot=undefined;cache.failures=Math.min(cache.failures+1,6);cache.retryAt=Date.now()+Math.min(15000*2**(cache.failures-1),300000);
    return'unknown';
  }
}


export function verifySessionHistory(store:Store,peer:Peer,endpoint:Endpoint,options:SessionHistoryOptions={}):Promise<SessionHistoryState>{
  try{
    const recording=registrations.get(store)?.get(sessionHistoryKey(peer.id));
    if(recording)return recording.then(()=>verifySessionHistory(store,peer,endpoint,options));
    let proof=scopedProof(store,peer,endpoint);if(!proof)return Promise.resolve('unknown');
    const known=knownHistory(store,proof);
    if(known?.state==='unknown'&&proof.host==='claude')for(const file of [proof.file,proof.observedFile]){
      if(!file)continue;
      const pending=knownClaude.get(store)?.get(identityKey(file,proof))?.pending;
      if(pending)return pending.then(()=>evaluateSessionHistory(store,peer,endpoint).state);
    }
    if(known&&(!options.fresh||!known.compressedFile||proof.host==='codex'&&zstdRolloutPath(known.compressedFile)))return Promise.resolve(rememberFound(store,peer,proof,known).state);
    const stores=accessibleStores(proof.realHome,peer.host,proof.stores);if(!stores||!sameStores(proof,stores))return Promise.resolve('unknown');
    proof=rememberStores(store,peer,proof,stores);
    const scope=verificationScope(peer,endpoint,proof);let pending=verifications.get(store);
    if(!pending){pending=new Map();verifications.set(store,pending);}

    const key=options.patrol?'patrol:'+scope:scope,active=pending.get(key);if(active)return active;
    const cache=cacheFor(store,proof,stores);if(!options.fresh&&Date.now()<cache.retryAt)return Promise.resolve('unknown');
    const jobs=pending,result=verifyScopedHistory(store,peer,endpoint,proof,stores,cache,scope,options.patrol).finally(()=>jobs.delete(key));
    jobs.set(key,result);return result;
  }catch{return Promise.resolve('unknown');}
}
