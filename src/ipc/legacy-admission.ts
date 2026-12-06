import {existsSync} from 'node:fs';
import path from 'node:path';
import {atomicJson,readJson} from '../shared/files.js';
import {BridgeError} from '../shared/errors.js';
import type {Actor,Host,Peer} from '../types.js';
import type {RpcMessage} from './rpc.js';

const WINDOW_MS=24*60*60*1000;
export interface LegacyClient {host:Host;sessionId:string;peerId?:string}
interface LegacyWindow {version:1;lastSeen:number;closed:boolean;clients:LegacyClient[]}
const filename=(home:string)=>path.join(home,'run','ipc-legacy.json');
export function readLegacyAdmission(home:string):LegacyWindow|undefined{
  let state:LegacyWindow;
  try{state=readJson<LegacyWindow>(filename(home));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  if(state.version!==1)throw new BridgeError('ipc_legacy_invalid','旧协议兼容记录版本无法识别，请运行 nxbridge update。');
  return state;
}

export function initializeLegacyAdmission(home:string,upgrading:boolean):void{
  const file=filename(home);if(existsSync(file))return;
  try{atomicJson(file,{version:1,lastSeen:Date.now(),closed:!upgrading,clients:[]} satisfies LegacyWindow,{exclusive:true});}
  catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
}


export class LegacyAdmission {
  private state:LegacyWindow;
  private active=0;
  constructor(private home:string,private now=Date.now){
    this.state=readLegacyAdmission(home)!;
    this.expired();
  }
  private save():void{atomicJson(filename(this.home),this.state);}
  get closed():boolean{return this.expired();}
  private expired():boolean{
    if(!this.state.closed&&!this.active&&this.now()-this.state.lastSeen>=WINDOW_MS){this.state.closed=true;this.save();}
    return this.state.closed;
  }
  admit():boolean{
    if(this.expired())return false;
    this.state.lastSeen=this.now();this.save();this.active++;return true;
  }
  disconnected():void{this.active--;this.state.lastSeen=this.now();this.save();}
  completed(request:RpcMessage,result:unknown,legacy:boolean):void{
    this.expired();
    const input=request.params as {actor?:Actor;host?:Host;sessionId?:string;kind?:string}|undefined,peer=result as Partial<Peer>|undefined;
    const host=input?.actor?.host??input?.host,sessionId=input?.actor?.sessionId??input?.sessionId;
    if(!sessionId||!host||input?.actor?.via||input?.kind==='subagent'||sessionId.includes('#'))return;
    const clients=this.state.clients,index=clients.findIndex(client=>client.host===host&&client.sessionId===sessionId);
    if(!legacy||request.method==='context.end'){
      if(index>=0){clients.splice(index,1);this.save();}return;
    }
    const peerId=input?.actor?.memberId??(peer?.kind==='root'?peer.id:undefined);
    if(index>=0&&(!peerId||clients[index]!.peerId===peerId))return;
    const client={host,sessionId,...(peerId?{peerId}:{})};
    if(index<0)clients.push(client);else clients[index]=client;
    this.save();
  }
}
