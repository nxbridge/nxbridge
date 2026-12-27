import type {BigIntStats} from 'node:fs';
import {codexBridgeNamespace,codexBridgeTool} from '../../shared/codex-tool-name.js';
import {zstdRolloutPath} from '../history-layout.js';
import type {RoomReceiptToken} from '../host-contract.js';
import {HISTORY_IMAGE_BYTES,HISTORY_LINE_BYTES,imageOutputProjection,type ImageOutputRecord} from './codex-history-projection.js';
import {currentZstdRollout,openRolloutSync,RolloutCache,ROLLOUT_HEADER_BYTES,rolloutMetadata,scanZstdRollout,type RolloutFrame,currentRollout,matchesRolloutPosition,matchesRolloutSeam,observeRolloutHeader,parseCodexRolloutRecord,readRolloutSeam,rolloutChanged,rolloutPosition,rolloutReads,rolloutRecordPrefix,rolloutSeamDigest,RolloutFrames,sameRollout,sameRolloutVersion,scanRollout,settleRollout,type RolloutPosition,type RolloutRead,type RolloutSeam} from './codex-rollout.js';

export interface CodexToolReceipt {messageId:string;roomReceipt?:RoomReceiptToken}
export interface HistoryReceipt extends CodexToolReceipt {turnId:string;itemId:string;callId:string}
export type HistoryCursor=RolloutPosition;
export interface HistoryEvidence {status:'supported'|'unsupported'|'unavailable';receipts:HistoryReceipt[];calls:string[];complete?:boolean;pending?:true;scanning?:true;reason?:string;cursor?:HistoryCursor;bytesRead?:number;checkpoint?:HistoryCheckpoint}
type ReadTool='receive_messages'|'read_messages';
interface Call {count:number;receive:boolean;turnId:string;tool?:ReadTool}
interface Output {count:number;ids:string[];itemId:string;afterCall:boolean;roomReceipts?:CodexToolReceipt[];orderedReceipts?:CodexToolReceipt[]}
export interface HistoryCheckpoint {cursor:HistoryCursor;turnId:string;calls:[string,Call][];outputs:[string,Output][]}
interface ReadOptions {cursor?:HistoryCursor;tail?:boolean;since?:number;receiptSuffix?:true;checkpoint?:boolean;resume?:HistoryCheckpoint}
interface HistorySeek {before:number;headerEnd:number;suffix:Buffer;since:number}
interface HistoryTurns {floor?:number;starts:number[];calls:Map<string,number>;outputs:Map<string,number>}
interface ObservedHistory {evidence:HistoryEvidence;outputEnds?:ReadonlyMap<string,number>;archive?:true;turns?:HistoryTurns;ordinary?:ReadonlyMap<string,boolean>}
interface HistoryRead extends ObservedHistory {stat?:BigIntStats}
interface Cache {
  stat:BigIntStats;frames:RolloutFrames<ImageOutputRecord>;invalid:boolean;damaged?:true;turnId:string;calls:Map<string,Call>;outputs:Map<string,Output>;
  seek?:HistorySeek;seam?:RolloutSeam;result?:ObservedHistory;outputEnds?:Map<string,number>;origin?:HistoryCursor;
  turns?:HistoryTurns;ordinary?:Map<string,boolean>;suffixCalls?:Map<string,number>;
}
const READ_BYTES=8*1024*1024,READ_MS=75;
const historyFrames=(offset:number,skip=false)=>new RolloutFrames(offset,HISTORY_LINE_BYTES,skip,imageOutputProjection);
const SEEK_CHUNK=256*1024,SEEK_SUFFIX=16*1024;
const CATCH_UP_BATCHES=4,CATCH_UP_MS=1500;
const caches=new RolloutCache<Cache>(),pending=new Map<string,{stat:BigIntStats;query:string;work:Promise<ObservedHistory>}>();
const receiptSuffixBytes=READ_BYTES/2;
const staleCursor=():HistoryEvidence=>({status:'unavailable',receipts:[],calls:[],complete:false,reason:'持久历史已轮换、截断或无法确认旧游标的文件编号，旧游标不能证明提交结果'});
const unreadable=(error:unknown):HistoryEvidence=>({status:'unavailable',receipts:[],calls:[],reason:'原生持久历史不可读取：'+(error as NodeJS.ErrnoException).code,
  ...((error as NodeJS.ErrnoException).code==='history_changed'?{pending:true as const}:{})});


