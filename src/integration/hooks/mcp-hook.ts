import type { BrokerSession } from '../../ipc/ipc.js';
import { BridgeError, DeliveryError, describeError } from '../../shared/errors.js';
import { codexHome } from '../../shared/local-paths.js';
import { delay } from '../../shared/time.js';
import { hookClockMs } from '../../shared/time-budget.js';
import { codexBridgeTool } from '../../shared/codex-tool-name.js';
import {brokerStartBlocked} from './hook-output.js';
import type {RegistrationState} from '../mcp/codex-startup.js';
import { IMAGE_CODEX_MCP_LIMIT, IMAGE_LEGACY_MCP_LIMIT, IMAGE_LIMITS, inlineImageMime } from '../../media/contracts.js';

export const CODEX_HOOK_TOOL='nxbridge_hook';
const HOOK_BUDGET_MS=9000;
const temporary=new Set(['timeout','disconnected','broker_timeout','ENOENT','ECONNREFUSED','ECONNRESET','EPIPE',
  'starting','handoff_retry','stopping','rpc_backpressure']);
const oversized=()=>new BridgeError('input_too_large','Codex hook 输入超过限制，未提交本次请求。');


function toolHealth(response:Record<string,unknown>){
  const result:Record<string,unknown>={};
  for(const key of ['exit_code','exitCode','isError','is_error','status']){
    const value=response[key];
    if(typeof value==='number'||typeof value==='boolean'||typeof value==='string'&&value.length<=128)result[key]=value;
  }
  const error=response.error;
  if(error&&typeof error==='object'){
    const {code,message}=error as Record<string,unknown>;

    result.error={
      ...(typeof code==='string'&&code.length<=128?{code}:{}),
      ...(typeof message==='string'&&message.length<=8192?{message}:{}),
    };
  }else if(error)result.error=true;
  return result;
}

function hookInput(event:Record<string,unknown>,threadId:string){
  const tool=codexBridgeTool(event.tool_name,event.tool_namespace);

  if(tool===undefined&&typeof event.tool_name==='string'&&!/(?:receive|read)_messages$/.test(event.tool_name)){
    const {tool_input:_input,tool_response:response,...context}=event;
    return response&&typeof response==='object'?{...context,tool_response:toolHealth(response as Record<string,unknown>)}:context;
  }

  const response=event.tool_response as {content?:unknown}|undefined;
  if(event.session_id!==threadId||!['receive_messages','read_messages'].includes(tool??'')||
    !Array.isArray(response?.content)||!response.content.some(item=>item?.type==='image'))return event;
  let pixels=0,count=0;
  const content=response.content.map(item=>{
    if(item?.type!=='image')return item;
    const data=item.data;
    if(!inlineImageMime(item.mimeType)||typeof data!=='string'||!data.length||data.length%4||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(data)||++count>IMAGE_LIMITS.count)throw oversized();
    pixels+=data.length;
    return{...item,data:''};
  });
  const input={...event,tool_response:{...response,content}};

  if(Buffer.byteLength(JSON.stringify(input))+pixels>IMAGE_CODEX_MCP_LIMIT.wire_bytes)throw oversized();
  return input;
}


