import type {AgyNativeDecision,AgyNativeRequest,AgyRoute} from '../../hosts/agy/contracts.js';
import type {Actor} from '../../types.js';
import type {RoomMessage} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {UserWindowOrigin} from '../../shared/native-user.js';
import {currentUserMembership} from './native-user.js';

export type AgyUserOrigin=UserWindowOrigin;

export interface AgyNativeUserPort {
  present(input:{origin:AgyUserOrigin;request:AgyNativeRequest;expiresAt:number;signal:AbortSignal}):Promise<AgyNativeDecision|undefined>;
}

interface PendingRequest {
  request:AgyNativeRequest;
  origin:AgyUserOrigin;
  abort:AbortController;
  timer:NodeJS.Timeout;
}
type StoredOrigin=AgyUserOrigin&{membershipId:string};

const originKey=(id:string)=>'agyOrigin:'+id;
const sameRoute=(a:AgyRoute,b:AgyRoute)=>a.roomId===b.roomId&&a.memberId===b.memberId&&a.membershipId===b.membershipId&&
  a.generation===b.generation&&a.sessionId===b.sessionId;
const cancelled=(request:AgyNativeRequest):AgyNativeDecision=>request.kind==='permission'?
  {kind:'permission',outcome:'cancelled'}:{kind:'form',action:'cancel'};

export class AgyUserRequests {
  private readonly pending=new Map<string,PendingRequest>();
  constructor(private readonly store:Store,private readonly port:AgyNativeUserPort|undefined,private readonly timeoutMs:number,
    private readonly currentRoute:(route:AgyRoute)=>boolean,
    private readonly ownedRoute:(route:AgyRoute)=>boolean,
    private readonly answer:(request:AgyNativeRequest,decision:AgyNativeDecision,authorize:()=>boolean)=>Promise<void>,
    private readonly onUnavailable:(route:AgyRoute)=>void){}

  remember(message:RoomMessage,actor:Actor,origin:AgyUserOrigin|undefined):void{
    if(!origin||actor.via)return;
    const member=this.store.rooms.membership(message.roomId,origin.peerId);
    if(!member)return;
    const saved={...origin,membershipId:member.id};
    if(this.originCurrent(message.roomId,saved))this.store.setSetting(originKey(message.id),saved);
  }

  origin(message:Pick<RoomMessage,'id'|'roomId'>):StoredOrigin|undefined{
    const origin=this.store.setting<StoredOrigin>(originKey(message.id));
    return origin&&this.originCurrent(message.roomId,origin)?origin:undefined;
  }

  private originCurrent(roomId:string,origin:AgyUserOrigin&{membershipId?:string}):boolean{
    return origin.membershipId!==undefined&&currentUserMembership(this.store,origin,roomId)!==undefined;
  }

  async open(request:AgyNativeRequest,origin:AgyUserOrigin|undefined):Promise<void>{
    if(!this.currentRoute(request.route))return;
    const reject=()=>this.answer(request,cancelled(request),()=>this.ownedRoute(request.route));
    if(!this.port||!origin||!this.originCurrent(request.route.roomId,origin)){
      this.onUnavailable(request.route);
      await reject();
      return;
    }
    const abort=new AbortController(),expiresAt=Date.now()+this.timeoutMs;
    const timer=setTimeout(()=>abort.abort(),this.timeoutMs);timer.unref();
    const entry={request,origin,abort,timer};
    this.pending.set(request.requestKey,entry);
    const authorization=()=>this.pending.get(request.requestKey)===entry&&!abort.signal.aborted&&Date.now()<expiresAt&&
      this.currentRoute(request.route)&&this.originCurrent(request.route.roomId,origin);
    const result=Promise.resolve().then(()=>this.port!.present({request,origin,expiresAt,signal:abort.signal})).catch(()=>undefined);
    try{
      const decision=await Promise.race([result,new Promise<undefined>(resolve=>abort.signal.addEventListener('abort',()=>resolve(undefined),{once:true}))]);
      if(this.pending.get(request.requestKey)!==entry)return;
      if(!authorization()||!decision){
        this.onUnavailable(request.route);
        if(this.ownedRoute(request.route))await reject();
        return;
      }
      try{await this.answer(request,decision,authorization);}
      catch(error){
        if(this.pending.get(request.requestKey)===entry&&this.ownedRoute(request.route))await reject();
        throw error;
      }
    }finally{
      this.close(request.route,request.requestKey);
    }
  }

  close(route:AgyRoute,key:string):void{
    const entry=this.pending.get(key);
    if(!entry||!sameRoute(entry.request.route,route))return;
    this.pending.delete(key);
    clearTimeout(entry.timer);
    entry.abort.abort();
  }

  sweep():void{
    for(const entry of this.pending.values()){
      if(!this.ownedRoute(entry.request.route))this.close(entry.request.route,entry.request.requestKey);
      else if(!this.currentRoute(entry.request.route)||!this.originCurrent(entry.request.route.roomId,entry.origin))entry.abort.abort();
    }
  }

  cancelAll():void{
    for(const entry of this.pending.values())this.close(entry.request.route,entry.request.requestKey);
  }
}
