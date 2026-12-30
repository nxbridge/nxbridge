import {randomUUID} from 'node:crypto';
import type {Socket} from 'node:net';
import {createLocalConnection} from '../../ipc/local-connection.js';
import {DeliveryError} from '../../shared/errors.js';
import type {AgyHolderEvent,AgyHolderFlight,AgyHolderQuery,AgyHolderState} from './holder-stream.js';
import {
  AGY_HOLDER_PROTOCOL,agyHolderAddress,agyProof,matchesProof,receiveFrames,sendFrame,
  type AgyAttach,type AgyBrokerIdentity,type AgyChallenge,type AgyHolderDescriptor,type AgyHolderOperation,
  type AgyTransportValue,type AgyWireCommand,type AgyWireSnapshot,
} from './holder-transport-channel.js';
import {agyFrame,AgyRpcError,type AgyInbound,type AgyRpcCall,type AgyStdio} from './stdio.js';

export type {AgyWireSnapshot} from './holder-transport-channel.js';
export type AgyWireValue={inbound?:AgyInbound;result?:unknown;error?:Error};
export type AgyWireEvent=AgyHolderEvent<AgyWireValue>;
export interface AgyWire extends Pick<AgyStdio,'request'|'notify'|'onDisconnect'|'disconnect'|'close'|'contained'|'permission'|'closed'> {
  child:{pid?:number};
  onInbound?:(message:AgyInbound,promptId?:number)=>void;
  respond(id:string|number,result:unknown,requestSeq?:number):Promise<void>;
  reject(id:string|number,code:number,message:string,requestSeq?:number):Promise<void>;
}

interface ConnectOptions extends AgyHolderDescriptor {
  broker:AgyBrokerIdentity;
  access?:AgyHolderState['access'];
  timeout?:number;
  currentBuildId?:string;
}
interface Callbacks {

  onEvent:(event:AgyWireEvent)=>void|false|Promise<unknown>;
  onDetached:(error:Error)=>void;
  onProgress?:(flight:AgyHolderFlight)=>void;
}
type OnResponse=(result:unknown,error?:AgyRpcError)=>void;

export type AgySubmitGuard=()=>void|(()=>void);
interface QueuedCommand {
  id:number;
  command:AgyWireCommand;
  prefix?:number;
  beforeSubmit?:AgySubmitGuard;
  rollback?:ReturnType<AgySubmitGuard>;
}
const lost=()=>new DeliveryError('agy_holder_detached','AGY 持有进程的控制连接已断开。',true);
const disconnected=()=>new DeliveryError('agy_disconnected','AGY 原生连接已经关闭。',true);
const refused=()=>new DeliveryError('agy_holder_fenced','AGY 请求的持有权限已改变。');
const notReceived=()=>new DeliveryError('agy_not_received','AGY 原生请求未受理。');

function deferred<T>(){
  let resolve!:(value:T)=>void,reject!:(error:Error)=>void;
  const promise=new Promise<T>((ok,fail)=>{resolve=ok;reject=fail;});
  void promise.catch(()=>{});
  return{promise,resolve,reject};
}
function pending(onResponse?:OnResponse){
  const written=deferred<void>(),response=deferred<unknown>();
  return{written,response,onResponse,call:{written:written.promise,response:response.promise}};
}
function restore(event:AgyHolderEvent<AgyTransportValue>):AgyWireEvent{
  if(event.kind==='written')return event;
  const {error,...fields}=event.value;
  const failure=error?.rpc?new AgyRpcError(error.rpc.rpcCode,undefined,undefined,error.rpc):
    error?new DeliveryError(error.code,'AGY ACP 请求未完成。',error.uncertain):undefined;
  return{...event,value:failure?{...fields,error:failure}:fields};
}


