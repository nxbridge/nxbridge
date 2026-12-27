import {isUtf8} from 'node:buffer';
import {readBytesByFamily,type ReadFamily} from '../../shared/workload.js';
import {win32} from 'node:path';
import {createHash} from 'node:crypto';
import fs,{closeSync,fstatSync,openSync,read as readAt,statSync,type BigIntStats} from 'node:fs';
import {open,type FileHandle} from 'node:fs/promises';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import {BridgeError} from '../../shared/errors.js';
import {settleFileRead} from '../../shared/file-observation.js';
import {RolloutProjectionReader,type RolloutProjection} from './codex-rollout-projection.js';
import {decodeZstdRollout,PatrolZstdRollout} from './codex-rollout-zstd.js';
import {codexRolloutPath,zstdRolloutPath} from '../history-layout.js';

const CHUNK=64*1024,SEAM_BYTES=128;

export const ROLLOUT_HEADER_PROBE=CHUNK/2;

export const rolloutPathKey=(file:string)=>process.platform==='win32'?win32.toNamespacedPath(file).toLowerCase():file;
export const ROLLOUT_HEADER_BYTES=2*1024*1024,ROLLOUT_LINE_BYTES=4*1024*1024;
export const sameRollout=(a:BigIntStats,b:BigIntStats)=>a.dev===b.dev&&a.ino===b.ino&&a.birthtimeNs===b.birthtimeNs;



interface HookFile {handle:FileHandle;identity:BigIntStats;headerEnd:number;readers:number;idle:NodeJS.Timeout}
const hookFiles=new Map<string,HookFile>();
let hookGeneration=0;
function retireHookFile(key:string,entry:HookFile){
  clearTimeout(entry.idle);
  hookFiles.delete(key);
  if(!entry.readers)void entry.handle.close().catch(()=>{});
}
export function closeHookFiles(){

  hookGeneration++;
  for(const [key,entry] of hookFiles)retireHookFile(key,entry);
}
function retainHookFile(file:string,handle:FileHandle,identity:BigIntStats,headerEnd:number){
  const key=rolloutPathKey(file);
  if(!identity.ino||hookFiles.has(key))return false;
  if(hookFiles.size>=32)retireHookFile(...hookFiles.entries().next().value!);
  const idle=setTimeout(()=>retireHookFile(key,entry),300000).unref();
  const entry={handle,identity,headerEnd,readers:0,idle};
  hookFiles.set(key,entry);
  return true;
}
export function borrowHookFile(file:string,hook=false){
  if(!hookFiles.size)return;
  const key=rolloutPathKey(file),entry=hookFiles.get(key);
  if(!entry)return;
  let current:BigIntStats|undefined;
  try{current=statSync(file,{bigint:true});}catch{                   }
  if(!current||!sameRollout(current,entry.identity)){
    retireHookFile(key,entry);
    return;
  }

  if(hook){hookFiles.delete(key);hookFiles.set(key,entry);entry.idle.refresh();}
  entry.readers++;

  return{handle:entry.handle,stat:current,headerEnd:entry.headerEnd,release(){

    entry.readers--;
    if(!entry.readers&&hookFiles.get(key)!==entry)void entry.handle.close().catch(()=>{});
  }};
}
export const sameRolloutVersion=(a:BigIntStats,b:BigIntStats)=>sameRollout(a,b)&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
export const rolloutChanged=()=>new BridgeError('history_changed','原生会话记录已轮换、截断或改写。');
const invalidUtf8=()=>new BridgeError('history_invalid_utf8','原生会话记录包含无法读取的 UTF-8。');


