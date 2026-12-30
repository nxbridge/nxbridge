import {channel} from 'node:diagnostics_channel';
import {disabledMember} from '../../broker/member-state.js';
import type {BrokerSession} from '../../ipc/ipc.js';
import {codexProcessIdentity,generationFormat} from '../../process/process.js';
import {BridgeError} from '../../shared/errors.js';
import {bridgeHome,codexHome} from '../../shared/local-paths.js';

type Runtime=Awaited<ReturnType<typeof codexProcessIdentity>>;
const identityVerified=channel('nxbridge.mcp.codex.identity');
const TOOL_STARTUP_MS=15000;

export type RegistrationState={connecting:boolean};


export class CodexStartup {
  private runtime?:Promise<Runtime>;
  private verified=false;
  private registering?:{state:RegistrationState;ready:Promise<void>};
  private registered?:'daemon'|'window'|'capabilities';
  private generation=0;
  private closed=false;
  constructor(private options:{
    connection:BrokerSession;
    namespace:'nxbridge'|'claude';
    runtime?:Promise<Runtime>;
    bridge:()=>Promise<{pid:number;procStart:string}>;
    form:()=>boolean|undefined;
  }){this.runtime=options.runtime;}

  get ready():boolean{
    return !!this.registered&&(this.registered!=='window'||this.options.form()===undefined);
  }
  disconnected():void{this.generation++;this.registered=undefined;}
  close():void{this.closed=true;this.disconnected();}

  private async identity(){
    const work=this.runtime??=codexProcessIdentity();
    try{
      const native=await work;
      if(!this.verified&&!this.closed){this.verified=true;identityVerified.publish(undefined);}
      return native;
    }catch(error){if(this.runtime===work)this.runtime=undefined;throw error;}
  }
  private connectionCheck(){
    const generation=this.generation;
    return()=>{
      if(this.closed||this.generation!==generation)throw new BridgeError('disconnected','MCP 启动连接已关闭。');
    };
  }
  private async register(native:Runtime,state:RegistrationState){
    const {connection,namespace,bridge,form}=this.options,current=this.connectionCheck();
    await connection.connect();
    state.connecting=false;
    current();
    if(native.appServer){this.registered='daemon';return;}
    const source=await bridge();
    current();
    const mcpForm=form();

    state.connecting=true;
    await connection.request('window.pending',{mcpNamespace:namespace,
      window:{host:'codex',configHome:codexHome(),configHomeExplicit:!!process.env.CODEX_HOME,pid:native.pid,procStart:native.procStart,generationFormat},
      cwd:process.cwd(),...(native.resumeSessionId?{sessionId:native.resumeSessionId}:{}),bridge:source,
      ...(mcpForm===undefined?{}:{roomCapability:1,mcpForm})},{mutation:true,beforeSend:()=>{state.connecting=false;current();}});
    current();

    this.registered=mcpForm===undefined?'window':'capabilities';
  }
  async ensure(threadId?:string,check?:()=>void,observe?:(state:Readonly<RegistrationState>)=>void){
    const native=await this.identity();
    for(;;){
      check?.();
      if(this.closed)throw new BridgeError('disconnected','MCP 服务已关闭。');

      const disabled=disabledMember(bridgeHome(),{host:'codex',...native,sessionId:threadId??native.resumeSessionId,configHome:codexHome()});
      if(disabled||this.ready)return{native,disabled,current:this.connectionCheck()};
      if(!this.registering){
        const state={connecting:true};
        this.registering={state,ready:this.register(native,state).finally(()=>{this.registering=undefined;})};
      }

      observe?.(this.registering.state);
      await this.registering.ready;
    }
  }


  async forTool(threadId:unknown,signal:AbortSignal){
    const deadline=performance.now()+TOOL_STARTUP_MS;
    const timeout=()=>Object.assign(new BridgeError('timeout','等待 Codex 身份与窗口登记超时，工具未执行。'),
      {model_message:'Codex identity or window registration timed out. Tool did not run.'});
    let active=true,timer:NodeJS.Timeout|undefined,abort:(()=>void)|undefined;
    const check=()=>{
      if(signal.aborted)throw new BridgeError('cancelled','宿主已取消工具调用。');
      if(!active||performance.now()>=deadline)throw timeout();
    };
    check();
    try{
      return await Promise.race([this.ensure(typeof threadId==='string'?threadId:undefined,check),
        new Promise<never>((_resolve,reject)=>{
          timer=setTimeout(()=>reject(timeout()),TOOL_STARTUP_MS);
          abort=()=>reject(new BridgeError('cancelled','宿主已取消工具调用。'));
          signal.addEventListener('abort',abort,{once:true});
        })]);
    }finally{active=false;clearTimeout(timer);if(abort)signal.removeEventListener('abort',abort);}
  }
}