export class AgyHolderWire implements AgyWire {
  readonly child:{pid:number};
  onInbound?:AgyWire['onInbound'];
  onDisconnect?:(error:Error)=>void;
  private callbacks?:Callbacks;
  private failure?:Error;
  private interrupt?:Error;
  private ended=false;
  private stopped=false;
  private processing?:NodeJS.Timeout;
  private closing?:Promise<void>;
  private lastId:number;
  private nextNative:number;
  private exitAck?:ReturnType<typeof deferred<void>>;
  private rpcId=0;
  private confirmed:number;
  private received:number;
  private head?:AgyWireEvent;
  private progress?:AgyHolderFlight;
  private waitingFor=0;
  private sending=false;
  private drained?:ReturnType<typeof deferred<void>>;
  private readonly requests=new Map<string|number,number>();
  private readonly restored=new Set<number>();
  private readonly calls=new Map<number,ReturnType<typeof pending>>();
  private readonly queue:QueuedCommand[]=[];
  private readonly replies=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();

  constructor(private socket:Socket,readonly snapshot:AgyWireSnapshot,pid:number,private timeout:number,
    readonly holder?:AgyHolderDescriptor['holder']){
    this.child={pid};
    this.confirmed=this.received=snapshot.ack;
    this.lastId=snapshot.lastCommand;
    this.nextNative=snapshot.nativeNextId;
    if(snapshot.closed&&snapshot.issued>snapshot.ack)this.exitAck=deferred<void>();
    for(const request of snapshot.requests)this.requests.set(request.nativeId,request.seq);
    for(const command of snapshot.inFlight)this.restored.add(command.id);
    socket.on('close',()=>this.detach());
    socket.on('drain',()=>this.pump());
  }

  get permission(){return this.snapshot.permission;}
  get contained(){return this.snapshot.contained;}
  get nextId(){return this.lastId+1;}
  get prefixConfirmed(){return this.confirmed>=this.snapshot.issued;}
  async verifyIdle(sessionId:string):Promise<boolean>{
    if(!this.snapshot.guardedRearm||!this.quiet)return false;
    const ack=this.received;
    return await this.rpc<boolean>({op:'idle',sessionId,ack})===true&&this.quiet&&this.received===ack;
  }
  get quiet(){
    return !this.closed&&this.snapshot.access==='control'&&this.prefixConfirmed&&this.confirmed===this.received&&
      !this.head&&!this.requests.size&&!this.restored.size&&!this.calls.size&&!this.queue.length;
  }
  get closed(){return this.ended||this.detached;}
  get detached(){return !!this.failure;}


  activate(callbacks:Callbacks):void{
    if(this.callbacks)throw refused();
    this.callbacks=callbacks;
    if(this.failure){callbacks.onDetached(this.failure);return;}
    try{
      if(this.head)this.dispatch(this.head);
      if(this.progress)callbacks.onProgress?.(this.progress);
    }catch(error){this.detach();throw error;}
  }

  receive(frame:Record<string,unknown>):void{
    if(this.detached)return;
    switch(frame.type){
      case 'answer':{
        const rpc=frame.rpc as number,reply=this.replies.get(rpc);
        if(!reply)throw refused();
        clearTimeout(reply.timer);this.replies.delete(rpc);reply.resolve(frame.value);
        return;
      }
      case 'event':{
        const event=restore(frame.event as AgyHolderEvent<AgyTransportValue>);
        if(this.head||event.generation!==this.snapshot.generation||event.seq!==this.received+1)throw refused();
        this.received=event.seq;this.head=event;
        if(event.kind==='exit')this.exitAck??=deferred<void>();
        if(this.callbacks){
          try{this.dispatch(event);}
          catch{this.detach();}
        }
        return;
      }
      case 'progress':
        this.progress=frame.flight as AgyHolderFlight;
        this.callbacks?.onProgress?.(this.progress);
        return;
      default:throw refused();
    }
  }

