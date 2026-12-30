import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {Server} from '@modelcontextprotocol/sdk/server/index.js';
import type {Transport,TransportSendOptions} from '@modelcontextprotocol/sdk/shared/transport.js';
import {ClientCapabilitiesSchema,type ClientCapabilities,type JSONRPCMessage,type JSONRPCRequest,type RequestId,type Result} from '@modelcontextprotocol/sdk/types.js';

const version='2026-07-28',prefix='io.modelcontextprotocol/';
const leaseCapability='codex/connection-lease',leaseKey='codex/connectionLease';
const complete={resultType:'complete'},catalog={...complete,ttlMs:0,cacheScope:'private'};
export function codexTurnId(meta?:Record<string,unknown>){
  const turn=typeof meta?.turnId==='string'?meta.turnId:(meta?.['x-codex-turn-metadata'] as {turn_id?:unknown}|undefined)?.turn_id;
  return typeof turn==='string'?turn:undefined;
}
type Call={
  wireId:RequestId;
  lease?:string;
  params?:JSONRPCRequest['params'];
  form?:{id:RequestId;state:string;key:string};
};



export class CodexMcpTransport<Session> implements Transport {
  onmessage?:Transport['onmessage'];
  onerror?:Transport['onerror'];
  onclose?:Transport['onclose'];
  private legacy=false;
  private discovering?:RequestId;
  private discovery?:Result;
  private initialCapabilities?:ClientCapabilities;
  private leases?:Map<string,Session>;
  private calls=new Map<RequestId,Call>();
  private sequence=0;

  constructor(private wire:Transport,private open:()=>Session,private release:(session:Session)=>void){}
  get sessions(){return this.leases?.values()??[];}
  session(requestId:RequestId){
    const lease=this.calls.get(requestId)?.lease;
    return lease?this.leases?.get(lease):undefined;
  }
  start(){
    this.wire.onclose=()=>{
      this.calls.clear();
      for(const session of this.sessions)this.release(session);
      this.leases?.clear();
      this.onclose?.();
    };
    this.wire.onerror=error=>this.onerror?.(error);
    this.wire.onmessage=(message,extra)=>{
      if(this.legacy){this.onmessage?.(message,extra);return;}
      if(!('method'in message)){

        if(!this.discovery)this.onmessage?.(message,extra);
        return;
      }
      if(!('id'in message)){
        if(this.discovery&&message.method==='notifications/cancelled'){

          for(const [id,call]of this.calls)if(!call.form&&call.wireId===message.params?.requestId){this.cancel(id);break;}
        }else this.onmessage?.(message,extra);
        return;
      }
      this.receive(message);
    };
    return this.wire.start();
  }
  close(){return this.wire.close();}


