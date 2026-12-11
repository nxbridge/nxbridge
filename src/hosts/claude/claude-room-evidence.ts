import {createHash} from 'node:crypto';
import {lstat,open,realpath} from 'node:fs/promises';
import path from 'node:path';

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

function sampledFingerprints(content:unknown,pending:readonly QueuedReceipt[]):Set<string>{
  const hashes=new Set(contentBlocks(content).filter(text=>text.includes('<cross-session-message')).map(fingerprint));
  if(!Array.isArray(content))return hashes;
  const expected=new Map<number,Set<string>>();
  for(const {renderedLength,rendered} of pending){
    let values=expected.get(renderedLength);
    if(!values)expected.set(renderedLength,values=new Set());
    values.add(rendered);
  }

  for(const block of content)if(block?.type==='tool_result'){
    for(const text of contentBlocks(block.content)){
      if(!text.includes('<cross-session-message'))continue;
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
    }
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
  partial:Buffer;
  discard:boolean;
  pending:Map<string,QueuedReceipt>;
}

export function claudeReceiptCursor():ClaudeReceiptCursor{
  return{offset:0,size:0,partial:Buffer.alloc(0),discard:false,pending:new Map()};
}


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

function acceptRow(cursor:ClaudeReceiptCursor,row:any,sessionId:string,current:(frame:ClaudeReceiptFrame)=>boolean,hits:ClaudeReceiptFrame[]):void{
  if(row?.sessionId!==sessionId||row.isSidechain===true)return;
  if(row.type==='user'){
    const content=row.message?.content;
    const toolResult=Array.isArray(content)&&content.some(block=>block?.type==='tool_result')&&
      (uuid(row.sourceToolAssistantUUID)||content.every(block=>block?.type==='tool_result'));

    if(!toolResult)cursor.pending.clear();
    if(row.isSidechain===false&&uuid(row.uuid)&&peerOrigin(row.origin)&&row.message?.role==='user'){
      const frame=receiptFrame(contentBlocks(content).join('\n'),row.uuid,row.origin.msg_id);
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
    const hashes=sampledFingerprints(row.message.content,pending);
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

function readChunk(cursor:ClaudeReceiptCursor,chunk:Buffer,accept:(row:unknown)=>void):void{
  const bytes=cursor.partial.length?Buffer.concat([cursor.partial,chunk]):chunk;
  let start=0;
  for(let end=bytes.indexOf(10,start);end>=0;end=bytes.indexOf(10,start)){

    if(cursor.discard||end-start>RECORD_BYTES)cursor.pending.clear();
    else{
      const line=bytes.subarray(start,end).toString('utf8');
      if(line.includes('cross-session-message')||line.includes('"queue-operation"')||line.includes('"api-request"')||
        cursor.pending.size>0){
        let row:unknown;
        try{row=JSON.parse(line);}catch{                 }
        if(row&&typeof row==='object'&&!Array.isArray(row))accept(row);
        else cursor.pending.clear();
      }
    }
    cursor.discard=false;
    start=end+1;
  }
  cursor.discard||=bytes.length-start>RECORD_BYTES;
  cursor.partial=cursor.discard?Buffer.alloc(0):Buffer.from(bytes.subarray(start));
}


export async function readClaudeRoomEvidence(cursor:ClaudeReceiptCursor,transcript:string,configHome:string,sessionId:string,
  current:(frame:ClaudeReceiptFrame)=>boolean):Promise<ClaudeReceiptFrame[]>{
  if(!path.isAbsolute(transcript)||!path.isAbsolute(configHome)||path.basename(transcript)!==sessionId+'.jsonl')return[];
  try{
    const home=await realpath(configHome),projects=path.join(home,'projects');
    const root=await realpath(projects);
    if(path.relative(projects,root))return[];
    const file=await realpath(transcript),relative=path.relative(root,file);
    if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))return[];
    const site=await lstat(transcript,{bigint:true});
    if(!site.isFile())return[];
    const handle=await open(file,'r');
    try{
      const stat=await handle.stat({bigint:true});
      if(!stat.isFile()||stat.ino!==site.ino||stat.dev!==site.dev||stat.size>BigInt(Number.MAX_SAFE_INTEGER))return[];
      const identity=[file,stat.dev,stat.ino,stat.birthtimeNs].join('\0'),size=Number(stat.size);
      if(identity!==cursor.identity||size<cursor.size||size===cursor.size&&stat.mtimeNs!==cursor.changed){
        Object.assign(cursor,claudeReceiptCursor(),{identity,offset:Math.max(0,size-SCAN_BYTES)});
        cursor.discard=cursor.offset>0;
      }
      cursor.size=size;cursor.changed=stat.mtimeNs;
      if(cursor.offset>=size)return[];
      const hits:ClaudeReceiptFrame[]=[],end=Math.min(size,cursor.offset+SCAN_BYTES);
      const buffer=Buffer.allocUnsafe(CHUNK_BYTES);
      while(cursor.offset<end){
        const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,end-cursor.offset),cursor.offset);
        if(!bytesRead)break;
        readChunk(cursor,buffer.subarray(0,bytesRead),row=>acceptRow(cursor,row,sessionId,current,hits));
        cursor.offset+=bytesRead;
      }
      const last=await lstat(transcript,{bigint:true});
      if(!last.isFile()||last.ino!==stat.ino||last.dev!==stat.dev||last.birthtimeNs!==stat.birthtimeNs||last.size<stat.size||
        last.size===stat.size&&last.mtimeNs!==stat.mtimeNs||await realpath(transcript)!==file){
        Object.assign(cursor,claudeReceiptCursor());
        return[];
      }
      return hits;
    }finally{await handle.close();}
  }catch(error){
    Object.assign(cursor,claudeReceiptCursor());
    if(['ENOENT','ENOTDIR','ELOOP'].includes((error as NodeJS.ErrnoException).code??''))return[];
    throw error;
  }
}