  private dispatch(event:AgyWireEvent):void{

    this.processing=setTimeout(()=>this.detach(),Math.max(this.timeout,30_000));


    const request=event.kind==='inbound'?event.value.inbound?.id:undefined;
    const obsolete=request!==undefined&&event.seq<=this.snapshot.issued&&
      !this.snapshot.requests.some(row=>row.seq===event.seq&&row.replying===undefined);
    if(request!==undefined&&!obsolete)this.requests.set(request,event.seq);
    const handled=this.callbacks!.onEvent(event);
    if(handled)void handled.catch(()=>this.detach());
    if(this.detached)return;
    if(event.kind==='inbound'){
      const message=event.value.inbound!;
      if(handled!==false&&!obsolete)this.onInbound?.(message,event.promptId);
      return;
    }
    if(event.kind==='exit'){

      for(const {id,rollback} of this.queue){
        if(!this.calls.has(id)||event.commands.some(command=>command.id===id))continue;
        rollback?.();
        this.failCommand(id,notReceived());
      }
      this.end(this.interrupt??event.value.error??disconnected());
      return;
    }
    const command=event.command,call=this.calls.get(command.id);
    if(event.kind!=='written'||command.kind==='reply'||command.kind==='notify')this.restored.delete(command.id);
    if(command.kind==='reply')this.forget(command.requestSeq);
    if(event.kind==='written'){
      call?.written.resolve();
      if(command.kind==='notify'||command.kind==='reply'){
        call?.response.resolve(undefined);this.calls.delete(command.id);
      }
      return;
    }
    for(const seq of event.closedRequests)this.forget(seq);
    if(command.kind==='prompt')this.progress=undefined;
    if(!call)return;
    this.calls.delete(command.id);
    const {result,error}=event.value;
    if(command.state==='submitted'||event.kind==='result'||error instanceof AgyRpcError||!error)call.written.resolve();
    else call.written.reject(error??lost());
    try{
      if(event.kind==='result'||error instanceof AgyRpcError||!error)call.onResponse?.(result,error as AgyRpcError|undefined);
    }catch(failure){call.response.reject(failure as Error);return;}
    if(error)call.response.reject(error);else call.response.resolve(result);
  }

  private forget(seq:number):void{
    for(const [id,current] of this.requests)if(current===seq){this.requests.delete(id);break;}
  }

  private rpc<T>(operation:AgyHolderOperation):Promise<T>{
    if(this.failure)return Promise.reject(this.failure);
    const rpc=++this.rpcId,{generation,lease}=this.snapshot;
    return new Promise<T>((resolve,reject)=>{

      const timeout=operation.op==='close'||operation.op==='retire'?Math.max(this.timeout,12_000):this.timeout;
      const timer=setTimeout(()=>this.detach(),timeout);
      this.replies.set(rpc,{resolve:value=>resolve(value as T),reject,timer});
      try{sendFrame(this.socket,{generation,lease,rpc,operation});}catch{this.detach();}
    });
  }

  inbound(seq:number):Promise<AgyInbound|undefined>{
    return this.rpc({op:'inbound',seq});
  }

  async query(id:number):Promise<AgyHolderQuery<AgyWireValue>>{
    const value=await this.rpc<AgyHolderQuery<AgyTransportValue>>({op:'query',id});
    return'event'in value?{...value,event:restore(value.event)}:value;
  }


  async confirm(seq:number):Promise<void>{
    if(!this.callbacks||this.head?.seq!==seq)throw refused();
    const exit=this.head.kind==='exit';
    clearTimeout(this.processing);
    this.head=undefined;
    if(!await this.rpc<boolean>({op:'confirm',seq})){this.detach();throw refused();}
    this.confirmed=seq;
    if(exit)this.exitAck?.resolve();
    this.pump();
  }

  resume(id:number,onResponse?:OnResponse):AgyRpcCall{
    if(this.detached||this.calls.has(id)||!Number.isSafeInteger(id)||id<1||id>this.snapshot.lastCommand)throw refused();
    const call=pending(onResponse);
    if(this.snapshot.inFlight.some(command=>command.id===id&&command.state==='submitted'))call.written.resolve();
    this.calls.set(id,call);
    return call.call;
  }

