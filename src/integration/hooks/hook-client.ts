import {createLocalConnection} from '../../ipc/local-connection.js';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { bridgeHome, codexHome, claudeHome, ipcAddress } from '../../shared/local-paths.js';
import {ipcToken} from '../../ipc/token.js';
import { disabledMember } from '../../broker/member-state.js';
import {BridgeError} from '../../shared/errors.js';
import type {Actor,Host} from '../../types.js';
import {lineSplitter} from '../../shared/line-splitter.js';
import {disabledHookPrompt,hookMemberCommand} from './hook-output.js';
import {claudeFallbackRpcName} from '../../hosts/claude/mcp-authority.js';
import {checkHookRequest} from './hook-input.js';
import {CLAUDE_MOD_END_REQUEST_MS,commandHookStart,hookBudget,hookDeadline,hookStartedAt,remainingTime} from '../../shared/time-budget.js';

export const CLAUDE_SESSION_END_METHOD='hook.session-end.claude';
export const CLAUDE_MOD_END_METHOD='mod.session-end.claude';

const isClaudeQuitReason=(reason:unknown)=>reason==='prompt_input_exit'||reason==='logout';

function setupDisabled(home:string):boolean{
  const state=path.join(home,'setup-state.json');
  return existsSync(state)&&!!JSON.parse(readFileSync(state,'utf8').replace(/^\uFEFF/,'')).disabled;
}


async function request(home:string,method:string,params:unknown,timeout:number):Promise<any>{
  let token:string;try{token=ipcToken(home);}catch(error){throw Object.assign(error as Error,{hookUnsubmitted:true});}
  const body=JSON.stringify({jsonrpc:'2.0',id:1,method,params,token});
  checkHookRequest(body);
  return new Promise((resolve,reject)=>{
    const socket=createLocalConnection(ipcAddress(home));let submitted=false,done=false;
    const finish=(error?:unknown,result?:unknown,verifiedReply=false)=>{if(done)return;done=true;clearTimeout(timer);socket.destroy();if(error)reject(Object.assign(error as Error,submitted?(verifiedReply?{}:{uncertain:true,phase:'enqueue'}):{hookUnsubmitted:true}));else resolve(result);};
    const timer=setTimeout(()=>finish(new BridgeError('timeout','hook 客户端等待协调器超时，结果尚未确认。')),Math.max(1,timeout));
    socket.setEncoding('utf8');socket.once('connect',()=>{submitted=true;socket.write(body+'\n');});
    socket.on('error',error=>finish(error));socket.on('close',()=>finish(new BridgeError('disconnected','hook 客户端连接已断开，结果尚未确认。')));
    socket.on('data',lineSplitter(4*1024*1024,{line:line=>{
      try{
        const reply=JSON.parse(line);if(reply?.id!==1)throw new Error('hook 响应编号无效');if(reply.error)finish(Object.assign(new BridgeError(String(reply.error.code),String(reply.error.message)),reply.error.data??{}),undefined,true);else finish(undefined,reply.result);
      }catch(error){finish(error);}
    },overflow:()=>finish(new BridgeError('response_too_large','hook 响应超过限制。')),stopped:()=>done}));
  });
}

type ClaudeEndInput={session_id:unknown;reason?:unknown;binding?:Actor['binding'];boundary_started_at?:number};
async function claudeSessionEnd(input:ClaudeEndInput,method:string,limit:number,home:string,configHome:string):Promise<unknown>{
  const started_at=hookStartedAt(),monotonic_start_ms=commandHookStart(started_at);
  if(setupDisabled(home)||typeof input.session_id==='string'&&disabledMember(home,{host:'claude',sessionId:input.session_id,configHome}))return{ended:false};
  return request(home,method,{...input,hook_pid:process.pid,config_home:configHome,started_at,monotonic_start_ms},remainingTime(hookDeadline(started_at,limit,monotonic_start_ms),limit));
}

export async function claudeSessionEndHook(input:ClaudeEndInput,home=bridgeHome(),configHome=claudeHome()):Promise<unknown>{
  if(isClaudeQuitReason(input.reason))return{ended:false};
  return claudeSessionEnd(input,CLAUDE_SESSION_END_METHOD,hookBudget('claude','SessionEnd').request,home,configHome);
}

export async function claudeSessionEndMod(input:ClaudeEndInput,home:string,configHome:string):Promise<unknown>{
  return claudeSessionEnd(input,CLAUDE_MOD_END_METHOD,CLAUDE_MOD_END_REQUEST_MS,home,configHome);
}

export async function hookClient(host:Host,input:any,provided:(ack:()=>Promise<void>)=>void,fallback:()=>Promise<unknown>):Promise<unknown>{
  if(host==='claude'&&input.hook_event_name==='SessionEnd')return claudeSessionEndHook({session_id:input.session_id,reason:input.reason});
  const home=bridgeHome(),control=hookMemberCommand(input);
  try{
    if(!control&&disabledMember(home,{host,sessionId:input.session_id})){input.nxbridge_disabled=true;return disabledHookPrompt(host,input)??{};}
    if(setupDisabled(home))return fallback();
  }catch{return fallback();}
  const startedAt=hookStartedAt(),monotonic_start_ms=commandHookStart(startedAt);
  const deadline=hookDeadline(startedAt,hookBudget(host,input.hook_event_name).request,monotonic_start_ms);
  const timeout=()=>Math.max(1,deadline-performance.now());
  let reply:any;
  const peerId=process.env.NXBRIDGE_MANAGED_PEER,marker=process.env.NXBRIDGE_OWNED_LAUNCH;
  const wireInput=host==='claude'&&input.hook_event_name==='PreToolUse'&&typeof input.tool_name==='string'?
    {...input,tool_name:claudeFallbackRpcName(input.tool_name)}:input;
  try{reply=await request(home,host==='claude'?'hook.client.claude':'hook.client',{hook_pid:process.pid,config_home:host==='claude'?claudeHome():codexHome(),cwd:process.cwd(),started_at:startedAt,monotonic_start_ms,elapsed_ms:performance.now(),input:wireInput,...(host==='claude'?{config_home_explicit:!!process.env.CLAUDE_CONFIG_DIR,messaging_socket:process.env.CLAUDE_CODE_MESSAGING_SOCKET||undefined,owned_launch:peerId&&marker?.startsWith('claude:')?{peerId,launchId:marker.slice(7)}:undefined}:{config_home_explicit:!!process.env.CODEX_HOME})},timeout());}
  catch(error){
    const detail=error as {hookUnsubmitted?:boolean;code?:string};
    if(detail.hookUnsubmitted||['unknown_method','-32601','starting','hook_identity_unavailable'].includes(detail.code??'')||host==='claude'&&['process_identity_unknown','native_identity_unavailable'].includes(detail.code??''))return fallback();
    throw error;
  }
  if(reply?.disabled)input.nxbridge_disabled=true;
  if(typeof reply?.receipt==='string')provided(async()=>{await request(home,'hook.client.ack',{receipt:reply.receipt},timeout());});
  return reply?.output??{};
}