export class McpHook {
  private unhealthy=false;
  private recovery?:NodeJS.Timeout;
  private closed=false;
  constructor(private connection:Pick<BrokerSession,'connect'|'request'>,private budget=HOOK_BUDGET_MS,private namespace:'nxbridge'|'claude'='nxbridge',
    private startup?:(threadId:string,check:()=>void,observe?:(state:Readonly<RegistrationState>)=>void)=>Promise<{disabled:unknown;current:()=>void}>){}
  private recover(threadId:string):void{
    if(this.closed||this.recovery)return;
    this.recovery=setTimeout(()=>{
      this.recovery=undefined;

      void this.bounded(async remaining=>{
        const registration=await this.startup?.(threadId,remaining);
        if(registration?.disabled)return;
        remaining();
        await this.connection.connect();
        await this.connection.request('ping',{}, {timeout:remaining(),beforeSend:()=>{remaining();registration?.current();}});
      },HOOK_BUDGET_MS,undefined,true).then(()=>{this.unhealthy=false;},error=>{
        if(temporary.has(error?.code)||brokerStartBlocked(error))this.recover(threadId);
        else this.unhealthy=false;
      });
    },5000);this.recovery.unref();
  }
  private async bounded<T>(execute:(remaining:()=>number)=>Promise<T>,limit=this.budget,signal?:AbortSignal,background=false):Promise<T>{
    const until=performance.now()+limit;let active=true;
    const remaining=()=>{signal?.throwIfAborted();const left=Math.ceil(until-performance.now());if(!active||this.closed||left<=0)throw new BridgeError('timeout','MCP hook 已到总截止时间，结果尚未确认。');return left;};
    let timer:NodeJS.Timeout|undefined;
    let abort:(()=>void)|undefined;
    try{return await Promise.race([execute(remaining),new Promise<never>((_resolve,reject)=>{
      timer=setTimeout(()=>reject(new BridgeError('timeout','MCP hook 已到总截止时间，结果尚未确认。')),remaining());
      if(background)timer.unref();
      abort=()=>reject(new BridgeError('cancelled','原生宿主已取消本次 hook，结果尚未确认。'));
      signal?.addEventListener('abort',abort,{once:true});
    })]);}
    finally{active=false;clearTimeout(timer);if(abort)signal?.removeEventListener('abort',abort);}
  }
  async run(input:unknown,meta:Record<string,unknown>,requestId:string|number,receipts:Map<string|number,string>,signal?:AbortSignal,mcpForm?:boolean):Promise<unknown>{
    const event=input as Record<string,unknown>|undefined,threadId=meta.threadId;
    if(typeof threadId!=='string'||!threadId||typeof event?.session_id!=='string'||!event.session_id||event.hook_event_name!=='PostToolUse')throw new BridgeError('unverified_identity','隐藏 hook 只接受原生线程的 PostToolUse。');
    if(this.closed||this.unhealthy)return{};
    const started_at=Date.now(),monotonic_start_ms=hookClockMs(),began=performance.now();
    let requesting=false,waiting=!!this.startup,registrationState:Readonly<RegistrationState>|undefined;
    try{return await this.bounded(async remaining=>{
      const projected=hookInput(event,threadId);
      const registration=await this.startup?.(threadId,remaining,state=>{registrationState=state;});
      if(registration?.disabled)return{};
      remaining();
      waiting=false;
      await this.connection.connect();

      for(let attempt=0;;attempt++){
        const params={hook_pid:process.pid,config_home:codexHome(),config_home_explicit:!!process.env.CODEX_HOME,cwd:process.cwd(),started_at,monotonic_start_ms,elapsed_ms:performance.now()-began,
          thread_id:threadId,mcp_namespace:this.namespace,room_capability:1,image_hook_projection:1,...(mcpForm===undefined?{}:{mcp_form:mcpForm}),input:projected};

        const line={jsonrpc:'2.0',id:Number.MAX_SAFE_INTEGER,method:'hook.client.mcp',params,token:'0'.repeat(64)};
        if(Buffer.byteLength(JSON.stringify(line))>IMAGE_LEGACY_MCP_LIMIT.wire_bytes)throw oversized();
        const timeout=remaining();
        let reply;
        try{

          reply=await this.connection.request('hook.client.mcp',params,{timeout,mutation:true,
            beforeSend:()=>{remaining();registration?.current();requesting=true;}});
        }
        catch(error){
          const detail=error as {code?:string;uncertain?:boolean;phase?:string};
          if(detail.uncertain===true)requesting=true;
          else if(detail.uncertain===false&&(detail.phase==='prepare'||['starting','stopping','handoff_retry','rpc_backpressure'].includes(detail.code??'')))
            requesting=false;
          if(detail.code!=='starting'||detail.uncertain!==false)throw error;

          const left=remaining();if(attempt>=2||left<=100)return{};
          await delay(100);continue;
        }
        remaining();if(typeof reply.receipt==='string')receipts.set(requestId,reply.receipt);
        return reply.output??{};
      }
    },this.budget,signal);}catch(error){

      if(waiting&&!registrationState?.connecting)throw error;

      const detail=error as {code?:string;uncertain?:boolean;phase?:string};
      if(!requesting&&detail.code==='uninstalled'&&!detail.uncertain&&detail.phase!=='enqueue')return{};
      if(temporary.has(detail.code??'')||!requesting&&brokerStartBlocked(error)){
        this.unhealthy=true;this.recover(threadId);
        if(!requesting&&!detail.uncertain)return{};

        if(requesting&&error instanceof BridgeError&&error.code==='timeout'&&!(error instanceof DeliveryError))
          throw new DeliveryError(error.code,error.message,true);
      }
      throw error;
    }
  }
  acknowledge(receipt:string):void{
    if(this.closed)return;
    void this.bounded(async remaining=>{await this.connection.connect();await this.connection.request('hook.client.ack',{receipt},{timeout:remaining(),mutation:true,beforeSend:remaining});},500).catch(error=>process.stderr.write('nxbridge hook 回执：'+describeError(error)+'\n'));
  }
  close():void{this.closed=true;clearTimeout(this.recovery);}
}