  private submit(command:AgyWireCommand,onResponse?:OnResponse,prefix?:number,beforeSubmit?:AgySubmitGuard):AgyRpcCall{
    if(this.closed)throw this.failure??lost();
    if(this.snapshot.access!==(command.kind==='withdraw'?'departed':'control'))throw refused();

    if(command.kind==='request'){
      agyFrame({id:this.nextNative,method:command.method,params:command.params});
      this.nextNative++;
    }else if(command.kind==='notify')agyFrame({method:command.method,params:command.params});
    else if(command.kind==='reply')agyFrame({id:command.nativeId,result:command.result,error:command.error});
    const id=++this.lastId,call=pending(onResponse);
    this.calls.set(id,call);
    this.queue.push({id,command,prefix,beforeSubmit});
    this.pump();
    return call.call;
  }


  async accepted():Promise<void>{
    if(this.queue.length)await (this.drained??=deferred<void>()).promise;
    if(this.closed)throw this.failure??lost();
  }

  private pump():void{
    const item=this.queue[0];
    if(!item||this.closed||this.sending||this.waitingFor>this.confirmed||this.head||this.socket.writableNeedDrain)return;
    this.sending=true;
    const {prefix,id,command}=item;

    let declined:Error|undefined;
    if(prefix!==undefined&&prefix!==this.received)declined=notReceived();
    else try{item.rollback=item.beforeSubmit?.();}
    catch(error){declined=error instanceof Error?error:refused();}
    const submitted=declined?Promise.resolve('not_received' as const):
      this.rpc<'accepted'|'refused'|'not_received'|number>({op:'submit',id,command});
    void submitted.then(result=>{
      if(this.closed)return;
      const {rollback}=item;
      item.rollback=undefined;

      if(prefix!==undefined&&typeof result==='number')result='not_received';
      if(result==='not_received'||typeof result==='number')rollback?.();
      if(result==='not_received'){
        this.failCommand(item.id,declined??notReceived());
        if(this.queue.length!==1){this.detach();return;}

        this.lastId--;
        if(item.command.kind==='request')this.nextNative--;
      }
      if(result==='accepted'||result==='not_received'){
        this.queue.shift();
        if(!this.queue.length){this.drained?.resolve();this.drained=undefined;}
      }
      else if(typeof result==='number')this.waitingFor=result;
      else{this.detach();return;}
      this.sending=false;
      this.pump();
    }).catch(()=>this.detach());
  }

  request(method:string,params:unknown,timeout?:number,onResponse?:OnResponse,handoff?:true,beforeSubmit?:AgySubmitGuard):AgyRpcCall{
    return this.submit({kind:'request',method,params,timeout,handoff},onResponse,undefined,beforeSubmit);
  }
  closeSessionIfQuiet(sessionId:string,timeout:number):AgyRpcCall{
    if(!this.quiet)throw notReceived();
    return this.submit({kind:'request',method:'session/close',params:{sessionId},timeout},undefined,this.received);
  }
  async notify(method:string,params:unknown):Promise<void>{
    return this.submit({kind:'notify',method,params}).written;
  }
  async respond(id:string|number,result:unknown,requestSeq=this.requests.get(id)):Promise<void>{
    if(requestSeq===undefined||requestSeq!==this.requests.get(id))throw notReceived();
    return this.submit({kind:'reply',nativeId:id,requestSeq,result}).written;
  }
  async withdraw(requestSeq:number):Promise<void>{
    return this.submit({kind:'withdraw',requestSeq}).written;
  }
  async reject(id:string|number,code:number,message:string,requestSeq=this.requests.get(id)):Promise<void>{
    if(requestSeq===undefined||requestSeq!==this.requests.get(id))throw refused();
    return this.submit({kind:'reply',nativeId:id,requestSeq,error:{code,message}}).written;
  }

