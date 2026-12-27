import type {RoomMessage} from '../../shared/room-model.js';
import type {Message} from '../../types.js';
import type {Store} from '../../storage/store.js';
import {
  MESSAGE_ID_PREFIX_RE,SHORT_MESSAGE_ID_MIN,minimalDisambiguatingPrefixes,type MessageRefResolution,
} from '../../shared/message-ids.js';

const AMBIGUITY_CANDIDATE_LIMIT=6;
const SCAN_PAGE_SIZE=64;

function collectRoomMatches(
  store:Store,roomId:string,prefix:string,targetCount:number,filter?:(message:RoomMessage)=>boolean,
):RoomMessage[]{
  const matched:RoomMessage[]=[];
  if(!filter){
    for(const id of store.rooms.messageIdsStartingWith(roomId,prefix,targetCount)){
      const message=store.rooms.message(id);
      if(message?.roomId===roomId){
        matched.push(message);
        if(matched.length>=targetCount)break;
      }
    }
    return matched;
  }
  let afterOrder:number|undefined;
  for(;;){
    const page=store.rooms.messageIdPageStartingWith(roomId,prefix,afterOrder,SCAN_PAGE_SIZE);
    if(!page.length)break;
    for(const entry of page){
      afterOrder=entry.order;
      const message=store.rooms.message(entry.id);
      if(message?.roomId===roomId&&filter(message)){
        matched.push(message);
        if(matched.length>=targetCount)return matched;
      }
    }
    if(page.length<SCAN_PAGE_SIZE)break;
  }
  return matched;
}

function collectPairMatches(
  store:Store,pairIds:readonly string[],peerId:string,prefix:string,targetCount:number,filter?:(message:Message)=>boolean,
):Message[]{
  const allowed=new Set(pairIds),matched:Message[]=[];
  if(!filter){
    for(const id of store.pairMessageIdsStartingWith(pairIds,peerId,prefix,targetCount)){
      const message=store.getMessage(id);
      if(message&&allowed.has(message.pairId)&&(message.from===peerId||message.to===peerId)){
        matched.push(message);
        if(matched.length>=targetCount)break;
      }
    }
    return matched;
  }
  let cursor:{createdAt:number;id:string}|undefined;
  for(;;){
    const page=store.pairMessageIdPageStartingWith(pairIds,peerId,prefix,cursor,SCAN_PAGE_SIZE);
    if(!page.length)break;
    for(const entry of page){
      cursor={createdAt:entry.createdAt,id:entry.id};
      const message=store.getMessage(entry.id);
      if(message&&allowed.has(message.pairId)&&(message.from===peerId||message.to===peerId)&&filter(message)){
        matched.push(message);
        if(matched.length>=targetCount)return matched;
      }
    }
    if(page.length<SCAN_PAGE_SIZE)break;
  }
  return matched;
}


export function shortRoomMessageId(
  store:Store,roomId:string,fullId:string,minLength=SHORT_MESSAGE_ID_MIN,filter?:(message:RoomMessage)=>boolean,
):string{
  if(fullId.length<=minLength)return fullId;
  for(let length=minLength;length<fullId.length;length++){
    const prefix=fullId.slice(0,length);
    const count=filter
      ?collectRoomMatches(store,roomId,prefix,2,filter).length
      :store.rooms.messageIdsStartingWith(roomId,prefix,2).length;
    if(count<=1)return prefix;
  }
  return fullId;
}

function uniquePairPrefix(
  store:Store,pairIds:readonly string[],peerId:string,fullId:string,minLength:number,filter?:(message:Message)=>boolean,
):string{
  if(fullId.length<=minLength)return fullId;
  for(let length=minLength;length<fullId.length;length++){
    const prefix=fullId.slice(0,length);
    const count=filter
      ?collectPairMatches(store,pairIds,peerId,prefix,2,filter).length
      :store.pairMessageIdsStartingWith(pairIds,peerId,prefix,2).length;
    if(count<=1)return prefix;
  }
  return fullId;
}


export function resolveRoomMessageId(
  store:Store,roomId:string,reference:string,filter?:(message:RoomMessage)=>boolean,
):MessageRefResolution<RoomMessage>{
  const exact=store.rooms.message(reference);
  if(exact?.roomId===roomId&&(!filter||filter(exact)))return{status:'ok',message:exact};
  if(exact||!reference||!MESSAGE_ID_PREFIX_RE.test(reference))return{status:'missing'};
  const matched=collectRoomMatches(store,roomId,reference,AMBIGUITY_CANDIDATE_LIMIT,filter);
  if(!matched.length)return{status:'missing'};
  if(matched.length===1)return{status:'ok',message:matched[0]!};
  const floor=Math.max(SHORT_MESSAGE_ID_MIN,reference.length+1);
  const base=minimalDisambiguatingPrefixes(matched.map(m=>m.id),floor);
  const verified=matched.map((m,index)=>shortRoomMessageId(store,roomId,m.id,Math.max(floor,base[index]!.length),filter));
  return{status:'ambiguous',candidates:[...new Set(verified)]};
}


export function resolveVisibleRoomMessageId(
  store:Store,roomId:string,membershipId:string|null,reference:string,
):MessageRefResolution<RoomMessage>{
  if(!membershipId)return{status:'missing'};
  return resolveRoomMessageId(store,roomId,reference,message=>store.rooms.visibleMessage(roomId,membershipId,message.id));
}


export function resolvePairMessageId(
  store:Store,pairIds:readonly string[],peerId:string,reference:string,filter?:(message:Message)=>boolean,
):MessageRefResolution<Message>{
  if(!pairIds.length||!reference)return{status:'missing'};
  const allowed=new Set(pairIds);
  const exact=store.getMessage(reference);
  if(exact&&allowed.has(exact.pairId)&&(exact.from===peerId||exact.to===peerId)&&(!filter||filter(exact)))return{status:'ok',message:exact};
  if(exact||!MESSAGE_ID_PREFIX_RE.test(reference))return{status:'missing'};
  const matched=collectPairMatches(store,pairIds,peerId,reference,AMBIGUITY_CANDIDATE_LIMIT,filter);
  if(!matched.length)return{status:'missing'};
  if(matched.length===1)return{status:'ok',message:matched[0]!};
  const floor=Math.max(SHORT_MESSAGE_ID_MIN,reference.length+1);
  const base=minimalDisambiguatingPrefixes(matched.map(m=>m.id),floor);
  const verified=matched.map((m,index)=>uniquePairPrefix(store,pairIds,peerId,m.id,Math.max(floor,base[index]!.length),filter));
  return{status:'ambiguous',candidates:[...new Set(verified)]};
}
