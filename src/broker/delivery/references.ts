import {BridgeError} from '../../shared/errors.js';
import {pairMemberIds,type Message,type Peer} from '../../types.js';
import type {RoomMessage} from '../../shared/room-model.js';
import type { Store } from '../../storage/store.js';
import {resolvePairMessageId,resolveRoomMessageId} from '../rooms/message-ids.js';
import {ambiguousMessageError} from '../../shared/message-ids.js';
import {markdownInline,markdownProse,trimTrailingPunctuation} from './markdown-spans.js';

const limit=256*1024;
const agentId=/^\/?[\w-]+(?:\/[\w-]+)*$/;
interface Reference {start:number;end:number;kind:'msg'|'agent';id:string}
function* referencesIn(text:string):Generator<Reference>{
  const bare=function*(start:number,end:number):Generator<Reference>{
    for(const match of text.slice(start,end).matchAll(/\bnxref:([^\s`<>"'“”‘’「」『』()[\]{},;，；。：！？、]*)/gu)){
      const at=start+match.index;
      if(/[\\/]/.test(text[at-1]??''))continue;
      const token=trimTrailingPunctuation(match[1]!,'.!?:'),ref=/^(msg|agent):(.+)$/.exec(token);
      if(!ref)continue;
      const kind=ref[1] as Reference['kind'],id=ref[2]!;
      if((kind==='agent'?agentId:/^[\w-]+$/).test(id))yield{start:at,end:at+'nxref:'.length+token.length,kind,id};
    }
  };
  for(const prose of markdownProse(text)){
    let start=prose.start;
    for(const literal of markdownInline(text,prose,true)){yield* bare(start,literal.start);start=literal.end;}
    yield* bare(start,prose.end);
  }
}


export class References {
  constructor(private store:Store){}
  capture(peer:Peer,id:string,text:string):void{
    if(!agentId.test(id)||!text.trim())throw new BridgeError('agent_incomplete','子代理最终答案不可用。');
    this.check(text);this.store.setSetting(`ref:agent:${peer.id}:${id}`,text);
  }
  message(message:Message):string{
    return this.roomMessage(message);
  }
  roomMessage(message:Pick<RoomMessage,'id'|'body'>):string{
    const snapshot=this.store.setting<string>(`ref:message:${message.id}`);
    if(snapshot===undefined&&this.store.snapshotRequired(message.id))throw new BridgeError('ref_missing','nxref 展开快照已过期，不能使用原始引用代替正文。');
    return snapshot??message.body;
  }
  snapshot(message:Pick<RoomMessage,'id'|'body'>,expanded:string):void{
    if(expanded!==message.body)this.store.transaction(()=>{this.store.requireSnapshot(message.id);this.store.setSetting(`ref:message:${message.id}`,expanded);});
  }
  expand(peer:Peer,text:string):string{
    const parts:string[]=[],ancestors=new Set<string>(),values=new Map<string,string>();
    let bytes=0,inspected=0;

    const frame=(text:string,key?:string)=>{inspected+=Buffer.byteLength(text);this.checkBytes(inspected);return{text,key,offset:0,references:referencesIn(text)};};
    const append=(text:string)=>{if(text){bytes+=Buffer.byteLength(text);this.checkBytes(bytes);parts.push(text);}};
    const stack=[frame(text)];
    while(stack.length){
      const current=stack.at(-1)!,next=current.references.next();
      if(next.done){
        append(current.text.slice(current.offset));stack.pop();
        if(current.key){ancestors.delete(current.key);append('\n[/nxref]');}
        continue;
      }
      const {kind,id,start,end}=next.value,key=kind+':'+id;
      append(current.text.slice(current.offset,start));current.offset=end;
      if(ancestors.has(key))throw new BridgeError('ref_cycle','nxref 引用存在循环。');
      append(`[nxref ${key}]\n`);
      let value=values.get(key);
      if(value===undefined){value=this.referenced(peer,kind,id);values.set(key,value);}
      ancestors.add(key);stack.push(frame(value,key));
    }
    return parts.join('');
  }
  private referenced(peer:Peer,kind:Reference['kind'],id:string):string{
    if(kind==='agent'){
      const text=this.store.setting<string>(`ref:agent:${peer.id}:${id}`);if(text!==undefined)return text;
    }else{
      const room=this.store.cooperationFor(peer.id);
      if(room?.kind==='room'){
        const resolved=resolveRoomMessageId(this.store,room.id,id);
        if(resolved.status==='ok')return this.roomMessage(resolved.message);
        if(resolved.status==='ambiguous')throw ambiguousMessageError('ambiguous_ref',id,resolved.candidates);
        throw new BridgeError('ref_missing','nxref 不属于当前房间。');
      }
      const pair=this.store.pairFor(peer.id);
      if(pair&&pairMemberIds(pair).includes(peer.id)){
        const resolved=resolvePairMessageId(this.store,[pair.id],peer.id,id);
        if(resolved.status==='ok')return this.message(resolved.message);
        if(resolved.status==='ambiguous')throw ambiguousMessageError('ambiguous_ref',id,resolved.candidates);
      }
    }
    throw new BridgeError('ref_missing','nxref 不存在，或不属于当前会话及配对。');
  }
  private check(text:string):void{this.checkBytes(Buffer.byteLength(text));}
  private checkBytes(bytes:number):void{if(bytes>limit)throw new BridgeError('ref_too_large','展开正文超过 256 KiB。');}
}
