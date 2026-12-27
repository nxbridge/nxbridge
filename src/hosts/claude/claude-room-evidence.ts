import {createHash} from 'node:crypto';
import {lstat,open,realpath,stat as pathStat,type FileHandle} from 'node:fs/promises';
import type {BigIntStats} from 'node:fs';
import path from 'node:path';
import {ProjectedJsonLines} from '../../shared/projected-json-lines.js';
import {ClaudeRoomRecordProjection,type ProjectedClaudeRoomRow} from './claude-room-record.js';

const CHUNK_BYTES=256*1024;
const SCAN_BYTES=4*1024*1024;
const RECORD_BYTES=1024*1024;
const MAX_QUEUED=64;
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const HASH=/^[0-9a-f]{64}$/;
const fingerprint=(value:string)=>createHash('sha256').update(value).digest('hex');
const peerOrigin=(value:any)=>value?.kind==='peer'||value?.kind==='peer-send-message';
const uuid=(value:unknown):value is string=>typeof value==='string'&&UUID.test(value);
const contentBlocks=(value:unknown):string[]=>typeof value==='string'?[value]:Array.isArray(value)?
  value.flatMap(block=>block?.type==='text'&&typeof block.text==='string'?[block.text]:[]):[];
const TOOL_HOST_TAIL=/(?:^|\r?\n\r?\n)<system-reminder>\r?\n<total_tokens>\d+ tokens left<\/total_tokens>\r?\n<\/system-reminder>$/;

function beforeToolBlock(text:string,start:number):number|undefined{
  if(start===0)return 0;
  if(start>=4&&text.slice(start-4,start)==='\r\n\r\n')return start-4;
  if(start>=2&&text.slice(start-2,start)==='\n\n')return start-2;
}

function receiptSampler(pending:readonly QueuedReceipt[]):(text:string,tool:boolean,hashes:Set<string>)=>void{
  const expected=new Map<number,Set<string>>();
  for(const {renderedLength,rendered} of pending){
    let values=expected.get(renderedLength);
    if(!values)expected.set(renderedLength,values=new Set());
    values.add(rendered);
  }

  return(text,tool,hashes)=>{
      if(!text.includes('<cross-session-message'))return;
      if(!tool){
        if(!expected.has(text.length))return;
        const hash=fingerprint(text);if(expected.get(text.length)?.has(hash))hashes.add(hash);
        return;
      }
      const tail=text.trimEnd();
      const hostTail=TOOL_HOST_TAIL.exec(tail);
      let end=tail.length;
      for(let checked=0;end>0&&checked<MAX_QUEUED;checked++){
        let remaining:number|undefined;
        for(const [length,values] of expected){
          const start=end-length;
          if(start<0||!tail.startsWith('<system-reminder>',start))continue;
          const before=beforeToolBlock(tail,start);
          if(before===undefined)continue;
          const hash=fingerprint(tail.slice(start,end));
          if(!values.has(hash))continue;
          hashes.add(hash);
          remaining=before;
          break;
        }

        if(remaining===undefined&&end===tail.length&&hostTail){end=hostTail.index;continue;}
        if(remaining===undefined)break;
        end=remaining;
      }
  };
}

function sampledFingerprints(content:unknown,pending:readonly QueuedReceipt[]):Set<string>{
  const hashes=new Set<string>(),sample=receiptSampler(pending);
  for(const text of contentBlocks(content))sample(text,false,hashes);
  if(Array.isArray(content))for(const block of content)if(block?.type==='tool_result'){
    for(const text of contentBlocks(block.content))sample(text,true,hashes);
  }
  return hashes;
}

export interface ClaudeReceiptFrame {
  token:string;
  ids:string[];
  itemId:string;
}
interface QueuedReceipt {
  frame:ClaudeReceiptFrame;
  sourceId:string;
  prompt:string;
  rendered:string;
  renderedLength:number;
  absorbed?:true;
  blobs:Set<string>;
}

export interface ClaudeReceiptCursor {
  identity?:string;
  offset:number;
  size:number;
  changed?:bigint;
  seam?:Buffer;
  lines?:ProjectedJsonLines<ProjectedClaudeRoomRow>;
  recovery?:number;
  safeOffset:number;
  floor?:ClaudeReceiptFloor;
  pending:Map<string,QueuedReceipt>;
}

