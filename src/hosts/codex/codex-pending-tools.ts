import {type BigIntStats} from 'node:fs';
import {open} from 'node:fs/promises';
import {matchesRolloutSeam,parseCodexRolloutRecord,readRolloutSeam,rememberRollout,ROLLOUT_SCAN_BYTES,ROLLOUT_SCAN_MS,rolloutHeader,rolloutReads,RolloutFrames,RolloutTurnStart,rolloutStartEvents,rolloutEndEvents,sameRollout,sameRolloutVersion,scanRollout,settleRollout,type RolloutSeam} from './codex-rollout.js';

interface PendingTool {id:string;at:number}
export interface CodexPendingTools {calls:PendingTool[];complete:boolean}
interface ToolScan {
  turnId:string;stat:BigIntStats;seam:RolloutSeam;start:RolloutTurnStart;frames?:RolloutFrames;
  complete:boolean;context?:string;closed:boolean;pending:Map<string,PendingTool>;scanning:boolean;result?:CodexPendingTools;
}
const scans=new Map<string,ToolScan>();
const running=new Map<string,{turnId:string;work:Promise<CodexPendingTools|undefined>}>();


export async function readCodexPendingTools(file:unknown,sessionId:string,turnId:string):Promise<CodexPendingTools|undefined>{
  if(typeof file!=='string'||!file||!sessionId||!turnId)return;
  const key=JSON.stringify([file,sessionId]),prior=running.get(key);
  if(prior){
    if(prior.turnId===turnId)return prior.work;
    await prior.work;return readCodexPendingTools(file,sessionId,turnId);
  }
  const work=readTools(file,sessionId,turnId,key).finally(()=>running.delete(key));
  running.set(key,{turnId,work});return work;
}

async function readTools(file:string,sessionId:string,turnId:string,key:string):Promise<CodexPendingTools|undefined>{
  const fd=await open(file,'r').catch(()=>undefined);if(!fd)return;
  try{
    const stat=await fd.stat({bigint:true}),size=Number(stat.size),read=rolloutReads(fd);
    if(!stat.isFile()||!Number.isSafeInteger(size))return;
    let cursor=scans.get(key);
    if(cursor?.turnId!==turnId){scans.delete(key);cursor=undefined;}
    if(cursor&&!sameRolloutVersion(cursor.stat,stat)&&(!sameRollout(cursor.stat,stat)||stat.size<=cursor.stat.size||!await matchesRolloutSeam(read,cursor.seam))){
      scans.delete(key);cursor=undefined;
    }
    const seam=cursor&&sameRolloutVersion(cursor.stat,stat)?cursor.seam:await readRolloutSeam(read,size);
    if(cursor?.result&&sameRolloutVersion(cursor.stat,stat)){
      const current=await settleRollout(file,stat,read,seam);
      return current.size===stat.size?cursor.result:{calls:[],complete:false};
    }
    if(!cursor){
      const header=await rolloutHeader(read,size,sessionId);if(!header)return;
      const start=new RolloutTurnStart(header.end,size,seam.bytes.at(-1)!==10,turnId);
      cursor={turnId,stat,seam,start,complete:false,closed:false,pending:new Map(),scanning:true};
    }
    const state=cursor,budget={bytes:ROLLOUT_SCAN_BYTES,deadline:performance.now()+ROLLOUT_SCAN_MS};
    state.scanning=true;
    state.result=undefined;
    rememberRollout(scans,key,state,16,cursor=>cursor.scanning);
    if(state.start.offset===undefined)await state.start.advance(read,budget,sessionId);
    if(state.start.offset===undefined){
      await settleRollout(file,stat,read,seam);
      state.stat=stat;state.seam=seam;
      return{calls:[],complete:false};
    }
    const frames=state.frames??=new RolloutFrames(state.start.offset,undefined,false,true);
    const {pending}=state;
    if(budget.bytes>0&&performance.now()<budget.deadline)await scanRollout(read,frames,Math.min(size,frames.offset+budget.bytes),frame=>{
      const projection=frame.kind==='oversize'?frame.projection:undefined;
      const row=frame.kind==='line'?parseCodexRolloutRecord(frame.bytes):null;
      if(row===undefined)return;

      const type=row?.type??projection?.type,p=row?.payload,itemType=p?.type??projection?.payloadType;
      if(!type||type==='event_msg'&&(!itemType||itemType==='item_completed'&&projection&&!projection.itemId)){
        pending.clear();state.complete=false;state.context=undefined;return;
      }
      if(row?.metadata?.compaction_output??projection?.compactionOutput)return;
      if(type==='event_msg'){
        const thread=projection?projection.eventThreadId:p?.thread_id;
        if(thread!==undefined&&thread!==sessionId)return;
        const eventTurn=projection?projection.eventTurnId:p?.turn_id;
        if(itemType==='thread_rolled_back'){pending.clear();state.complete=false;state.context=undefined;state.closed=true;}
        else if(rolloutStartEvents.has(itemType)){
          state.context=typeof eventTurn==='string'?eventTurn:undefined;
          pending.clear();state.closed=eventTurn!==turnId;state.complete=!state.closed;
        }else if(rolloutEndEvents.has(itemType)&&eventTurn===turnId){pending.clear();state.closed=true;}
        else if(itemType==='item_completed'&&thread===sessionId){
          if(eventTurn===turnId){
            if(!state.closed)state.context=turnId;
            const itemId=p?.item?.id??projection?.itemId;
            if(typeof itemId==='string')pending.delete(itemId);
          }
        }
        return;
      }
      if(type!=='response_item')return;
      const explicitScope=p?.internal_chat_message_metadata_passthrough?.turn_id??row?.metadata?.retained_source?.id?.turn_id??projection?.turnId??projection?.retainedTurnId;
      const callId=p?.call_id??projection?.callId;
      if(itemType==='function_call'||itemType==='custom_tool_call'){
        const scope=explicitScope??state.context;
        if(scope===undefined)state.complete=false;
        if(state.closed||scope!==turnId)return;
        const at=Date.parse(row?.timestamp??projection?.timestamp??'');
        if(typeof callId!=='string'||!callId||!Number.isFinite(at)){state.complete=false;return;}

        pending.set(callId,{id:callId,at});
      }else if((itemType==='function_call_output'||itemType==='custom_tool_call_output')&&(explicitScope===undefined||explicitScope===turnId)){
        if(typeof callId==='string'&&callId)pending.delete(callId);
        else state.complete=false;
      }else if(typeof itemType==='string'&&itemType.endsWith('_call'))state.complete=false;
    },budget.deadline);
    const current=await settleRollout(file,stat,read,seam);
    state.stat=stat;state.seam=seam;
    if(frames.offset!==size||current.size!==stat.size)return{calls:[],complete:false};
    state.scanning=false;
    state.result={calls:[...pending.values()],complete:state.complete&&!state.closed&&!frames.partial};
    return state.result;
  }catch{scans.delete(key);return;}finally{await fd.close();}
}
