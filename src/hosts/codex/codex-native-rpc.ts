import { RpcClient, type RpcMessage, type RpcRequestOptions } from '../../ipc/rpc.js';
import { BridgeError, DeliveryError, RuntimeRecoveryHold, describeError } from '../../shared/errors.js';
import { preSubmitError } from '../../storage/storage-errors.js';
import { loadedCodexThreads } from './codex-runtime-work.js';

interface Waiting {nextAt:number;checking:boolean;wedged:boolean;pending:Set<object>}


export async function submitCodexMutation<T>(operation:string,submit:(options:RpcRequestOptions)=>Promise<T>):Promise<T>{
  let submitted=false;
  try{return await submit({mutation:true,writeAhead:()=>{submitted=true;}});}
  catch(error){
    if(submitted)throw error;

    const prior=error as {code?:string;uncertain?:boolean}|undefined;
    if(prior?.uncertain===true)throw Object.assign(new DeliveryError(prior.code??'native_prepare',describeError(error)),{operation,phase:'prepare',cause:error});
    throw preSubmitError(error,operation,'prepare');
  }
}

export function codexStartedTurn(result:{turn?:{id?:unknown}}|undefined):string{
  const id=result?.turn?.id;
  if(typeof id!=='string'||!id)throw new DeliveryError('turn_result_unknown','原生续跑没有返回可核验的轮次。',true);
  return id;
}


function controlThread(method:string,params:unknown):string|undefined{
  const id=(params as {threadId?:unknown}|undefined)?.threadId;
  return typeof id==='string'&&/^(?:turn\/(?:start|steer|interrupt|settings\/update)|thread\/(?:read|resume|unsubscribe|delete|inject_items|name\/set|settings\/update|queue\/[^/]+|backgroundTerminals\/[^/]+))$/.test(method)?id:undefined;
}

export class CodexNativeRpc extends RpcClient {
  private waiting=new Map<string,Waiting>();
  private sealed=false;
  threadGuard?: (method:string,id:string,options:RpcRequestOptions)=>object|true|void;

  constructor(send:(message:RpcMessage)=>void,close:()=>void,endpoint:string,private now=()=>performance.now(),wireGuard?:()=>void){
    super(send,close,endpoint,wireGuard);
    this.on('notification',(message:RpcMessage)=>{
      const id=message.params?.threadId;
      if(typeof id==='string'&&(['thread/unloaded','thread/closed','thread/archived','thread/deleted'].includes(message.method??'')
        ||message.method==='thread/status/changed'&&message.params?.status?.type==='notLoaded'))this.waiting.delete(id);
    });
  }


  seal():void{this.sealed=true;}
  hasHandoffPending():boolean{return [...this.waiting.values()].some(state=>state.checking);}


  resumeForHandoff(args:Record<string,unknown>,options:Required<Pick<RpcRequestOptions,'timeout'|'beforeSend'>>&Pick<RpcRequestOptions,'onResponse'>):Promise<any>{
    return super.request('thread/resume',args,{...options,mutation:true});
  }
  protected override beforeWireSend():void{
    if(this.sealed)throw Object.assign(new BridgeError('handoff_sealed','原协调器已封存，未向原生连接发送请求。'),{phase:'prepare'});
    super.beforeWireSend();
  }


  confirmThreadAbsent(id:string):void{this.waiting.delete(id);this.emit('threadAbsent',id);}

  private hold(state:Pick<Waiting,'wedged'>):RuntimeRecoveryHold{
    return state.wedged
      ?new RuntimeRecoveryHold('native_thread_wedged','后台 Codex 的这个会话卡住了：进程还在，但不再响应这个会话的请求。消息已保留；nxbridge 正在核对它是不是还在干活：没在干活就自动结束并按原会话恢复，可能还在干活就交给搭档决定。')
      :new RuntimeRecoveryHold('native_thread_unconfirmed','发给后台 Codex 的请求还没得到确认；消息已保留，正在重新确认。');
  }

  private async independentEvidence(id:string,state:Waiting,timeout=5000):Promise<void>{
    try{
      const budget=Math.max(1,timeout),deadline=performance.now()+budget;
      const [loaded,turns]=await Promise.allSettled([
        loadedCodexThreads(this,deadline),
        super.request('thread/turns/list',{threadId:id,limit:1,itemsView:'summary'},{timeout:Math.min(1500,budget)}),
      ]);
      if(this.waiting.get(id)!==state||loaded.status!=='fulfilled')return;
      if(!loaded.value.has(id)){this.confirmThreadAbsent(id);return;}
      if(turns.status==='fulfilled'&&Array.isArray(turns.value.data))state.wedged=true;
    }catch{                                }
  }

  override async request<T=any>(method:string,params:unknown={},options:RpcRequestOptions={}):Promise<T>{
    const id=controlThread(method,params);
    if(!id||this.closed)return super.request<T>(method,params,options);
    const permit=this.threadGuard?.(method,id,options);
    let state=this.waiting.get(id);
    if(state){
      if(!state.checking&&this.now()>=state.nextAt){
        state.checking=true;

        try{await this.independentEvidence(id,state,options.timeout);}
        finally{state.checking=false;state.nextAt=this.now()+30000;}
      }
      throw this.hold(state);
    }
    const evidence={};
    const onLateSuccess=permit?()=>{
      try{if(this.closed||this.threadGuard?.(method,id,options)!==permit)return;}catch{return;}
      const current=this.waiting.get(id);
      if(current?.pending.delete(evidence)&&!current.pending.size)this.waiting.delete(id);
    }:undefined;
    try{const result=await super.request<T>(method,params,{...options,onLateSuccess});if(method==='thread/delete')this.confirmThreadAbsent(id);return result;}
    catch(error){
      if((error as BridgeError).code!=='timeout')throw error;

      state=this.waiting.get(id);
      if(!state){
        state={nextAt:this.now()+30000,checking:true,wedged:false,pending:new Set()};
        this.waiting.set(id,state);
        const current=state;
        void this.independentEvidence(id,current).finally(()=>{current.checking=false;});
        this.emit('threadUnconfirmed',id);
      }
      state.pending.add(evidence);

      if(options.mutation)throw error;
      throw this.hold(state);
    }
  }

  override disconnected(reason?:string,code?:string):void{this.waiting.clear();super.disconnected(reason,code);}
}