export function claudeReceiptCursor():ClaudeReceiptCursor{
  return{offset:0,size:0,safeOffset:0,pending:new Map()};
}

export interface ClaudeReceiptFloor {identity:string;offset:number;size:number;changed:string;seam:string;boundary:boolean}
const reset=(cursor:ClaudeReceiptCursor)=>{
  cursor.identity=cursor.lines=cursor.changed=cursor.seam=cursor.floor=cursor.recovery=undefined;
  cursor.offset=cursor.size=cursor.safeOffset=0;cursor.pending.clear();
};


function receiptFrame(text:string,itemId:string,originId:unknown):ClaudeReceiptFrame|undefined{
  const shell=/<cross-session-message\b[^>\r\n]*>\r?\n/.exec(text);
  if(!shell)return;
  const start=shell.index+shell[0].length,end=text.indexOf('</cross-session-message>',start);
  if(end<0)return;
  const [first='',second='']=text.slice(start,end).split(/\r?\n/,2);
  const batch=/^\[nxbridge batch count=(\d+) message_ids=([0-9a-f,-]+)\]$/.exec(first);
  const header=batch?second:first;
  const original=/^\[nxbridge message_id=([0-9a-f-]+)(?=[\s\]])/.exec(header);
  const notice=original?undefined:/^\[nxbridge system_notice source=[\w-]+ notice_id=([\w:.-]+)(?=[\s\]])/.exec(header);
  const anchor=(original??notice)?.[1];
  if(!anchor)return;
  const ids=batch?batch[2]!.split(','):[anchor];
  if(batch&&(!original||ids.length<2||ids.length>16||Number(batch[1])!==ids.length||ids[0]!==anchor))return;
  const inline=/ room_receipt=([\w-]+) room_anchor=([\w:.-]+)(?=[;\]])/.exec(header);
  const token=inline&&inline[2]===originId&&inline[2]===anchor&&uuid(inline[1])?inline[1]:uuid(originId)?originId:itemId;
  return{token,ids,itemId};
}

function acceptRow(cursor:ClaudeReceiptCursor,row:any,sessionId:string,current:(frame:ClaudeReceiptFrame)=>boolean,hits:ClaudeReceiptFrame[],
  projected?:ProjectedClaudeRoomRow):void{
  if(row?.sessionId!==sessionId||row.isSidechain===true)return;
  if(row.type==='user'){
    const content=row.message?.content;
    const toolResult=projected?.toolResult??(Array.isArray(content)&&content.some(block=>block?.type==='tool_result')&&
      (uuid(row.sourceToolAssistantUUID)||content.every(block=>block?.type==='tool_result')));

    if(!toolResult)cursor.pending.clear();
    if(row.isSidechain===false&&uuid(row.uuid)&&peerOrigin(row.origin)&&row.message?.role==='user'){
      const text=projected?projected.direct:contentBlocks(content).join('\n');
      const frame=text&&receiptFrame(text,row.uuid,row.origin.msg_id);
      if(frame&&current(frame))hits.push(frame);
    }
    return;
  }
  const attachment=row.attachment;
  if(row.type==='attachment'&&row.isSidechain===false&&uuid(row.uuid)&&row.renderedRole==='system'&&
    attachment?.type==='queued_command'&&attachment.commandMode==='prompt'&&attachment.isMeta===true&&
    peerOrigin(attachment.origin)&&uuid(attachment.delivery_id)&&uuid(attachment.source_uuid)&&typeof attachment.prompt==='string'){
    const frame=receiptFrame(attachment.prompt,row.uuid,attachment.origin.msg_id);
    const rendered=row.rendered?.length===1?row.rendered[0]?.content:undefined;
    if(!frame||typeof rendered!=='string'||!rendered.includes(attachment.prompt)||!current(frame))return;
    if(cursor.pending.size>=MAX_QUEUED)cursor.pending.delete(cursor.pending.keys().next().value!);
    cursor.pending.set(attachment.delivery_id,{frame,sourceId:attachment.source_uuid,
      prompt:fingerprint(attachment.prompt),rendered:fingerprint(rendered),renderedLength:rendered.length,blobs:new Set()});
    return;
  }
  if(!cursor.pending.size)return;
  if(row.type==='queue-operation'&&row.operation==='remove'){
    const pending=cursor.pending.get(row.deliveryId);
    if(!pending)return;
    if(row.reason==='absorbed_mid_turn'&&row.commandUuid===pending.sourceId&&typeof row.content==='string'&&fingerprint(row.content)===pending.prompt){
      pending.absorbed=true;
    }else cursor.pending.delete(row.deliveryId);
    return;
  }
  if(row.type==='api-request-blob'&&row.message?.role==='user'&&typeof row.hash==='string'&&HASH.test(row.hash)){
    const pending=[...cursor.pending.values()].filter(receipt=>receipt.absorbed&&receipt.blobs.size<MAX_QUEUED);
    if(!pending.length)return;
    const hashes=projected?.sampled??sampledFingerprints(row.message.content,pending);
    for(const receipt of pending)if(hashes.has(receipt.rendered))receipt.blobs.add(row.hash);
    return;
  }
  if(row.type==='api-request'&&row.querySource==='repl_main_thread'&&uuid(row.id)&&Array.isArray(row.tail)){
    const tail=new Set(row.tail);
    for(const [deliveryId,pending] of cursor.pending)if(pending.absorbed&&[...pending.blobs].some(hash=>tail.has(hash))){
      hits.push(pending.frame);
      cursor.pending.delete(deliveryId);
    }
  }
}

