import { BridgeError } from '../../shared/errors.js';
import {readCodexRolloutHeader} from './codex-rollout.js';

export async function codexHookThread(file:string,threadId:string,deadline?:number){
  const meta=(await readCodexRolloutHeader(file,threadId,deadline,true))?.meta;
  if(!meta)throw new BridgeError('unverified_identity','rollout 首条身份无法核验。');

  const child=!!(meta.parent_thread_id||meta.source?.subagent||meta.source?.subAgent||meta.thread_source==='subagent');
  return{meta,child};
}


export async function codexHookContext(input:Record<string,unknown>,threadId:string,independentWithoutTranscript:boolean,deadline?:number):Promise<Record<string,unknown>>{
  if(input.hook_event_name!=='PostToolUse')throw new BridgeError('unverified_identity','隐藏入口只接受 PostToolUse。');
  const result={...input};delete result.agent_id;delete result.agent_type;delete result.agent_transcript_path;
  if(typeof input.transcript_path!=='string'||!input.transcript_path){
    if(!independentWithoutTranscript||input.session_id!==threadId)throw new BridgeError('unverified_identity','缺少可核验的原生 hook 会话来源。');
    return result;
  }
  const {meta,child}=await codexHookThread(input.transcript_path,threadId,deadline);
  if(child){

    result.agent_id=threadId;
    if(typeof meta.agent_role==='string')result.agent_type=meta.agent_role;
  }else if(input.session_id!==threadId)throw new BridgeError('unverified_identity','根会话 hook 与 MCP threadId 不符。');
  return result;
}
