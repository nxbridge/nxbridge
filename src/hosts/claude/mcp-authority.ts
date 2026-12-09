import {isDeepStrictEqual} from 'node:util';
import {BridgeError} from '../../shared/errors.js';

export interface ClaudeToolOrigin {sessionId:string;pid:number;procStart:string}
interface Ticket extends ClaudeToolOrigin {tool:string;input:unknown;expiresAt:number}


export function claudeFallbackTool(name:unknown):string|undefined{
  return typeof name==='string'?/^mcp__(?:codex|plugin_nxbridge_codex)__(\w+)$/.exec(name)?.[1]:undefined;
}

export const CLAUDE_ROOT_TOOLS=['read_messages','receive_messages','resolve_native_request'] as const;
export const claudeRootTool=(name:string)=>CLAUDE_ROOT_TOOLS.some(tool=>tool===name);

export class ClaudeMcpAuthority {
  private tickets=new Map<string,Ticket>();

  issue(origin:ClaudeToolOrigin,input:{tool_use_id?:unknown;tool_name?:unknown;tool_input?:unknown;agent_id?:unknown;agent_transcript_path?:unknown},now=Date.now()):boolean{
    const tool=claudeFallbackTool(input.tool_name);
    if(!tool)return true;
    if(input.agent_id||input.agent_transcript_path)return false;
    const id=input.tool_use_id;
    if(typeof id!=='string'||!id||id.length>256)return !claudeRootTool(tool);
    for(const [key,ticket]of this.tickets)if(ticket.expiresAt<=now)this.tickets.delete(key);
    if(this.tickets.size>=256)this.tickets.delete(this.tickets.keys().next().value!);

    if(!this.tickets.has(id))this.tickets.set(id,{...origin,tool,input:structuredClone(input.tool_input??{}),expiresAt:now+60000});
    return true;
  }

  consume(origin:ClaudeToolOrigin,id:string|undefined,tool:string,input:unknown,now=Date.now()):void{
    const ticket=id?this.tickets.get(id):undefined;
    if(id)this.tickets.delete(id);
    if(!ticket||ticket.expiresAt<=now||ticket.sessionId!==origin.sessionId||ticket.pid!==origin.pid||ticket.procStart!==origin.procStart
      ||ticket.tool!==tool||!isDeepStrictEqual(ticket.input,input??{})){
      throw new BridgeError('root_tool_unverified','当前读取缺少原生主会话调用凭证，请使用已加载 nxbridge hooks 的主会话重试。');
    }
  }
}