  private failCommand(id:number,error:Error):void{
    const call=this.calls.get(id);
    call?.written.reject(error);call?.response.reject(error);
    this.calls.delete(id);
  }
  private failCalls(error:Error):void{
    for(const call of this.calls.values()){call.written.reject(error);call.response.reject(error);}
    this.calls.clear();this.queue.length=0;
    this.drained?.reject(error);this.drained=undefined;
  }
  private end(error:Error):void{
    if(this.ended)return;
    this.ended=true;
    this.failCalls(error);
    this.onDisconnect?.(error);
  }
  detach():void{
    if(this.failure)return;
    clearTimeout(this.processing);
    const error=this.failure=lost();
    this.socket.destroy();
    this.exitAck?.reject(error);
    for(const reply of this.replies.values()){clearTimeout(reply.timer);reply.reject(error);}
    this.replies.clear();
    this.failCalls(error);
    if(!this.stopped)this.callbacks?.onDetached(error);
  }
  disconnect(error:Error=disconnected()):void{

    this.interrupt=error;
    void this.close().catch(()=>this.detach());
  }
  async retire(endedSession?:string):Promise<boolean>{

    if(this.head)return false;
    const retired=await this.rpc<boolean|{reason:'unacked'|'busy'|'superseded'}>({op:'retire',ack:this.received,endedSession})===true;
    if(retired){this.stopped=true;this.end(disconnected());}
    return retired;
  }
  private async waitForExit():Promise<void>{
    if(this.failure)throw this.failure;
    if(!this.callbacks){this.detach();throw refused();}
    const timer=setTimeout(()=>this.detach(),Math.max(this.timeout,12_000));
    try{await (this.exitAck??=deferred<void>()).promise;}
    finally{clearTimeout(timer);}
  }
  private async closeAfterExit(rearm?:{sessionId:string;ack:number}):Promise<void>{
    if(this.snapshot.access!=='control')throw refused();
    if(this.exitAck)await this.waitForExit();
    const result=await this.rpc<boolean|'busy'>({op:'close',rearm});
    if(result==='busy')throw notReceived();
    if(!result){


      await this.waitForExit();
      if(!await this.rpc<boolean>({op:'close'}))throw refused();
    }
    this.stopped=true;
    this.end(disconnected());
  }
  close():Promise<void>{
    return this.closing??=this.closeAfterExit().catch(error=>{this.closing=undefined;throw error;});
  }
  async rearm(sessionId:string):Promise<void>{
    if(!this.snapshot.guardedRearm||!this.quiet||this.closing)throw notReceived();
    this.closing=this.closeAfterExit({sessionId,ack:this.received});
    try{await this.closing;}catch(error){this.closing=undefined;throw error;}
  }
}

export function connectAgyHolder(options:ConnectOptions):Promise<AgyHolderWire>{
  const {home,generation,broker,access='control',currentBuildId=options.buildId,timeout=5000}=options;
  return new Promise<AgyHolderWire>((resolve,reject)=>{
    const socket=createLocalConnection(agyHolderAddress(home,generation));
    const attach={broker,access,currentBuildId,nonce:randomUUID()} satisfies AgyAttach;
    let challenge:AgyChallenge|undefined,wire:AgyHolderWire|undefined;
    const timer=setTimeout(()=>{socket.destroy();reject(lost());},timeout);
    socket.once('close',()=>{clearTimeout(timer);if(!wire)reject(lost());});
    receiveFrames(socket,()=>!!challenge,frame=>{
      if(wire){wire.receive(frame);return;}
      if(!challenge){
        challenge=frame as unknown as AgyChallenge;
        if(challenge.version!==AGY_HOLDER_PROTOCOL||challenge.generation!==generation||
          !Number.isSafeInteger(challenge.lease)||typeof challenge.nonce!=='string')throw refused();
        sendFrame(socket,{version:AGY_HOLDER_PROTOCOL,attach,proof:agyProof('broker',options,challenge,attach)});
        return;
      }
      const snapshot=frame.snapshot as AgyWireSnapshot;
      if(frame.type!=='attached'||!matchesProof(frame.proof,agyProof('holder',options,challenge,attach))||
        snapshot.generation!==generation||snapshot.lease!==challenge.lease+1||snapshot.access!==access)throw refused();
      clearTimeout(timer);
      const {pid,startedAt,generationFormat}=options.holder;
      wire=new AgyHolderWire(socket,snapshot,options.native.pid,timeout,{pid,startedAt,generationFormat});
      resolve(wire);
    });
  });
}