async function seekSince(read:RolloutRead,cache:Cache,started:number):Promise<number>{
  const seek=cache.seek!;
  let bytesRead=0;
  while(seek.before>seek.headerEnd&&bytesRead<READ_BYTES&&performance.now()-started<READ_MS){
    const right=seek.before,left=Math.max(seek.headerEnd,right-Math.min(READ_BYTES-bytesRead,SEEK_CHUNK));
    const bytes=await read(left,right-left);
    if(bytes.length!==right-left)throw rolloutChanged();
    bytesRead+=bytes.length;
    const window=seek.suffix.length?Buffer.concat([bytes,seek.suffix]):bytes;
    let end=window.lastIndexOf(10);
    while(end>=0){
      const previous=end?window.lastIndexOf(10,end-1):-1,line=previous+1;
      if(previous<0&&left!==seek.headerEnd)break;
      if(line<bytes.length&&end-line<=SEEK_SUFFIX){
        const text=window.subarray(line,end);
        if(text.includes('task_started')||text.includes('turn_started')){
          const row=parseCodexRolloutRecord(text);

          if(row?.type==='event_msg'&&['task_started','turn_started'].includes(row.payload?.type)&&Date.parse(row.timestamp)<seek.since){
            cache.turns!.floor=Date.parse(row.timestamp);
            cache.frames=historyFrames(left+line);delete cache.seek;return bytesRead;
          }
        }
      }
      end=previous;
    }
    seek.before=left;seek.suffix=Buffer.from(window.subarray(0,SEEK_SUFFIX));
  }
  if(seek.before===seek.headerEnd){cache.frames=historyFrames(seek.headerEnd);delete cache.seek;}
  return bytesRead;
}

function irrelevantLargeLine(head:Buffer,cache:Cache):boolean{
  const {type,payload}=rolloutRecordPrefix(head);
  if(type!=='response_item')return type!==undefined;
  if(!payload.type||payload.call_id?.startsWith('nxbridge-'))return false;
  if(payload.type==='function_call')return !!payload.name&&!codexMessageReadTool(payload.name,'nxbridge');
  if(payload.type==='function_call_output')return !!payload.call_id&&(cache.calls.get(payload.call_id)?.receive===false||cache.ordinary?.get(payload.call_id)===true);
  return true;
}
export function codexMessageReadTool(name:unknown,namespace:unknown):ReadTool|undefined{
  const tool=codexBridgeTool(name,namespace);
  if(tool==='receive_messages'||tool==='read_messages')return tool;
}

export function matchesCodexReadOutput(item:{name?:unknown;namespace?:unknown},expected?:ReadTool):boolean{
  const namespace=item.namespace===undefined?'claude':item.namespace;
  if(item.name===undefined)return codexBridgeNamespace(namespace);
  const tool=codexMessageReadTool(item.name,namespace);
  return !!tool&&(!expected||expected===tool);
}

export function codexOutputReceiptIds(output:unknown):string[]{
  const value=output as {messages?:unknown;notices?:unknown}|undefined;
  const ids:string[]=[];
  for(const message of Array.isArray(value?.messages)?value.messages:[])
    if(typeof message?.message_id==='string'&&message.message_id)ids.push(message.message_id);
  for(const notice of Array.isArray(value?.notices)?value.notices:[])
    if(typeof notice?.notice_id==='string'&&notice.notice_id)ids.push(notice.notice_id);
  return ids;
}

