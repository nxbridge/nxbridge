import {randomUUID} from 'node:crypto';
import type {AgyFormValue,AgyNativeDecision} from '../../hosts/agy/contracts.js';
import {decisionResult} from '../../hosts/agy/protocol.js';
import {BridgeError} from '../../shared/errors.js';
import type {Store} from '../../storage/store.js';
import type {Actor,Peer} from '../../types.js';
import {memberEnabled} from '../member-control.js';
import {permissionMessage,permissionOptionLabels,PERMISSION_FIELD_TITLE} from '../../integration/room-copy.js';
import type {AgyNativeUserPort,AgyUserOrigin} from './agy-user-requests.js';
import type {NativeUserInput,UserWindowOrigin} from '../../shared/native-user.js';
import {currentMemberEndpoint,observedMemberFacts} from './member-facts.js';
import {roomMemberName} from './presentation.js';

type RequestInput=NativeUserInput;
interface FormLease {id:string;expiresAt:number}
interface Pending extends RequestInput {
  id:string;
  membershipId:string;
  lease?:FormLease;
  nativeFormRequired?:true;
  settle?:(decision:AgyNativeDecision)=>void;
  finish(value:AgyNativeDecision|undefined):void;
}

const FORM_LEASE_MS=60_000;
const expired=()=>new BridgeError('native_request_expired','原生请求已结束，或当前窗口的表单租约已失效。');

export function sameUserOrigin(a:UserWindowOrigin,b:UserWindowOrigin):boolean{
  return a.peerId===b.peerId&&a.sessionId===b.sessionId&&a.endpointEpoch===b.endpointEpoch&&
    a.bindingEpoch===b.bindingEpoch&&a.membershipId===b.membershipId;
}

export function currentUserMembership(store:Store,origin:UserWindowOrigin,roomId:string):string|undefined{
  const peer=store.getPeer(origin.peerId),room=store.cooperationFor(origin.peerId);
  if(!peer||peer.owner!=='user'||peer.host==='agy'||!['root','fork'].includes(peer.kind)||peer.sessionId!==origin.sessionId||
    peer.state==='offline'||peer.state==='paused'||!memberEnabled(store,peer)||room?.id!==roomId||room.paused)return;
  const endpoint=currentMemberEndpoint(store,peer);
  if(!endpoint||endpoint.epoch!==origin.endpointEpoch||endpoint.bindingEpoch!==origin.bindingEpoch||
    origin.membershipId!==undefined&&origin.membershipId!==room.membershipId)return;
  return room.membershipId??undefined;
}

export function observedUserOrigin(store:Store,peerId:string,roomId:string):UserWindowOrigin|undefined{
  const peer=store.getPeer(peerId),endpoint=peer&&currentMemberEndpoint(store,peer);
  if(!peer?.sessionId||!endpoint||observedMemberFacts(store,peer).user_window!=='here')return;
  const origin={peerId,sessionId:peer.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:store.bindings.current(peerId)?.epoch,
    membershipId:store.cooperationFor(peerId)?.membershipId??undefined};
  return currentUserMembership(store,origin,roomId)?origin:undefined;
}


export function questionPresentationSurface(store:Store,peer:Peer,localTool=false):'claude'|'mcp'{
  const native=currentMemberEndpoint(store,peer)?.nativeSession;
  return peer.host==='claude'&&(localTool||!native?.userSurface||native.interactive===true)?'claude':'mcp';
}


export function nativeRequestOrigin(store:Store,roomId:string,canShowForm:(peer:Peer)=>boolean,preferred?:UserWindowOrigin):UserWindowOrigin|undefined{
  const original=preferred&&currentUserMembership(store,preferred,roomId)?preferred:undefined;
  if(original&&canShowForm(store.peer(original.peerId)))return original;
  const origins=store.cooperationMembers(roomId).flatMap(id=>observedUserOrigin(store,id,roomId)??[]);
  const capable=origins.filter(origin=>canShowForm(store.peer(origin.peerId)));
  return capable.length===1?capable[0]:capable.length?undefined:original??(origins.length===1?origins[0]:undefined);
}


export function nativeQuestionAllowed(store:Store,peer:Peer):boolean{
  if(peer.host!=='claude'||peer.owner!=='user'||!['root','fork'].includes(peer.kind))return false;
  const endpoint=currentMemberEndpoint(store,peer);
  return endpoint?.mode==='claude-inbox'&&endpoint.bindingEpoch!==undefined;
}


export class NativeRoomUser implements AgyNativeUserPort {
  private readonly pending=new Map<string,Pending>();
  private closed=false;

  constructor(private readonly store:Store,private readonly announce:(origin:AgyUserOrigin,id:string)=>void,
    private readonly ended?:(origin:AgyUserOrigin,id:string,roomId:string)=>void){}

  present(input:RequestInput,settle?:(decision:AgyNativeDecision)=>void):Promise<AgyNativeDecision|undefined>{
    const remaining=input.expiresAt-Date.now();
    if(this.closed||input.signal.aborted||remaining<=0)return Promise.resolve(undefined);
    const membershipId=this.currentMembership(input.origin,input.request.route.roomId);
    if(!membershipId)return Promise.resolve(undefined);
    return new Promise(resolve=>{
      const id=input.questionPresentation?.requestId??randomUUID();
      const finish=(value:AgyNativeDecision|undefined)=>{
        if(!this.pending.delete(id))return;
        clearTimeout(timer);
        input.signal.removeEventListener('abort',cancel);
        resolve(value);
        if(this.ended)this.store.afterCommit('room_native_request_end',()=>this.ended!(input.origin,id,input.request.route.roomId));
      };
      const cancel=()=>finish(undefined);
      const timer=setTimeout(cancel,remaining);
      timer.unref();
      this.pending.set(id,{...input,id,membershipId,finish,settle});
      input.signal.addEventListener('abort',cancel,{once:true});
      try{this.announce(input.origin,id);}catch{cancel();}
    });
  }