export function openRolloutSync(file:string,allowCompressed=zstdRolloutPath(file)){
  file=codexRolloutPath(file);
  const borrowed=borrowHookFile(file);
  if(borrowed)return{file,fd:borrowed.handle.fd,stat:borrowed.stat,release:borrowed.release};
  let fd:number;
  try{fd=openSync(file,'r');}
  catch(error){
    if(!allowCompressed||!file.endsWith('.jsonl')||(error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    file+='.zst';
    fd=openSync(file,'r');
  }
  try{return{file,fd,stat:fstatSync(fd,{bigint:true}),release:()=>closeSync(fd)};}
  catch(error){closeSync(fd);throw error;}
}

export function currentZstdRollout(file:string,snapshot:BigIntStats):void{
  const current=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if(!current?.isFile()||!sameRolloutVersion(snapshot,current)||fs.lstatSync(codexRolloutPath(file),{throwIfNoEntry:false}))throw rolloutChanged();
}

export type RolloutRead=(start:number,length:number,scratch?:Buffer)=>Promise<Buffer>;
export function rolloutReads(fd:number|FileHandle,family:ReadFamily='codexHeader'):RolloutRead{
  return async(start,length,bytes=Buffer.allocUnsafe(length))=>{
    let offset=0;
    while(offset<length){
      const count=typeof fd==='number'?await new Promise<number>((resolve,reject)=>readAt(fd,bytes,offset,length-offset,start+offset,(error,count)=>error?reject(error):resolve(count)))
        :(await fd.read(bytes,offset,length-offset,start+offset)).bytesRead;
      if(!count)break;
      readBytesByFamily[family]+=count;offset+=count;
    }
    return bytes.subarray(0,offset);
  };
}

export function readRolloutBytesSync(fd:number,start:number,length:number,family:ReadFamily='codexHeader'):Buffer{
  const bytes=Buffer.allocUnsafe(length);let offset=0;
  while(offset<length){
    const count=fs.readSync(fd,bytes,offset,length-offset,start+offset);
    if(!count)break;
    readBytesByFamily[family]+=count;offset+=count;
  }
  return bytes.subarray(0,offset);
}

export interface RolloutSeam {end:number;bytes:Buffer}
export async function readRolloutSeam(read:RolloutRead,end:number):Promise<RolloutSeam>{
  const length=Math.min(SEAM_BYTES,end),bytes=await read(end-length,length);
  if(bytes.length!==length)throw rolloutChanged();
  return{end,bytes};
}
export async function matchesRolloutSeam(read:RolloutRead,seam:RolloutSeam):Promise<boolean>{
  return(await read(seam.end-seam.bytes.length,seam.bytes.length)).equals(seam.bytes);
}
export function readRolloutSeamSync(fd:number,end:number):RolloutSeam{
  const length=Math.min(SEAM_BYTES,end),bytes=readRolloutBytesSync(fd,end-length,length);
  if(bytes.length!==length)throw rolloutChanged();
  return{end,bytes};
}

export const rolloutSeamDigest=(seam:RolloutSeam)=>createHash('sha256').update(seam.bytes).digest('base64url');
export interface RolloutPosition {dev:number;ino:number;offset:number;exactDev?:string;exactIno?:string;birthtimeNs?:string;seam?:string}
export function rolloutPosition({dev,ino,birthtimeNs}:BigIntStats,seam:RolloutSeam):RolloutPosition{
  return{dev:Number(dev),ino:Number(ino),exactDev:dev.toString(),exactIno:ino.toString(),birthtimeNs:birthtimeNs.toString(),offset:seam.end,seam:rolloutSeamDigest(seam)};
}
const matchingNumber=(legacy:number,exact:string|undefined,actual:bigint,allowRounded=false)=>exact!==undefined?exact===actual.toString():
  (allowRounded||Number.isSafeInteger(legacy))&&legacy===Number(actual);
export function matchesRolloutPosition(saved:RolloutPosition,stat:BigIntStats,allowRoundedIno=false):boolean{
  return Number.isSafeInteger(saved.offset)&&saved.offset>=0&&BigInt(saved.offset)<=stat.size&&
    matchingNumber(saved.dev,saved.exactDev,stat.dev)&&matchingNumber(saved.ino,saved.exactIno,stat.ino,allowRoundedIno)&&
    (saved.birthtimeNs===undefined||saved.birthtimeNs===stat.birthtimeNs.toString());
}

export function currentRollout(file:string,snapshot:BigIntStats,append=false):BigIntStats{
  const current=statSync(file,{bigint:true});
  if(!sameRolloutVersion(snapshot,current)&&(!append||!sameRollout(snapshot,current)||current.size<=snapshot.size))throw rolloutChanged();
  return current;
}
export async function settleRollout(file:string,snapshot:BigIntStats,read:RolloutRead,seam:RolloutSeam):Promise<BigIntStats>{
  const current=currentRollout(file,snapshot,true);
  if(current.size!==snapshot.size){
    if(!await matchesRolloutSeam(read,seam))throw rolloutChanged();
    return currentRollout(file,current,true);
  }
  return current;
}

export function parseCodexRolloutRecord(bytes:Buffer):Record<string,any>|null|undefined{
  if(!isUtf8(bytes))throw invalidUtf8();
  const line=bytes.toString('utf8');if(!line.trim())return;
  try{const row=JSON.parse(line);return row&&typeof row==='object'&&!Array.isArray(row)?row:null;}catch{return null;}
}


export function rolloutRecordPrefix(head:Buffer):{type?:string;timestamp?:string;payload:{type?:string;name?:string;call_id?:string}}{
  const text=head.toString('utf8'),payload:Record<string,string>={},root:Record<string,string>={};
  let depth=0,payloadDepth=0;
  const endQuote=(start:number)=>{for(let i=start+1;i<text.length;i++){if(text[i]==='\\')i++;else if(text[i]==='"')return i;}return -1;};
  for(let i=0;i<text.length;i++){
    const char=text[i];
    if(char==='{'||char==='['){depth++;continue;}
    if(char==='}'||char===']'){if(depth===payloadDepth)payloadDepth=0;depth--;continue;}
    if(char!=='"')continue;
    const start=i;i=endQuote(start);if(i<0)break;
    const fields=depth===1?root:depth===payloadDepth&&depth>0?payload:undefined;
    if(!fields)continue;
    let next=i+1;while(next<text.length&&/\s/.test(text[next]!))next++;
    if(text[next++]!==':')continue;
    while(next<text.length&&/\s/.test(text[next]!))next++;
    let key:string;try{key=JSON.parse(text.slice(start,i+1));}catch{break;}
    if(fields===root&&key==='payload'&&text[next]==='{'){payloadDepth=2;continue;}
    if(text[next]!=='"')continue;
    i=endQuote(next);if(i<0)break;
    if(fields===root?key==='type'||key==='timestamp':key==='type'||key==='name'||key==='call_id'){
      try{fields[key]=JSON.parse(text.slice(next,i+1));}catch{break;}
    }
  }
  return{type:root.type,timestamp:root.timestamp,payload};
}


export type RolloutFrame<T=never>={start:number;end:number}&({kind:'line';bytes:Buffer}|{kind:'oversize';head:Buffer;nul:boolean;projection?:RolloutProjection|T|null}|{kind:'prefix'});
type AcceptFrame<T=never>=(frame:RolloutFrame<T>)=>void|false;
interface ProjectionReader<T> {
  readonly retainedBytes?:number;
  push(bytes:Buffer):void;
  finish():T|undefined;
  clone():ProjectionReader<T>;
}


function compressedRecords<T>(frames:RolloutFrames<T>,accept:AcceptFrame<T>){
  let stopped=false;
  return (bytes:Buffer)=>{
    if(!stopped)frames.push(bytes,frame=>{
      if(accept(frame)===false){stopped=true;return false;}
    });
  };
}

export async function scanZstdRollout<T>(file:string,stat:BigIntStats,read:RolloutRead,frames:RolloutFrames<T>,accept:AcceptFrame<T>,check?:()=>void):Promise<void>{
  currentZstdRollout(file,stat);
  await decodeZstdRollout(read,Number(stat.size),compressedRecords(frames,accept),check);
  currentZstdRollout(file,stat);
}


export class RolloutFrames<T=never> {
  offset:number;
  boundary:number;
  private parts:Buffer[]=[];
  private oversize?:{head:Buffer;nul:boolean;carry:Buffer;invalidUtf8:boolean;projection?:ProjectionReader<RolloutProjection|T>};
  constructor(start:number,private limit=ROLLOUT_LINE_BYTES,private skippingPrefix=false,
    private projectOversize:boolean|(()=>ProjectionReader<T>)=false){this.offset=this.boundary=start;}
  get partial():boolean{return this.skippingPrefix||this.offset!==this.boundary;}
  get retainedBytes():number{return this.skippingPrefix?0:this.oversize?
    this.oversize.head.length+(this.oversize.projection?.retainedBytes??0):this.offset-this.boundary;}
  clone():RolloutFrames<T>{
    const copy=new RolloutFrames(this.boundary,this.limit,this.skippingPrefix,this.projectOversize);
    copy.offset=this.offset;copy.parts=[...this.parts];
    copy.oversize=this.oversize&&{...this.oversize,projection:this.oversize.projection?.clone()};return copy;
  }
  push(bytes:Buffer,accept:AcceptFrame<T>):void{
    for(let from=0;from<bytes.length;){
      const next=bytes.indexOf(10,from),to=next<0?bytes.length:next;

      const part=bytes.subarray(from,to);
      const retain=next<0&&!this.skippingPrefix&&!this.oversize&&this.offset-this.boundary+part.length<=this.limit;
      this.add(retain?Buffer.from(part):part);this.offset+=to-from;
      if(next<0)return;
      this.offset++;
      if(this.finish(accept)===false)return;
      from=to+1;
    }
  }

  finish(accept:AcceptFrame<T>):void|false{
    const {boundary:start,offset:end,oversize}=this;
    const invalid=oversize&&(oversize.invalidUtf8||oversize.carry.length>0);

    if(invalid&&this.projectOversize!==true)throw invalidUtf8();
    const frame:RolloutFrame<T>=this.skippingPrefix?{kind:'prefix',start,end}:oversize?{kind:'oversize',start,end,head:oversize.head,nul:oversize.nul,
      ...(this.projectOversize?{projection:!invalid&&!oversize.nul?oversize.projection?.finish()??null:null}:{})}
      :{kind:'line',start,end,bytes:this.parts.length===1?this.parts[0]!:Buffer.concat(this.parts)};
    this.boundary=end;this.parts=[];this.oversize=undefined;this.skippingPrefix=false;
    return accept(frame);
  }
  private add(bytes:Buffer):void{
    if(!bytes.length||this.skippingPrefix)return;
    if(!this.oversize){
      this.parts.push(bytes);
      if(this.offset-this.boundary+bytes.length<=this.limit)return;
      const head=Buffer.allocUnsafe(Math.min(CHUNK,this.offset-this.boundary+bytes.length));
      let written=0;for(const part of this.parts){written+=part.copy(head,written,0,head.length-written);if(written===head.length)break;}
      const projection=typeof this.projectOversize==='function'?this.projectOversize():this.projectOversize?new RolloutProjectionReader():undefined;
      this.oversize={head,nul:false,carry:Buffer.alloc(0),invalidUtf8:false,projection};
      for(const part of this.parts)this.checkOversize(part);
      this.parts=[];
    }else this.checkOversize(bytes);
  }
  private checkOversize(bytes:Buffer):void{
    const state=this.oversize!;
    state.nul ||= bytes.includes(0);
    if(state.invalidUtf8)return;
    const window=state.carry.length?Buffer.concat([state.carry,bytes]):bytes;
    let lead=window.length-1;
    while(lead>=0&&lead>=window.length-3&&(window[lead]!&0xc0)===0x80)lead--;
    const code=window[lead]??0,expected=code>=0xc2&&code<=0xf4?(code<0xe0?2:code<0xf0?3:4):0;
    const end=expected>window.length-lead?lead:window.length;
    state.invalidUtf8=!isUtf8(window.subarray(0,end));state.carry=Buffer.from(window.subarray(end));
    if(!state.invalidUtf8&&!state.nul)state.projection?.push(bytes);
  }
}


export async function scanRollout<T>(read:RolloutRead,frames:RolloutFrames<T>,end:number,accept:AcceptFrame<T>,deadline=Infinity,firstBytes=CHUNK):Promise<number>{
  const start=frames.offset;let yieldedAt=start,yieldedTime=performance.now();
  let scratch:Buffer|undefined;
  let stopped=false;
  while(frames.offset<end){
    const length=Math.min(CHUNK,end-frames.offset,frames.offset===start?firstBytes:CHUNK);
    if(length===CHUNK&&end-frames.offset>CHUNK)scratch??=Buffer.allocUnsafe(CHUNK);
    const bytes=await read(frames.offset,length,scratch);
    if(bytes.length!==length)throw rolloutChanged();
    frames.push(bytes,frame=>{const result=accept(frame);stopped=result===false;return result;});
    if(stopped||performance.now()>=deadline)break;
    if(frames.offset-yieldedAt>=1024*1024||performance.now()-yieldedTime>=8){await yieldToIo();yieldedAt=frames.offset;yieldedTime=performance.now();}
  }
  return frames.offset-start;
}


export class ReverseRolloutFrames {
  private block?:{start:number;bytes:Buffer};
  private search:number;
  private rowEnd:number;
  private row?:{frames:RolloutFrames;end:number};
  constructor(private readonly floor:number,end:number,private discardPartial=false){
    this.search=end;
    this.rowEnd=end;
  }
  get done():boolean{return this.rowEnd===this.floor&&!this.row;}
  get retainedBytes():number{return (this.block?.bytes.length??0)+(this.row?.frames.retainedBytes??0);}

  async scan(read:RolloutRead,budget:{bytes:number;deadline:number},accept:AcceptFrame):Promise<void>{

    while(!this.done&&performance.now()<budget.deadline){
      if(this.row){
        if(budget.bytes<=0)return;
        const {frames,end}=this.row;
        let stopped=false;
        budget.bytes-=await scanRollout(read,frames,Math.min(end,frames.offset+budget.bytes),frame=>{
          stopped=accept(frame)===false;
        },budget.deadline);
        if(frames.offset===end)this.row=undefined;
        if(stopped||this.row)return;
        continue;
      }
      const {search}=this;
      if(!this.block||search<=this.block.start||search>this.block.start+this.block.bytes.length){
        if(budget.bytes<=0)return;
        const length=Math.min(CHUNK,budget.bytes,search-this.floor),start=search-length,bytes=await read(start,length);
        if(bytes.length!==length)throw rolloutChanged();
        this.block={start,bytes};
        budget.bytes-=length;
        if(performance.now()>=budget.deadline)return;
      }
      const {start,bytes}=this.block;
      const newline=search===this.rowEnd&&!this.discardPartial?search-2:search-1;
      const prior=newline>=start?bytes.lastIndexOf(10,newline-start):-1;

      if(prior<0&&start!==this.floor){this.search=start;continue;}
      const rowStart=start+prior+1,end=this.rowEnd;
      this.search=this.rowEnd=rowStart;
      if(this.discardPartial){this.discardPartial=false;continue;}
      if(end<=start+bytes.length){
        if(accept({kind:'line',start:rowStart,end,bytes:bytes.subarray(prior+1,end-start-1)})===false)return;
      }else this.row={frames:new RolloutFrames(rowStart,undefined,false,true),end};
    }
  }
}

export interface RolloutHeader {meta:Record<string,any>;end:number}
export const ROLLOUT_SCAN_BYTES=8*1024*1024,ROLLOUT_SCAN_MS=60;



const CACHE_BYTES=128*1024*1024;
interface RolloutEntry {owner:{delete(key:string):void};key:string;bytes:number;continueUntil:number}
const recent=new Set<RolloutEntry>();
let retainedBytes=0;
export const rolloutCacheUsage=()=>({entries:recent.size,estimatedBytes:retainedBytes,budgetBytes:CACHE_BYTES});

export class RolloutCache<V> {
  private readonly entries=new Map<string,RolloutEntry&{value:V}>();
  get(key:string):V|undefined{
    const entry=this.entries.get(key);if(!entry)return;
    this.entries.delete(key);this.entries.set(key,entry);
    recent.delete(entry);recent.add(entry);
    return entry.value;
  }
  delete(key:string):void{
    const entry=this.entries.get(key);if(!entry)return;
    this.entries.delete(key);
    recent.delete(entry);retainedBytes-=entry.bytes;
  }
  set(key:string,value:V,continuing=false,weight=0):void{
    this.delete(key);
    const now=performance.now();
    const entry={owner:this,key,value,bytes:2048+2*key.length+weight,continueUntil:continuing?now+300000:0};
    this.entries.set(key,entry);
    recent.add(entry);retainedBytes+=entry.bytes;
    if(this.entries.size>128)for(const old of this.entries.values()){
      if(old.continueUntil<=now)this.delete(old.key);
      if(this.entries.size<=128)break;
    }
    if(this.entries.size>256){this.delete(key);return;}
    if(retainedBytes<=CACHE_BYTES)return;

    for(const old of recent){
      if(old!==entry&&old.continueUntil<=now)old.owner.delete(old.key);
      if(retainedBytes<=CACHE_BYTES)return;
    }
    if(recent.size>1)this.delete(key);
  }
}

export const rolloutStartEvents:ReadonlySet<string>=new Set(['task_started','turn_started']);
export const rolloutEndEvents:ReadonlySet<string>=new Set(['task_complete','turn_complete','turn_aborted']);


export class RolloutTurnStart {
  private scan?:ReverseRolloutFrames;
  offset?:number;
  get retainedBytes():number{return this.scan?.retainedBytes??0;}
  constructor(private readonly floor:number,end:number,partial=false,private readonly turnId?:string){
    this.scan=new ReverseRolloutFrames(floor,end,partial);
  }
  async advance(read:RolloutRead,budget:{bytes:number;deadline:number},sessionId:string):Promise<void>{
    if(!this.scan)return;
    await this.scan.scan(read,budget,frame=>{
      const projected=frame.kind==='oversize'?frame.projection:undefined;
      const row=frame.kind==='line'?parseCodexRolloutRecord(frame.bytes):undefined;
      const type=row?.type??projected?.type;
      const event=row?.payload?.type??projected?.payloadType;
      const thread=frame.kind==='oversize'?projected?.eventThreadId:row?.payload?.thread_id;
      const turn=frame.kind==='oversize'?projected?.eventTurnId:row?.payload?.turn_id;
      if(type==='event_msg'&&(thread===undefined||thread===sessionId)
        &&!(row?.metadata?.compaction_output??projected?.compactionOutput)
        &&(event==='thread_rolled_back'||rolloutStartEvents.has(event)&&(this.turnId===undefined||turn===this.turnId))){
        this.offset=frame.start;return false;
      }
    });
    if(this.scan.done)this.offset??=this.floor;
    if(this.offset!==undefined)this.scan=undefined;
  }
}
export function rolloutMetadata(row:Record<string,any>|null,sessionId?:string):Record<string,any>|undefined{
  const meta=row?.payload;
  if(row?.type==='session_meta'&&typeof meta?.id==='string'&&meta.id&&(sessionId===undefined||meta.id===sessionId))return meta;
}
function headerAcceptor(sessionId:string|undefined,accept:(header:RolloutHeader)=>void):AcceptFrame{
  return frame=>{
    if(frame.kind!=='line')return false;
    const row=parseCodexRolloutRecord(frame.bytes);if(row===undefined)return;
    const meta=rolloutMetadata(row,sessionId);
    if(meta)accept({meta,end:frame.end});
    return false;
  };
}
function compressedHeader(sessionId:string|undefined,accept:(header:RolloutHeader)=>void):AcceptFrame{
  const read=headerAcceptor(sessionId,accept);
  return frame=>frame.end>ROLLOUT_HEADER_BYTES+1?false:read(frame);
}


export class PatrolZstdHeader {
  private matched=false;
  private scan:PatrolZstdRollout;
  constructor(private file:string,private snapshot:BigIntStats,sessionId:string){
    const accept=compressedHeader(sessionId,()=>{this.matched=true;});
    this.scan=new PatrolZstdRollout(Number(snapshot.size),compressedRecords(new RolloutFrames(0,ROLLOUT_HEADER_BYTES),accept));
  }
  get closed(){return this.scan.closed;}
  close(){this.scan.close();}

  async step(claim:(bytes:number)=>boolean):Promise<boolean|undefined>{
    const fd=await open(this.file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try{
      if(!sameRolloutVersion(this.snapshot,await fd.stat({bigint:true})))throw rolloutChanged();
      const done=await this.scan.step(rolloutReads(fd,'sessionHistory'),claim);
      currentZstdRollout(this.file,this.snapshot);
      if(done)return this.matched;
    }finally{await fd.close();}
  }
}

export async function rolloutHeader(read:RolloutRead,size:number,sessionId?:string,deadline=Infinity):Promise<RolloutHeader|undefined>{
  return(await observeRolloutHeader(read,size,sessionId,deadline)).header;
}
export async function observeRolloutHeader(read:RolloutRead,size:number,sessionId?:string,deadline=Infinity,firstBytes?:number):Promise<{header?:RolloutHeader;pending:boolean}>{
  let header:RolloutHeader|undefined;
  const frames=new RolloutFrames(0,ROLLOUT_HEADER_BYTES);
  await scanRollout(read,frames,Math.min(size,ROLLOUT_HEADER_BYTES+1),headerAcceptor(sessionId,value=>{header=value;}),deadline,firstBytes);
  return{header,pending:!header&&size<=ROLLOUT_HEADER_BYTES&&(size===0||frames.partial&&frames.offset===size)};
}


export function observeRolloutHeaderSync(read:(start:number,length:number)=>Buffer,size:number,sessionId?:string,
  frames=new RolloutFrames(0,ROLLOUT_HEADER_BYTES),firstBytes=CHUNK):{header?:RolloutHeader;pending:boolean}{
  let header:RolloutHeader|undefined;
  const accept=headerAcceptor(sessionId,value=>{header=value;});
  const end=Math.min(size,ROLLOUT_HEADER_BYTES+1);
  let stopped=false;
  while(!stopped&&frames.offset<end){
    const length=Math.min(CHUNK,end-frames.offset,frames.offset===0?firstBytes:CHUNK),bytes=read(frames.offset,length);
    if(bytes.length!==length)throw rolloutChanged();
    frames.push(bytes,frame=>{const result=accept(frame);stopped=result===false;return result;});
  }
  return{header,pending:!header&&size<=ROLLOUT_HEADER_BYTES&&(size===0||frames.partial&&frames.offset===size)};
}

export function withRolloutSync<T>(file:unknown,sessionId:string,work:(fd:number,snapshot:BigIntStats,header:RolloutHeader,seam:RolloutSeam)=>T,
  {allowAppend=false}:{allowAppend?:boolean}={}):T|undefined{
  if(typeof file!=='string'||!file||!sessionId)return;
  for(let attempt=0;attempt<2;attempt++){
    let fd:number|undefined;
    try{
      fd=openSync(file,'r');const snapshot=fstatSync(fd,{bigint:true}),size=Number(snapshot.size);
      if(!snapshot.isFile()||!Number.isSafeInteger(size))return;
      const seam=readRolloutSeamSync(fd,size);
      const {header,pending}=observeRolloutHeaderSync((start,length)=>readRolloutBytesSync(fd!,start,length),size,sessionId,undefined,ROLLOUT_HEADER_PROBE);
      if(!header){if(pending)continue;return;}
      const result=work(fd,snapshot,header,seam),current=currentRollout(file,snapshot,allowAppend);
      if(current.size!==snapshot.size){
        if(!readRolloutSeamSync(fd,size).bytes.equals(seam.bytes))throw rolloutChanged();
        currentRollout(file,current,true);
      }
      return result;
    }catch(error){
      if(!(error instanceof BridgeError)||error.code!=='history_changed')return;
    }finally{if(fd!==undefined)closeSync(fd);}
  }
}


export async function readCodexRolloutHeader(file:string,sessionId?:string,deadline=Infinity,hook=false):Promise<RolloutHeader|undefined>{
  const generation=hook?hookGeneration:undefined;
  const first=await readRolloutHeader(file,sessionId,deadline,generation);if(!first.pending)return first.header;
  const until=Math.min(deadline,performance.now()+250);if(performance.now()>=until)return;
  return(await settleFileRead(()=>readRolloutHeader(file,sessionId,until,generation),value=>value.pending,until)).header;
}

async function readRolloutHeader(file:string,sessionId:string|undefined,deadline:number,generation:number|undefined):Promise<{header?:RolloutHeader;pending:boolean}>{
  const borrowed=borrowHookFile(file,generation===hookGeneration);
  const fd=borrowed?.handle??await open(file,'r').catch(()=>undefined);if(!fd)return{pending:false};
  let retained=false;
  try{
    const snapshot=borrowed?.stat??await fd.stat({bigint:true}),size=Number(snapshot.size);
    if(!snapshot.isFile()||!Number.isSafeInteger(size))return{pending:false};
    const read=rolloutReads(fd);
    if(zstdRolloutPath(file)){
      let header:RolloutHeader|undefined;
      const accept=compressedHeader(sessionId,value=>{header=value;});
      await scanZstdRollout(file,snapshot,read,new RolloutFrames(0,ROLLOUT_HEADER_BYTES),accept,()=>{
        if(performance.now()>=deadline)throw new BridgeError('timeout','读取原生历史首条身份超时。');
      });
      return{header,pending:false};
    }
    let observation=await observeRolloutHeader(read,size,sessionId,deadline,borrowed?.headerEnd??ROLLOUT_HEADER_PROBE);
    const current=currentRollout(file,snapshot,true);
    if(observation.header&&current.size!==snapshot.size){

      const latestSize=Number(current.size),seam=await readRolloutSeam(read,latestSize);
      observation=await observeRolloutHeader(read,latestSize,sessionId,deadline,observation.header.end);
      await settleRollout(file,current,read,seam);
    }
    if(generation===hookGeneration&&process.platform==='win32'&&!borrowed&&observation.header&&file.endsWith('.jsonl'))
      retained=retainHookFile(file,fd,snapshot,observation.header.end);
    return observation;
  }catch(error){return{pending:error instanceof BridgeError&&error.code==='history_changed'};}
  finally{if(borrowed)borrowed.release();else if(!retained)await fd.close();}
}
