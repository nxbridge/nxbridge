import { EventEmitter } from 'node:events';
import {DeliveryError,continuationRepairFields,describeError} from '../shared/errors.js';
import {parseCodexNativeWorkBlocker} from '../shared/codex-native-work.js';
import {preSubmitError} from '../storage/storage-errors.js';
import {parseCustodyPrepareReason} from '../shared/custody-rejection.js';
import {HOSTS} from '../shared/host-metadata.js';

export interface RpcMessage { jsonrpc?: string; id?: string | number; method?: string; params?: any; result?: any; error?: {code: number|string;message:string;data?:unknown} }
export interface RpcRequestOptions { timeout?:number;mutation?:boolean;maxBytes?:number;beforeSend?:()=>void;writeAhead?:()=>void;onResponse?:()=>void;onLateSuccess?:()=>void }
const circuits=new Map<string,{code:string;message:string;until:number}>();
const MAX_LATE_REPLIES=64;
const circuitKey=(endpoint:string,method:string,params:any)=>JSON.stringify([endpoint,method,params?.threadId??'']);
export function clearRpcFaults(endpoint:string):void{for(const key of circuits.keys())if(JSON.parse(key)[0]===endpoint)circuits.delete(key);}


export class RpcClient extends EventEmitter {
  private sequence=0;
  private pending=new Map<string|number,{resolve:(v:any)=>void;reject:(e:unknown)=>void;timer:NodeJS.Timeout;mutation:boolean;method:string;key?:string;maxBytes:number;onResponse?:()=>void}>();
  private late=new Map<string|number,()=>void>();
  readonly metrics={responses:0,bytes:0,parseMs:0,largestBytes:0,timeouts:0,rejected:0};
  closed=false;
  constructor(private sendWire:(message:RpcMessage)=>void,private closeWire:()=>void,readonly endpoint?:string,private wireGuard?:()=>void) { super(); }
  protected beforeWireSend():void{this.wireGuard?.();}
  receiveText(text:string,measure=true):boolean{
    let message:RpcMessage;const at=performance.now();
    try{message=JSON.parse(text);if(!message||typeof message!=='object'||Array.isArray(message))return false;}catch{return false;}
    try{this.receive(message,measure?{bytes:Buffer.byteLength(text),parseMs:performance.now()-at}:undefined);}
    catch(error){const diagnostic='原生 '+(message.method??'响应')+' 处理失败：'+describeError(error);if(!this.emit('diagnostic',diagnostic))process.stderr.write(diagnostic+'\n');}
    return true;
  }
  receive(message:RpcMessage,measurement?:{bytes:number;parseMs:number}):void {
    if(measurement){this.metrics.responses++;this.metrics.bytes+=measurement.bytes;this.metrics.parseMs+=measurement.parseMs;this.metrics.largestBytes=Math.max(this.metrics.largestBytes,measurement.bytes);}
    if(message.id!==undefined&&!message.method){
      const pending=this.pending.get(message.id);
      if(!pending){
        const late=this.late.get(message.id);this.late.delete(message.id);
        if(late&&!message.error)late();
        return;
      }
      this.pending.delete(message.id);clearTimeout(pending.timer);
      if(measurement&&measurement.bytes>pending.maxBytes){
        const fault={code:'response_too_large',message:pending.method+' 响应超过读取预算，已停止同类重试。',until:Date.now()+900000};if(pending.key)circuits.set(pending.key,fault);pending.reject(new DeliveryError(fault.code,fault.message,pending.mutation));return;
      }
      if(message.error){
        if(pending.key&&String(message.error.code)==='-32601')circuits.set(pending.key,{code:String(message.error.code),message:message.error.message,until:Date.now()+900000});
        const data=message.error.data as {model_message?:string;user_text?:string;host?:unknown;recoverable?:unknown;uncertain?:boolean;issues?:unknown[];phase?:string;operation?:string;sqliteCode?:number;enable_command?:string;restartPhase?:string;restartMaintenanceResumeSubmitted?:boolean;restartBlocker?:{pid:number;procStart:string;image?:string};nativeWorkBlocker?:unknown;handoffReason?:unknown}|undefined;
        const host=HOSTS.find(host=>host===data?.host);
        const display={...(typeof data?.model_message==='string'?{model_message:data.model_message}:{}),...(typeof data?.user_text==='string'?{user_text:data.user_text}:{}),...(host?{host}:{}),...(message.error.code==='stale_context'&&data?.recoverable===true?{recoverable:true}:{})};
        const nativeWorkBlocker=parseCodexNativeWorkBlocker(data?.nativeWorkBlocker);
        const restartMaintenanceResumeSubmitted=(pending.method==='codex.restart'||pending.method==='codex.restart.result')&&data?.restartMaintenanceResumeSubmitted===true;
        const blocker=data?.restartBlocker,restartBlocker=blocker&&Number.isSafeInteger(blocker.pid)&&blocker.pid>0&&typeof blocker.procStart==='string'&&blocker.procStart?{pid:blocker.pid,procStart:blocker.procStart,...(typeof blocker.image==='string'?{image:blocker.image}:{})}:undefined;

        const handoffReason=pending.method==='broker.handoff.prepare'&&message.error.code==='handoff_rejected'&&Object.hasOwn(data??{},'handoffReason')?parseCustodyPrepareReason(data?.handoffReason)??null:undefined;
        const repair=message.error.code==='continuation_pair_conflict'?continuationRepairFields(data):{};
        pending.reject(Object.assign(new DeliveryError(String(message.error.code),message.error.message,data?.uncertain===true),Array.isArray(data?.issues)?{issues:data.issues}:{},{...display,...repair,...(typeof data?.enable_command==='string'?{enable_command:data.enable_command}:{}),...(data?.restartPhase==='before_stop'?{restartPhase:data.restartPhase}:{}),...(restartMaintenanceResumeSubmitted?{restartMaintenanceResumeSubmitted:true}:{}),...(restartBlocker?{restartBlocker}:{}),...(nativeWorkBlocker?{nativeWorkBlocker}:{}),...(handoffReason!==undefined?{handoffReason}:{}),...(data?.phase==='prepare'||data?.phase==='enqueue'?{phase:data.phase}:{}),...(data?.operation?{operation:data.operation}:{}),...(data?.sqliteCode===undefined?{}:{sqliteCode:data.sqliteCode})}));
      }else try{pending.onResponse?.();pending.resolve(message.result);}catch(error){pending.reject(error);}
    }else if(message.method)this.emit(message.id===undefined?'notification':'request',message);
  }
  request<T=any>(method:string,params:unknown={},options:RpcRequestOptions={}):Promise<T>{
    if(this.closed)return Promise.reject(Object.assign(new DeliveryError('disconnected','连接已关闭。'),{phase:'prepare'}));
    const key=this.endpoint&&!options.mutation?circuitKey(this.endpoint,method,params):undefined;let blocked=key?circuits.get(key):undefined;
    if(blocked&&blocked.until<=Date.now()){circuits.delete(key!);blocked=undefined;}
    if(blocked){this.metrics.rejected++;return Promise.reject(new DeliveryError(blocked.code,blocked.message));}
    if(this.endpoint&&this.pending.size>=16){this.metrics.rejected++;return Promise.reject(Object.assign(new DeliveryError('rpc_backpressure','原生请求队列已满，稍后自动重试。'),{phase:'prepare'}));}
    const id=++this.sequence;
    return new Promise((resolve,reject)=>{
      try{options.beforeSend?.();this.beforeWireSend();options.writeAhead?.();}
      catch(error){reject(preSubmitError(error,method,'prepare'));return;}
      const timer=setTimeout(()=>{
        this.pending.delete(id);
        if(options.onLateSuccess){
          this.late.set(id,options.onLateSuccess);

          while(this.late.size>MAX_LATE_REPLIES)this.late.delete(this.late.keys().next().value!);
        }
        this.metrics.timeouts++;reject(new DeliveryError('timeout',`${method} 等待确认超时。`,options.mutation??false));
      },options.timeout??15000);
      this.pending.set(id,{resolve,reject,timer,mutation:options.mutation??false,method,key,maxBytes:options.maxBytes??4*1024*1024,onResponse:options.onResponse});
      try{this.sendWire({jsonrpc:'2.0',id,method,params});}catch(error){
        clearTimeout(timer);this.pending.delete(id);
        reject(new DeliveryError('disconnected',error instanceof Error?error.message:String(error),options.mutation??false));
      }
    });
  }
  notify(method:string,params:unknown={}):void {if(!this.closed){this.beforeWireSend();this.sendWire({jsonrpc:'2.0',method,params});}}
  respond(id:string|number,result:unknown):void {if(!this.closed){this.beforeWireSend();this.sendWire({jsonrpc:'2.0',id,result});}}
  disconnected(reason='连接已断开。',code='disconnected'):void {
    if(this.closed)return;this.closed=true;

    for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(Object.assign(new DeliveryError(code,reason,p.mutation),{operation:p.method}));}
    while(circuits.size>256)circuits.delete(circuits.keys().next().value!);
    this.pending.clear();this.late.clear();this.emit('disconnected');
  }
  close():void {this.disconnected();this.closeWire();}
}