export function codexToolOutputReceiptIds(output:unknown,skipPlainText=false):string[]{
  return codexToolOutputReceipts(output,skipPlainText).map(receipt=>receipt.messageId);
}
export function codexReceiptKey({messageId,roomReceipt}:CodexToolReceipt):string{
  return JSON.stringify([messageId,roomReceipt?.id,roomReceipt?.anchor]);
}
export function codexToolOutputReceipts(output:unknown,skipPlainText=false):CodexToolReceipt[]{
  if(typeof output==='string'){

    if(skipPlainText&&!/^\s*(?:\{|\[|")/.test(output))return[];
    try{return codexToolOutputReceipts(JSON.parse(output),skipPlainText);}catch{return[];}
  }
  if(Array.isArray(output))return output.filter(item=>item?.type==='text'||item?.type==='input_text').flatMap(item=>codexToolOutputReceipts(item.text,skipPlainText));
  if(!output||typeof output!=='object')return[];
  const value=output as any;
  if(Array.isArray(value.messages)||Array.isArray(value.notices)){
    const token=value.room_receipt,roomReceipt=typeof token?.id==='string'&&typeof token?.anchor==='string'?{id:token.id,anchor:token.anchor}:undefined;
    const messages=codexOutputReceiptIds({messages:value.messages}).map(messageId=>({messageId,...(roomReceipt?{roomReceipt}:{})}));
    return [...messages,...codexOutputReceiptIds({notices:value.notices}).map(messageId=>({messageId,...(roomReceipt?{roomReceipt}:{})}))];
  }
  return Array.isArray(value.content)?value.content.filter((item:any)=>item?.type==='text').flatMap((item:any)=>codexToolOutputReceipts(item.text,skipPlainText)):[];
}
function damagedLine(cache:Cache):void{
  cache.damaged=true;cache.turnId='persisted-history';

  for(const [id,call] of cache.calls)if(call.receive&&!cache.outputs.has(id))cache.calls.set(id,{...call,receive:false});
}
function accept(cache:Cache,frame:Extract<RolloutFrame,{kind:'line'}>,archive=false):void{
  const line=frame.bytes;
  const row=parseCodexRolloutRecord(line);if(row===undefined)return;
  if(row===null){damagedLine(cache);return;}

  if(row.type==='session_meta')return;
  if(row.type==='event_msg'&&['task_started','turn_started'].includes(row.payload?.type)){
    if(typeof row.payload.turn_id==='string')cache.turnId=row.payload.turn_id;

    if(archive||line.length<=SEEK_SUFFIX)cache.turns?.starts.push(Date.parse(row.timestamp));
  }
  if(row.type==='response_item')acceptItem(cache,row.payload,frame);
}
function acceptItem(cache:Cache,item:Record<string,any>,frame:RolloutFrame<ImageOutputRecord>):void{
  if(!item||typeof item!=='object'){cache.invalid=true;return;}
  if(item.type!=='function_call'&&item.type!=='function_call_output'||typeof item.call_id!=='string'||!item.call_id)return;
  const {ordinary,turns}=cache,callId=item.call_id,oldCall=cache.calls.get(callId);
  const tool=item.type==='function_call'?codexMessageReadTool(item.name,item.namespace):undefined;
  if(ordinary&&!oldCall&&!tool&&!callId.startsWith('nxbridge-')){


    if(item.type==='function_call')ordinary.set(callId,true);
    else if(!ordinary.has(callId))ordinary.set(callId,false);
    return;
  }
  if(item.type==='function_call'){
    turns?.calls.set(callId,turns.starts.length);
    const count=(oldCall?.count??(ordinary?.has(callId)?1:0))+1;
    cache.suffixCalls?.set(callId,frame.start);
    cache.calls.set(callId,{count,receive:tool!==undefined,turnId:cache.turnId,...(tool?{tool}:{})});
    return;
  }
  turns?.outputs.set(callId,turns.starts.length);
  const old=cache.outputs.get(callId),call=oldCall;
  const projected=frame.kind==='oversize';
  const valid=(!projected||call?.receive)&&matchesCodexReadOutput(item,call?.tool);
  const receipts=valid?codexToolOutputReceipts(item.output,call?.count===1&&!call.receive&&!old):[];
  cache.outputs.set(item.call_id,{count:(old?.count??0)+1,afterCall:cache.calls.has(item.call_id),itemId:typeof item.id==='string'?item.id:item.call_id,
    ids:receipts.map(receipt=>receipt.messageId),...(receipts.some(receipt=>receipt.roomReceipt)?{orderedReceipts:receipts}:{})});
  if(receipts.length&&call?.receive)cache.outputEnds?.set(item.call_id,frame.end);

  if(projected)cache.suffixCalls?.delete(callId);
}
function outputReceipts(output:Output):CodexToolReceipt[]{
  if(output.orderedReceipts)return output.orderedReceipts;

  const tokens=new Map(output.roomReceipts?.map(receipt=>[receipt.messageId,receipt.roomReceipt]));
  return output.ids.map(messageId=>{
    const roomReceipt=tokens.get(messageId);
    return{messageId,...(roomReceipt?{roomReceipt}:{})};
  });
}
function acceptFrame(cache:Cache,frame:RolloutFrame<ImageOutputRecord>,archive=false):void{
  if(frame.kind==='line')accept(cache,frame,archive);
  else if(frame.kind==='oversize'){
    if(frame.nul)damagedLine(cache);
    else if(frame.projection&&'payload' in frame.projection)acceptItem(cache,frame.projection.payload,frame);
    else if(!irrelevantLargeLine(frame.head,cache))cache.invalid=true;
  }
}
function verifiedReceipts(cache:Cache):HistoryReceipt[]{
  const receipts:HistoryReceipt[]=[];
  const floor=Number(cache.stat.size)-receiptSuffixBytes;
  for(const [callId,value] of cache.outputs){
    const call=cache.calls.get(callId);if(!call?.receive||call.count!==1||value.count!==1||!value.afterCall)continue;
    if(cache.suffixCalls&&((cache.suffixCalls.get(callId)??floor)<floor||(cache.outputEnds?.get(callId)??0)<=floor))continue;
    for(const receipt of outputReceipts(value))receipts.push({...receipt,callId,turnId:call.turnId,itemId:value.itemId});
  }
  return receipts;
}


const archives=new RolloutCache<{stat:BigIntStats;result:ObservedHistory}>();
function historySince(result:ObservedHistory,since?:number):ObservedHistory{
  const {turns,evidence}=result;
  if(!turns||since===undefined)return result;
  const start=turns.starts.findLastIndex(time=>time<since)+1;
  if(!start)return result;
  return {...result,evidence:{...evidence,
    receipts:evidence.receipts.filter(value=>(turns.calls.get(value.callId)??0)>=start),
    calls:evidence.calls.filter(id=>(turns.calls.get(id)??0)>=start||(turns.outputs.get(id)??0)>=start)}};
}
async function readArchive(file:string,sessionId:string,key:string,fd:number,stat:BigIntStats):Promise<ObservedHistory>{
  const cached=archives.get(key);
  if(cached&&sameRolloutVersion(cached.stat,stat)){
    currentZstdRollout(file,stat);
    return {...cached.result,evidence:{...cached.result.evidence,bytesRead:0}};
  }
  const frames=historyFrames(0);
  const turns:HistoryTurns={starts:[],calls:new Map(),outputs:new Map()};
  const cache:Cache={stat,frames,invalid:false,turnId:'persisted-history',calls:new Map(),outputs:new Map(),ordinary:new Map(),turns};
  let verified=false,result:ObservedHistory;
  try{
    await scanZstdRollout(file,stat,rolloutReads(fd,'codexHistory'),frames,frame=>{
      if(!verified){
        if(frame.kind!=='line'||frame.end>ROLLOUT_HEADER_BYTES+1)return false;
        const row=parseCodexRolloutRecord(frame.bytes);if(row===undefined)return;
        if(!rolloutMetadata(row,sessionId))return false;
        verified=true;return;
      }
      acceptFrame(cache,frame,true);
    });
    if(!verified||cache.invalid)result={evidence:{status:'unsupported',receipts:[],calls:[],complete:false,reason:'压缩历史首条身份或回执格式无法核验'}};
    else result={archive:true,turns,evidence:{status:'supported',receipts:verifiedReceipts(cache),calls:[...new Set([...cache.calls.keys(),...cache.outputs.keys()])],
      bytesRead:frames.offset,complete:!cache.damaged&&!frames.partial,
      ...(cache.damaged||frames.partial?{reason:'压缩历史包含损坏或未完成的记录，无法据此证明消息未提交'}:{})}};
  }catch(error){
    if(!/^(?:history_invalid_zstd|history_invalid_utf8|ZSTD_error_)/.test((error as NodeJS.ErrnoException).code??''))throw error;
    currentZstdRollout(file,stat);
    result={evidence:unreadable(error)};
  }
  archives.set(key,{stat,result},false,turns.starts.length*8+result.evidence.receipts.length*256+result.evidence.calls.length*192);
  return result;
}

export async function readCodexHistory(filename:unknown,sessionId:string,options:ReadOptions={}):Promise<HistoryEvidence>{
  return(await readHistory(filename,sessionId,options)).evidence;
}
async function readHistory(filename:unknown,sessionId:string,options:ReadOptions):Promise<HistoryRead>{
  if(typeof filename!=='string'||!filename)return{evidence:{status:'unavailable',receipts:[],calls:[],reason:'官方线程没有提供可读取的持久历史路径'}};
  let opened:ReturnType<typeof openRolloutSync>;
  try{opened=openRolloutSync(filename,true);}catch(error){return{evidence:unreadable(error)};}
  const {fd,file,stat,release}=opened;
  const compressed=zstdRolloutPath(file);
  if(compressed&&(options.cursor||options.resume||options.tail||options.receiptSuffix)){
    release();
    return{evidence:options.cursor||options.resume?staleCursor():{status:'unavailable',receipts:[],calls:[],complete:false,reason:'压缩历史没有可追加的尾部游标'}};
  }

  if(options.resume&&options.resume.cursor.seam===undefined)options={...options,resume:undefined};
  const cursor=options.cursor??options.resume?.cursor;
  if(cursor&&!matchesRolloutPosition(cursor,stat)){
    release();return{evidence:staleCursor()};
  }
  const mode=compressed?'archive':options.checkpoint?'repair':options.cursor?'cursor':options.since!==undefined?'since':options.receiptSuffix?'receipt-suffix':options.tail?'tail':'full';
  const key=JSON.stringify([file,sessionId,mode]),query=compressed?'':JSON.stringify([cursor,options.since]);
  const running=pending.get(key);
  if(running){
    release();
    if(running.query===query&&sameRolloutVersion(running.stat,stat))return{...historySince(await running.work,options.since),stat};
    await running.work;
    return readHistory(filename,sessionId,options);
  }
  const work=read(file,sessionId,key,options,fd,stat).finally(()=>{pending.delete(key);release();});pending.set(key,{stat,query,work});
  return{...historySince(await work,options.since),stat};
}


export async function catchUpCodexHistory(filename:unknown,sessionId:string,since:number):Promise<HistoryEvidence>{
  const started=performance.now(),options={since};
  let scan=await readHistory(filename,sessionId,options);
  if(scan.archive||scan.evidence.status!=='supported'||scan.evidence.complete||performance.now()-started>=CATCH_UP_MS)return scan.evidence;
  for(let batch=1;batch<CATCH_UP_BATCHES&&performance.now()-started<CATCH_UP_MS&&scan.evidence.status==='supported'&&!scan.evidence.complete&&scan.evidence.bytesRead;batch++)
    scan=await readHistory(filename,sessionId,options);
  const result=scan.evidence;
  if(result.status!=='supported'||result.complete||!scan.stat||performance.now()-started>=CATCH_UP_MS)return result;
  const tail={receiptSuffix:true as const};
  let suffix=await readHistory(filename,sessionId,tail);
  for(let batch=1;batch<CATCH_UP_BATCHES&&suffix.evidence.scanning&&performance.now()-started<CATCH_UP_MS;batch++)
    suffix=await readHistory(filename,sessionId,tail);
  if(suffix.evidence.scanning||!suffix.evidence.receipts.length||!suffix.stat||!sameRolloutVersion(scan.stat,suffix.stat))return result;

  const seen=new Set(result.calls);
  const boundary=result.cursor?.offset??0;
  const receipts=suffix.evidence.receipts.filter(receipt=>!seen.has(receipt.callId)&&!scan.ordinary?.has(receipt.callId)&&(suffix.outputEnds?.get(receipt.callId)??0)>boundary);
  if(receipts.length)return{...result,receipts:[...result.receipts,...receipts]};
  return result;
}

async function read(filename:string,sessionId:string,key:string,options:ReadOptions,fd:number,stat:BigIntStats):Promise<ObservedHistory>{
  try{
    const size=Number(stat.size),read=rolloutReads(fd,'codexHistory');let cache=caches.get(key);
    if(!stat.isFile()||!Number.isSafeInteger(size))return{evidence:staleCursor()};
    if(zstdRolloutPath(filename))return await readArchive(filename,sessionId,key,fd,stat);
    const cursor=options.cursor??options.resume?.cursor;
    if(cache&&options.cursor&&(cache.origin?.offset!==options.cursor.offset||cache.origin?.seam!==options.cursor.seam))cache=undefined;

    if(cache?.turns?.floor!==undefined&&!(cache.turns.floor<options.since!))cache=undefined;

    if(cache?.turns&&(cache.damaged||cache.invalid)&&cache.turns.starts.findLastIndex(time=>time<options.since!)>=(cache.turns.floor===undefined?0:1))cache=undefined;
    if(cache?.seek)cache.seek.since=Math.min(cache.seek.since,options.since!);
    const unchanged=cache&&sameRolloutVersion(cache.stat,stat);
    if(unchanged&&cache!.frames.offset>=size&&cache!.result){
      currentRollout(filename,stat);return{...cache!.result,evidence:{...cache!.result.evidence,bytesRead:0}};
    }
    if(cache&&!unchanged&&(!sameRollout(cache.stat,stat)||stat.size<=cache.stat.size||!cache.seam||
      (options.receiptSuffix&&cache.frames.offset<size-receiptSuffixBytes)||!await matchesRolloutSeam(read,cache.seam))){
      caches.delete(key);cache=undefined;
    }
    const snapshotSeam=cache?.seam?.end===size?cache.seam:await readRolloutSeam(read,size);
    if(!cache){
      const observation=await observeRolloutHeader(read,size,sessionId),{header}=observation;
      if(!header)return{evidence:{status:observation.pending?'unavailable':'unsupported',receipts:[],calls:[],complete:false,...(observation.pending?{pending:true as const}:{}),
        reason:observation.pending?'原生持久历史首条身份尚未完整写入，这次不能作为回执证明':'持久历史首条身份不完整或与目标不符'}};
      let offset=header.end,skip=false;
      if(cursor){
        if(cursor.offset<header.end||(await read(cursor.offset-1,1))[0]!==10||cursor.seam!==undefined&&cursor.seam!==rolloutSeamDigest(await readRolloutSeam(read,cursor.offset)))return{evidence:staleCursor()};
        offset=cursor.offset;
      }else if(options.receiptSuffix){

        offset=Math.max(header.end,size-receiptSuffixBytes-HISTORY_IMAGE_BYTES-SEEK_SUFFIX-2);
        skip=(await read(offset-1,1))[0]!==10;
      }else if(options.tail){
        const start=Math.max(header.end,size-65536),tail=await read(start,size-start),last=tail.lastIndexOf(10);
        if(last<0&&start!==header.end)return{evidence:{status:'unavailable',receipts:[],calls:[],complete:false,reason:'持久历史尾部尚无可核验的完整行边界'}};
        offset=start+last+1;
      }
      cache={stat,frames:historyFrames(offset,skip),invalid:false,turnId:options.resume?.turnId??'persisted-history',calls:new Map(options.resume?.calls),outputs:new Map(options.resume?.outputs)};

      if(!options.checkpoint&&!options.resume)cache.ordinary=new Map();
      if(options.cursor)cache.origin={...options.cursor};
      if(options.receiptSuffix){cache.outputEnds=new Map();cache.suffixCalls=new Map();}
      if(options.since!==undefined&&!cursor){
        cache.turns={starts:[],calls:new Map(),outputs:new Map()};
        cache.seek={before:size,headerEnd:header.end,suffix:Buffer.alloc(0),since:options.since};
      }
    }else if(cursor?.seam!==undefined&&cursor.seam!==rolloutSeamDigest(await readRolloutSeam(read,cursor.offset)))return{evidence:staleCursor()};
    const active=cache,started=performance.now(),seekBytes=active.seek?await seekSince(read,active,started):0;
    const {frames}=active,before=frames.offset;
    if(!active.seek&&seekBytes<READ_BYTES&&(seekBytes===0||performance.now()-started<READ_MS)){
      await scanRollout(read,frames,Math.min(size,before+READ_BYTES-seekBytes),frame=>acceptFrame(active,frame),started+READ_MS);
    }
    const saved=options.receiptSuffix||active.seek?undefined:frames.boundary===size?snapshotSeam:await readRolloutSeam(read,frames.boundary);
    cache.seam=active.seek||frames.offset===size?snapshotSeam:await readRolloutSeam(read,frames.offset);
    const current=await settleRollout(filename,stat,read,snapshotSeam);
    cache.stat=stat;
    const receipts=cache.invalid?[]:verifiedReceipts(cache);

    const weight=frames.retainedBytes+(cache.seek?.suffix.length??0)+(cache.ordinary?.size??0)*96+
      (cache.turns?.starts.length??0)*8+(cache.calls.size+cache.outputs.size+receipts.length)*256;
    caches.set(key,cache,!!cache.seek||frames.offset<size,weight);
    if(cache.seek)return cache.result={evidence:{status:'supported',receipts:[],calls:[],complete:false,bytesRead:seekBytes,
      ...(seekBytes?{scanning:true as const}:{})}};
    const extra={complete:!cache.damaged&&!options.receiptSuffix&&frames.offset>=size&&current.size===stat.size&&!frames.partial,
      cursor:saved?rolloutPosition(stat,saved):undefined,bytesRead:seekBytes+frames.offset-before};
    if(cache.invalid)return cache.result={evidence:{status:'unsupported',receipts:[],calls:[],...extra,complete:false,reason:'原生持久历史格式、行大小或目标线程无法完整核验'}};

    return cache.result={turns:cache.turns,ordinary:cache.ordinary,evidence:{status:'supported',receipts,calls:[...new Set([...cache.calls.keys(),...cache.outputs.keys()])],...extra,
      ...(!cache.damaged&&frames.offset<size&&extra.bytesRead?{scanning:true as const}:
        !cache.damaged&&(frames.partial||current.size!==stat.size)?{pending:true as const}:{}),
      ...(cache.damaged?{reason:'原生持久历史有损坏行，无法据此证明消息未提交'}:options.checkpoint&&extra.cursor&&!extra.complete?{checkpoint:{cursor:extra.cursor,turnId:cache.turnId,calls:[...cache.calls],outputs:[...cache.outputs]}}:{})},
      outputEnds:cache.outputEnds?new Map(cache.outputEnds):undefined};
  }catch(error){caches.delete(key);return{evidence:unreadable(error)};}
}