  client(server:Server,params?:JSONRPCRequest['params']):Pick<Server,'getClientCapabilities'|'elicitInput'>{
    if(!this.discovery)return server;
    const capabilities=params?ClientCapabilitiesSchema.safeParse(params._meta?.[prefix+'clientCapabilities']).data:this.initialCapabilities;
    return{getClientCapabilities:()=>capabilities,elicitInput:(form,options)=>{

      const call=options?.relatedRequestId!==undefined?this.calls.get(options.relatedRequestId):undefined;
      if(call)call.params=params;
      return server.elicitInput(form,options);
    }};
  }
  private reply(id:RequestId,result?:Result){
    const message:JSONRPCMessage=result?{jsonrpc:'2.0',id,result}:
      {jsonrpc:'2.0',id,error:{code:-32602,message:'Codex MCP 请求与当前连接、会话或表单不匹配。'}};
    void this.wire.send(message).catch(error=>this.onerror?.(error));
  }
  private cancel(id:RequestId){
    this.calls.delete(id);
    this.onmessage?.({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id}});
  }
  private receive(message:JSONRPCRequest){
    const {id,method,params={}}=message,meta=params._meta;
    if(method==='server/discover'&&meta?.[prefix+'protocolVersion']===version){
      if(this.discovery)return this.reply(id,this.discovery);
      if(this.discovering!==undefined)return this.reply(id);
      const capabilities=meta[prefix+'clientCapabilities'] as {extensions?:Record<string,unknown>}|undefined;
      if(capabilities?.extensions?.[leaseCapability])this.leases=new Map();
      this.initialCapabilities=ClientCapabilitiesSchema.safeParse(capabilities).data;
      this.discovering=id;

      this.onmessage?.({jsonrpc:'2.0',id,method:'initialize',params:{protocolVersion:version,
        clientInfo:meta[prefix+'clientInfo'],capabilities:{...capabilities,elicitation:{form:{}}}}});
      return;
    }
    if(!this.discovery){
      if(method==='initialize')this.legacy=true;
      this.onmessage?.(message);
      return;
    }
    if(method==='initialize')return this.reply(id);
    if(this.leases&&(method==='codex/connection/open'||method==='codex/connection/release')){
      const lease=params.leaseId;
      if(typeof lease!=='string'||!lease)return this.reply(id);
      if(method==='codex/connection/open'){
        if(!this.leases.has(lease))this.leases.set(lease,this.open());
      }else{
        const session=this.leases.get(lease);
        this.leases.delete(lease);
        for(const [key,call]of this.calls)if(call.lease===lease)this.cancel(key);
        if(session!==undefined)this.release(session);
      }
      return this.reply(id,complete);
    }
    const lease=meta?.[leaseKey];
    if(method==='tools/call'&&this.leases&&(typeof lease!=='string'||!this.leases.has(lease)))return this.reply(id);
    if(method==='tools/call'&&('requestState'in params||'inputResponses'in params)){

      const call=[...this.calls.values()].find(item=>item.form&&item.form.state===params.requestState);
      if(!call?.form||!call.params)return this.reply(id);
      const form=call.form,answer=(params.inputResponses as Record<string,unknown>|undefined)?.[form.key];
      if(!answer||typeof answer!=='object'||Array.isArray(answer)||call.params.name!==params.name||
        !isDeepStrictEqual(call.params.arguments,params.arguments)||
        codexTurnId(call.params._meta)!==codexTurnId(meta)||
        [leaseKey,'threadId','sessionId','callId'].some(key=>call.params?._meta?.[key]!==meta?.[key]))return this.reply(id);
      call.form=undefined;
      call.wireId=id;
      this.onmessage?.({jsonrpc:'2.0',id:form.id,result:answer as Result});
      return;
    }

    const key='nxbridge-call-'+(++this.sequence);
    this.calls.set(key,{wireId:id,lease:typeof lease==='string'?lease:undefined});
    this.onmessage?.({...message,id:key});
  }

  async send(message:JSONRPCMessage,options?:TransportSendOptions){
    if(this.discovering!==undefined&&'id'in message&&message.id===this.discovering){
      this.discovering=undefined;
      if('result'in message){
        const {serverInfo,capabilities,instructions}=message.result;
        this.discovery={...catalog,supportedVersions:[version],instructions,
          capabilities:this.leases?{...capabilities as object,extensions:{[leaseCapability]:{}}}:capabilities,
          _meta:{[prefix+'serverInfo']:serverInfo}};
        this.onmessage?.({jsonrpc:'2.0',method:'notifications/initialized'});
        return this.wire.send({...message,result:this.discovery});
      }
    }
    if(!this.discovery)return this.wire.send(message,options);
    if('method'in message){
      const requestId=options?.relatedRequestId,call=requestId!==undefined?this.calls.get(requestId):undefined;
      if(message.method==='notifications/cancelled'){

        if(requestId!==undefined&&call?.form&&call.form.id===message.params?.requestId)this.calls.delete(requestId);
        return;
      }
      if(message.method!=='elicitation/create'||!('id'in message)||!call||call.form)
        throw Error('共享 Codex 连接缺少原始表单请求。');

      const state=randomUUID(),key='form-'+message.id;
      call.form={id:message.id,state,key};
      return this.wire.send({jsonrpc:'2.0',id:call.wireId,result:{resultType:'input_required',requestState:state,
        inputRequests:{[key]:{method:message.method,params:message.params}}}});
    }
    if(message.id===undefined)return;
    const call=this.calls.get(message.id);

    if(!call)return;
    this.calls.delete(message.id);
    if(call.form)return;
    message={...message,id:call.wireId};
    if('result'in message)message={...message,result:{...message.result,...('tools'in message.result?catalog:complete)}};
    return this.wire.send(message,options);
  }
}