function framing(cursor:ClaudeReceiptCursor,offset:number,skipPrefix:boolean):void{
  cursor.offset=offset;cursor.pending.clear();
  cursor.lines=new ProjectedJsonLines(RECORD_BYTES,()=>{
    const pending=[...cursor.pending.values()].filter(receipt=>receipt.absorbed);
    const length=pending.length?pending.reduce((total,receipt)=>total+receipt.renderedLength+4,128):0;
    const blobs=new Set(pending.flatMap(receipt=>[...receipt.blobs]));
    return new ClaudeRoomRecordProjection(length,hash=>blobs.has(hash),receiptSampler(pending));

  },skipPrefix,offset,bytes=>cursor.pending.size>0||bytes.includes('cross-session-message')||bytes.includes('\\u'));
}

interface NativeTranscript {handle:FileHandle;stat:BigIntStats;identity:string;size:number;current:()=>Promise<boolean>}
const pathKey=(file:string)=>process.platform==='win32'?file.toLowerCase():file;
const generation=(stat:BigIntStats)=>[stat.dev,stat.ino,stat.birthtimeNs].join(':');

async function receiptDirectory(location:string):Promise<{file:string;identity:string}|undefined>{
  const file=await realpath(location),stat=await pathStat(file,{bigint:true});
  if(stat.isDirectory())return{file,identity:[pathKey(file),generation(stat)].join('\0')};
}


async function receiptSource(configHome:string):Promise<{root:string;identity:string}|undefined>{
  const home=await receiptDirectory(configHome);
  if(!home)return;
  const projects=await receiptDirectory(path.join(home.file,'projects'));
  if(projects)return{root:projects.file,identity:[home.identity,projects.identity].join('\0')};
}

async function withTranscript<T>(transcript:string,configHome:string,sessionId:string,read:(native:NativeTranscript)=>Promise<T>):Promise<T|undefined>{
    if(!path.isAbsolute(transcript)||!path.isAbsolute(configHome)||path.basename(transcript)!==sessionId+'.jsonl')return;
    const source=await receiptSource(configHome);
    if(!source)return;
    const file=await realpath(transcript),relative=path.relative(source.root,file);
    if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))return;
    const site=await lstat(transcript,{bigint:true});
    if(!site.isFile())return;
    const handle=await open(file,'r');
    try{
      const stat=await handle.stat({bigint:true});
      const version=generation(stat);
      if(!stat.isFile()||version!==generation(site)||stat.size>BigInt(Number.MAX_SAFE_INTEGER))return;
      const identity=[source.identity,pathKey(file),version].join('\0'),size=Number(stat.size);
      return await read({handle,stat,identity,size,current:async()=>{
        const last=await lstat(transcript,{bigint:true});
        if(!last.isFile()||generation(last)!==version||last.size<stat.size||last.size===stat.size&&last.mtimeNs!==stat.mtimeNs||
          pathKey(await realpath(transcript))!==pathKey(file))return false;

        return (await receiptSource(configHome))?.identity===source.identity;
      }});
    }finally{await handle.close();}
}

