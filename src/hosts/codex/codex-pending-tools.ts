import {open} from 'node:fs/promises';
import {parseCodexRolloutRecord,readRolloutSeam,rolloutHeader,rolloutReads,RolloutFrames,scanRollout,settleRollout} from './codex-rollout.js';

interface PendingTool {id:string;at:number}
export interface CodexPendingTools {calls:PendingTool[];complete:boolean}
const TAIL_BYTES=1024*1024;


export async function readCodexPendingTools(file:unknown,sessionId:string,turnId:string):Promise<CodexPendingTools|undefined>{
  if(typeof file!=='string'||!file)return;
  const fd=await open(file,'r').catch(()=>undefined);if(!fd)return;
  try{
    const stat=await fd.stat({bigint:true}),size=Number(stat.size),read=rolloutReads(fd);
    if(!stat.isFile()||!Number.isSafeInteger(size))return;
    const seam=await readRolloutSeam(read,size);
    const header=await rolloutHeader(read,size,sessionId);if(!header)return;
    const start=Math.max(header.end,size-TAIL_BYTES),frames=new RolloutFrames(start,undefined,start>header.end&&(await read(start-1,1))[0]!==10);
    let complete=true,context:string|undefined,closed=false,matched=false;
    const pending=new Map<string,PendingTool>();
    await scanRollout(read,frames,size,frame=>{
      if(frame.kind==='prefix')return;
      const row=frame.kind==='line'?parseCodexRolloutRecord(frame.bytes):null;
      if(row===undefined)return;

      if(row===null){pending.clear();complete=false;matched=false;context=undefined;return;}
      const p=row.payload;if(!p||row.metadata?.compaction_output)return;
      if(row.type==='event_msg'){
        if(p.type==='thread_rolled_back'){pending.clear();complete=false;context=undefined;closed=true;}
        else if(['task_started','turn_started'].includes(p.type)){
          context=p.turn_id;closed=context!==turnId;
          if(context===turnId){pending.clear();complete=true;matched=true;}
        }else if(['task_complete','turn_complete','turn_aborted'].includes(p.type)&&p.turn_id===turnId){pending.clear();closed=true;}
        else if(p.type==='item_completed'&&p.thread_id===sessionId){
          if(!closed&&typeof p.turn_id==='string')context=p.turn_id;
          if(p.turn_id===turnId)matched=true;
          if(p.turn_id===turnId&&typeof p.item?.id==='string')pending.delete(p.item.id);
        }
        return;
      }
      if(row.type!=='response_item')return;
      const explicitScope=p.internal_chat_message_metadata_passthrough?.turn_id??row.metadata?.retained_source?.id?.turn_id;
      if(explicitScope===turnId)matched=true;
      if(p.type==='function_call'||p.type==='custom_tool_call'){
        const scope=explicitScope??context;
        if(scope===undefined)complete=false;
        if(closed||scope!==turnId||typeof p.call_id!=='string'||!p.call_id)return;
        matched=true;
        const at=Date.parse(row.timestamp);if(!Number.isFinite(at)){complete=false;return;}

        pending.set(p.call_id,{id:p.call_id,at});
      }else if((p.type==='function_call_output'||p.type==='custom_tool_call_output')&&(explicitScope===undefined||explicitScope===turnId))pending.delete(p.call_id);
      else if(typeof p.type==='string'&&p.type.endsWith('_call'))complete=false;
    });
    const current=await settleRollout(file,stat,read,seam);
    return{calls:[...pending.values()],complete:complete&&matched&&!closed&&!frames.partial&&current.size===stat.size};
  }catch{return;}finally{await fd.close();}
}