  private currentMembership(origin:AgyUserOrigin,roomId:string):string|undefined{
    return currentUserMembership(this.store,origin,roomId);
  }

  private current(entry:Pending,now:number):boolean{
    return !entry.signal.aborted&&entry.expiresAt>now&&
      this.currentMembership(entry.origin,entry.request.route.roomId)===entry.membershipId;
  }

  private active(entry:Pending,now:number):boolean{
    if(this.current(entry,now))return true;
    entry.finish(undefined);
    return false;
  }

  private get(actor:Actor,id:string,now:number):Pending{
    const entry=this.pending.get(id);
    if(!entry||actor.via||actor.sessionId!==entry.origin.sessionId||actor.binding?.epoch!==entry.origin.bindingEpoch||
      !this.active(entry,now)||this.store.resolve(actor)?.id!==entry.origin.peerId)throw expired();
    return entry;
  }

  private leased(actor:Actor,id:string,lease:string):Pending{
    const now=Date.now(),entry=this.get(actor,id,now);
    if(entry.lease?.id!==lease||entry.lease.expiresAt<=now)throw expired();
    return entry;
  }

  claim(actor:Actor,id:string){
    const now=Date.now(),entry=this.get(actor,id,now);
    if(entry.lease&&entry.lease.expiresAt>now)throw new BridgeError('native_request_claimed','此原生请求已在用户表单中处理。');

    const expiresAt=Math.min(entry.expiresAt,now+FORM_LEASE_MS),lease=randomUUID();
    entry.lease={id:lease,expiresAt};
    const {request}=entry,member=this.store.getPeer(request.route.memberId),base={request_id:id,lease,expires_at:expiresAt,label:member?roomMemberName(member):'Gemini'};
    if(request.kind==='permission'){
      const options=request.options.map(option=>({id:option.optionId,label:option.name,kind:option.kind}));
      return{...base,kind:request.kind,options,
        message:permissionMessage(base.label,request.toolCall),
        requested_schema:{type:'object' as const,properties:{option:{type:'string',title:PERMISSION_FIELD_TITLE,enum:options.map(option=>option.id),
          enumNames:permissionOptionLabels(request.options)}},required:['option'],additionalProperties:false}};
    }
    return{...base,kind:request.kind,message:request.message,requested_schema:request.requestedSchema,
      ...(entry.questionPresentation?{tool_only:entry.questionPresentation.toolOnly===true}:{}),
      ...(request.questionItems?{question_items:request.questionItems,question_intro:request.questionIntro}:{})};
  }

  answer(actor:Actor,input:{request_id:string;lease:string;action:'accept'|'decline'|'cancel';content?:Record<string,unknown>;annotations?:Record<string,unknown>}):{applied:true}{
    const entry=this.leased(actor,input.request_id,input.lease);
    if(input.action==='cancel')throw new BridgeError('invalid_answer','关闭原生表单时请释放租约，保留待回答的请求。');
    let decision:AgyNativeDecision;
    if(entry.request.kind==='permission'){
      if(input.action==='decline')decision={kind:'permission',outcome:'cancelled'};
      else{
        const content=input.content,option=content?.option;
        if(!content||typeof option!=='string'||!Object.hasOwn(content,'option')||Object.keys(content).length!==1)
          throw new BridgeError('invalid_choice','请选择当前表单中的原生权限选项。');
        decision={kind:'permission',outcome:'selected',optionId:option};
      }
    }else if(input.action==='decline')decision={kind:'form',action:'decline'};
    else decision={kind:'form',action:'accept',content:(input.content??{}) as Record<string,AgyFormValue>,
      ...(entry.request.questionItems&&input.annotations?{annotations:input.annotations}:{})};


    decisionResult(entry.request,decision);
    entry.settle?.(decision);
    entry.finish(decision);
    return{applied:true};
  }

  release(actor:Actor,id:string,lease:string,reason?:'unrenderable'):{pending:boolean}{
    const entry=this.get(actor,id,Date.now());

    if(entry.lease?.id!==lease)throw expired();
    if(reason==='unrenderable'&&entry.request.kind==='form'&&entry.settle){
      const decision={kind:'form',action:'cancel',unrenderable:true} as const;
      entry.settle(decision);
      entry.finish(decision);
      return{pending:false};
    }
    delete entry.lease;
    if(reason==='unrenderable'){
      entry.nativeFormRequired=true;
      this.announce(entry.origin,entry.id);
    }
    return{pending:true};
  }

  private requestStatus(entry:Pending,now:number){
    const member=this.store.getPeer(entry.request.route.memberId);
    return{request_id:entry.id,kind:entry.request.kind,label:member?roomMemberName(member):'Gemini',expires_at:entry.expiresAt,
      claimed:!!entry.lease&&entry.lease.expiresAt>now,...(entry.nativeFormRequired?{native_form_required:true}:{}),
      ...(entry.questionPresentation?.toolOnly?{tool_only:true}:{})};
  }


  snapshot(peerId:string){
    const now=Date.now();
    return[...this.pending.values()].filter(entry=>entry.origin.peerId===peerId&&this.current(entry,now))
      .map(entry=>this.requestStatus(entry,now));
  }

  status(peerId:string){
    const now=Date.now();
    return[...this.pending.values()].filter(entry=>entry.origin.peerId===peerId&&this.active(entry,now))
      .map(entry=>this.requestStatus(entry,now));
  }

  close():void{
    this.closed=true;
    for(const entry of this.pending.values())entry.finish(undefined);
  }
}