async function transcriptSeam(handle:FileHandle,offset:number):Promise<Buffer>{
  const bytes=Buffer.allocUnsafe(Math.min(128,offset));
  const {bytesRead}=bytes.length?await handle.read(bytes,0,bytes.length,offset-bytes.length):{bytesRead:0};
  if(bytesRead!==bytes.length)throw new Error('读取期间历史发生变化');
  return bytes;
}
const seamHash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('base64url');
const createFloor=({identity,size,stat}:NativeTranscript,offset:number,bytes:Buffer):ClaudeReceiptFloor=>
  ({identity,offset,size,changed:stat.mtimeNs.toString(),seam:seamHash(bytes),boundary:!bytes.length||bytes.at(-1)===10});


export async function captureClaudeReceiptFloor(transcript:string,configHome:string,sessionId:string):Promise<ClaudeReceiptFloor|undefined>{
  try{return await withTranscript(transcript,configHome,sessionId,async native=>{
    const seam=await transcriptSeam(native.handle,native.size);
    if(await native.current())return createFloor(native,native.size,seam);
  });}catch{return;}
}


export async function readClaudeRoomEvidence(cursor:ClaudeReceiptCursor,transcript:string,configHome:string,sessionId:string,
  current:(frame:ClaudeReceiptFrame)=>boolean,saved?:ClaudeReceiptFloor):Promise<ClaudeReceiptFrame[]>{
  try{
    const hits=await withTranscript(transcript,configHome,sessionId,async native=>{
      const {handle,stat,identity,size}=native;
      if(identity!==cursor.identity||size<cursor.size||size===cursor.size&&stat.mtimeNs!==cursor.changed||
        !!cursor.seam&&size>cursor.size&&!(await transcriptSeam(handle,cursor.offset)).equals(cursor.seam)){
        reset(cursor);cursor.identity=identity;
        if(saved?.identity===identity&&Number.isSafeInteger(saved.offset)&&saved.offset>=0&&saved.offset<=saved.size&&saved.size<=size&&
          (saved.size!==size||saved.changed===stat.mtimeNs.toString())&&seamHash(await transcriptSeam(handle,saved.offset))===saved.seam){
          cursor.floor=saved;
        }
        const floor=cursor.floor?.offset??0,recent=Math.max(floor,size-SCAN_BYTES);
        if(recent>floor)cursor.recovery=floor;
        framing(cursor,recent,recent>floor||cursor.floor?.boundary===false);
        cursor.safeOffset=floor;
      }else if(cursor.recovery!==undefined){
        framing(cursor,cursor.recovery,cursor.floor?.boundary===false);
        cursor.recovery=undefined;
      }
      cursor.size=size;cursor.changed=stat.mtimeNs;
      if(cursor.offset>=size)return[];
      const frames:ClaudeReceiptFrame[]=[],end=Math.min(size,cursor.offset+SCAN_BYTES);
      const buffer=Buffer.allocUnsafe(Math.min(CHUNK_BYTES,end-cursor.offset));
      while(cursor.offset<end){
        const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,end-cursor.offset),cursor.offset);
        if(!bytesRead)throw new Error('读取期间历史发生变化');
        cursor.lines!.push(buffer.subarray(0,bytesRead),(line,offset)=>{
          if(line.kind==='row')acceptRow(cursor,line.row,sessionId,current,frames);
          else if(line.kind==='projection')acceptRow(cursor,line.row.row,sessionId,current,frames,line.row);
          else if(line.kind==='invalid')cursor.pending.clear();
          if(cursor.recovery===undefined&&!cursor.pending.size)cursor.safeOffset=offset;
        });
        cursor.offset+=bytesRead;
      }
      const nextFloor=cursor.safeOffset>(cursor.floor?.offset??0)?createFloor(native,cursor.safeOffset,await transcriptSeam(handle,cursor.safeOffset)):undefined;
      cursor.seam=await transcriptSeam(handle,cursor.offset);
      if(!await native.current()){reset(cursor);return[];}
      if(nextFloor)cursor.floor=nextFloor;
      return frames;
    });
    if(!hits)reset(cursor);
    return hits??[];
  }catch(error){
    reset(cursor);
    if(['ENOENT','ENOTDIR','ELOOP'].includes((error as NodeJS.ErrnoException).code??''))return[];
    throw error;
  }
}
