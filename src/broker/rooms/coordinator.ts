import {createHash} from 'node:crypto';
import {BridgeError,legacyPairExitError} from '../../shared/errors.js';
import type {
  Room,RoomAcceptance,RoomAddressee,RoomAttachment,RoomDelivery,RoomDeliveryKey,RoomIntent,RoomMember,RoomMemberFacts,RoomMemberView,RoomMessage,RoomTopicPlan
} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import {IMAGE_CODEX_MCP_LIMIT,IMAGE_LEGACY_MCP_LIMIT,IMAGE_LIMITS,IMAGE_ROUTE_LIMITS} from '../../media/contracts.js';
import {hostLabel,type Actor,type Host,type Peer} from '../../types.js';
import {requireMemberEnabled} from '../member-control.js';
import {roomImageSelection,type PreparedRoomImages} from './images.js';
import {roomAddressRank,roomAlias,roomMemberAddress,roomMemberName,type RoomRouteMember} from './presentation.js';
import {resolveRoomMessageId,resolveVisibleRoomMessageId} from './message-ids.js';
import {ambiguousMessageError} from '../../shared/message-ids.js';
import {observedMemberFacts} from './member-facts.js';
import {formationActivationKey} from '../../storage/settings.js';
import type {FormationActivation} from './formation-activation.js';

export interface RoomSendRequest {
  actor:Actor;
  message:string;
  to?:string|string[];
  in_reply_to?:string;
  reply_expected?:boolean;
  required_responders?:string[];
  resolves?:string[];
  close_topic?:boolean;
  image_refs?:string[];
  intent?:'progress';
}

export interface RoomContext {room:Room;member:RoomMember;peer:Peer}
export interface RoomRouteInput {
  room:Room;
  members:readonly RoomMember[];
  sender:{id:string};
  addressees:readonly RoomAddressee[];
  reply?:RoomMessage;
  intent:RoomIntent;
  all:boolean;
  close:boolean;
  now:number;
}

export interface RoomTopicPolicy {
  plan(input:RoomRouteInput):{
    topic?:RoomTopicPlan;
    deferredMembershipIds?:readonly string[];
    release?:(accepted:RoomAcceptance)=>RoomDeliveryKey[];
  };
  follow(input:{room:Room;member:RoomMember;topicId:string}):RoomDeliveryKey[];
  committed(accepted:RoomAcceptance):void;
  settled(messageIds:readonly string[]):void;
  tick(now?:number):RoomDeliveryKey[];
}

export type RoomRosterChange=
  | {action:'create';peerIds:string[]}
  | {action:'join'|'leave';roomId:string;peerId:string;revision:number}
  | {action:'pause'|'resume'|'archive';roomId:string;revision:number};

export interface RoomCoordinatorPorts {
  formation?:boolean;
  hostEnabled?(host:Host):boolean;
  topics:RoomTopicPolicy;
  authorizeRoster(change:RoomRosterChange,actor:Actor|undefined,proof:unknown):void|Promise<void>;
  changeRoster<T>(change:RoomRosterChange,memberIds:string[],work:()=>T,actor?:Actor):Promise<T>;
  rosterChanged?(room:Room,peerIds:string[]):void;
  memberFacts?(peer:Peer):RoomMemberFacts;
  memberHealth?(peer:Peer):RoomMemberView['health'];
  ownedClaudeLaunchFailure?(peer:Peer):Peer['launchFailure'];
  providerFacts?(peer:Peer):Pick<RoomMemberView,'provider_pause'|'turn_failure'|'health_issues'>;
  unavailableRecommendations?(peer:Peer):RoomMemberView['unavailable_recommendations'];
  memberFactsChanged?(room:Room,change:RoomMemberFactChange):void;
  imageAttachments?(peer:Peer,actor:Actor,refs:readonly string[],prepared?:PreparedRoomImages):RoomAttachment[];
  snapshot?(context:RoomContext,accepted:RoomAcceptance,actor:Actor):void;
  readBody?(message:RoomMessage):string;
}


type RosterDetails=boolean|((peer:Peer)=>Pick<RoomMemberView,'provider_pause'|'turn_failure'|'health_issues'|'unavailable_recommendations'>&{observed?:RoomMemberFacts});

interface RoomMemberObservation extends RoomMemberFacts {sessionId:string|null}
export interface RoomMemberFactChange {
  memberId:string;
  membershipId:string;
  before:RoomMemberObservation;
  after:RoomMemberObservation;
}

const membershipChanged=()=>new BridgeError('room_membership_changed','房间成员或版本已改变，请查看最新状态。');
const invalidReply=(reference:string,kind:Room['kind'],ambiguous=false)=>Object.assign(new BridgeError(ambiguous?'ambiguous_reply':kind==='room'?'unknown_reply':'invalid_reply',
  `回复编号 ${JSON.stringify(reference)} ${ambiguous?'在当前房间中有多个匹配':'不属于当前房间'}。`),{room_params:{ref:reference}});
const routingConflict=()=>new BridgeError('invalid_room_route','收件人、回复编号或结案标记不能同时指定互相冲突的路由。');
const respondersNotAddressed=()=>new BridgeError('required_responders_not_addressed','指定负责答复的成员必须是本条消息的收件人。');
const pairCallId=(actor:Actor)=>`${actor.sessionId}:${actor.callId}`;
const actorScope=(actor:Actor)=>JSON.stringify([actor.sessionId,actor.binding?.epoch??null,actor.via??null]);


export function hasAcceptedSend(store:Store,senderId:string,actor:Actor):boolean{
  return !!(store.rooms.messageByCall(senderId,actor.callId,actorScope(actor))||
    store.rooms.messageByCall(senderId,pairCallId(actor))||store.messageByCall(senderId,pairCallId(actor)));
}

function memberAddressError(raw:string,ambiguous:boolean,members:readonly string[]):BridgeError{
  return Object.assign(new BridgeError(ambiguous?'ambiguous_room_member':'unknown_room_member',
    `成员 ${JSON.stringify(raw)} ${ambiguous?'匹配多个成员，请使用成员编号':'不在当前房间'}。当前可用地址 ${JSON.stringify(members)}`),
    {room_params:{name:raw,members}});
}

export function resolveRoomMember(store:Store,members:RoomMember[],selector:string):RoomMember{
  const raw=selector.trim().replace(/^nxbridge:/i,''),alias=raw.toLowerCase();
  const ranked=members.map(member=>({member,rank:roomAddressRank(store.peer(member.peerId),alias)}));
  const best=Math.max(0,...ranked.map(entry=>entry.rank));
  const hits=best?ranked.filter(entry=>entry.rank===best).map(entry=>entry.member):[];
  if(hits.length===1)return hits[0]!;
  throw memberAddressError(raw,hits.length>0,members.map(member=>roomAlias(store,member.roomId,member.peerId)));
}

function formationAddressSlot(selector:string,sender:Peer,groups:readonly (readonly RoomRouteMember[])[]):number{
  const slots=groups.map(group=>{
    const ranks=group.map(member=>roomAddressRank(member,selector));
    return{ranks:new Set(ranks),min:Math.min(...ranks),self:group.some(member=>member.id===sender.id)};
  });
  const aliases=groups.flatMap(group=>group[0]?[hostLabel(group[0].host)]:[]);
  const needsChoice=()=>new BridgeError('formation_route_requires_choice',
    `收件人 ${JSON.stringify(selector)} 取决于组房间时选择的窗口。请先组房间，再按成员名单发信。`);
  let target:(typeof slots)[number]|undefined;

  for(let rank=3;rank>=1;rank--){
    if(slots.some(slot=>slot.min>rank))continue;
    const hits=slots.filter(slot=>slot.ranks.has(rank));
    if(hits.length>1){
      if(hits.filter(slot=>slot.min===rank).length>1)throw memberAddressError(selector,true,aliases);
      throw needsChoice();
    }
    if(hits.length){
      if(target&&target!==hits[0])throw needsChoice();
      target=hits[0];
    }
  }
  if(!target)throw memberAddressError(selector,false,aliases);
  if(slots.every(slot=>slot.min===0))throw needsChoice();
  if(target.self)throw routingConflict();
  return slots.indexOf(target);
}

function parseRoute(input:RoomSendRequest){
  let body=input.message,close=!!input.close_topic;
  const references:string[]=[];
  if(input.in_reply_to!==undefined)references.push(input.in_reply_to.trim());
  for(;;){
    const marker=/^[ \t]{0,3}\[(close|re:([\w-]+))\](?:[ \t]*\r?\n|[ \t]|$)/i.exec(body);
    if(!marker)break;
    body=body.slice(marker[0].length);
    if(marker[2])references.push(marker[2]);
    else close=true;
  }
  const selectors=(typeof input.to==='string'?[input.to]:input.to??[]).flatMap(value=>value.split(',')).map(value=>{
    const [name,reference,...extra]=value.trim().replace(/^nxbridge:/i,'').split('#');
    if(!name?.trim()||extra.length||reference==='')throw routingConflict();
    if(reference!==undefined)references.push(reference.trim());
    return name.trim().toLowerCase();
  });

  return{body,close,references:[...new Set(references)].sort(),selectors:[...new Set(selectors)].sort(),
    ...roomReplyRoute(input)};
}

export function roomReplyRoute(input:Pick<RoomSendRequest,'reply_expected'|'required_responders'|'resolves'>){
  const required=input.required_responders&&[...new Set(input.required_responders.map(name=>name.trim().replace(/^nxbridge:/i,'').toLowerCase()))].sort();
  if(required&&input.reply_expected===false)throw routingConflict();
  return{required,resolves:input.resolves&&[...new Set(input.resolves.map(id=>id.trim().toLowerCase()))].sort(),
    replyExpected:!!required||!!input.reply_expected};
}


export function roomRequestFingerprint(input:RoomSendRequest,route=parseRoute(input)):string{
  return createHash('sha256').update(JSON.stringify([
    route.body,route.selectors,route.references,route.close,route.replyExpected,input.intent??null,input.image_refs??[],
    ...(route.resolves||route.required?[route.resolves??null,route.required??null]:[])
  ])).digest('hex');
}




export class RoomCoordinator {
  private readonly factSnapshots=new Map<string,RoomMemberObservation>();
  constructor(private store:Store,private ports:RoomCoordinatorPorts){}

  get capabilities(){return{room:true,...(this.ports.formation?{formation:1 as const,formation_queue:true as const,claude_mcp_formation:1 as const}:{}),images:!!this.ports.imageAttachments,...(this.ports.imageAttachments?{imageLimits:{
    per_image_bytes:IMAGE_LIMITS.originalBytes,total_bytes:IMAGE_LIMITS.aggregateBytes,count:IMAGE_LIMITS.count,
    inline_raw_bytes:IMAGE_LIMITS.inlineBytes,inline_by_host:IMAGE_ROUTE_LIMITS,
    codex_mcp:IMAGE_CODEX_MCP_LIMIT,codex_mcp_legacy:IMAGE_LEGACY_MCP_LIMIT}}:{})};}

  context(actor:Actor,peer=this.store.resolve(actor),allowChild=false):RoomContext{
    if(!peer)throw new BridgeError('unregistered','当前会话尚未登记。');
    if(!['root','fork'].includes(peer.kind)||!allowChild&&actor.via)throw new BridgeError('subagent_denied','此房间入口只接受当前根会话。');
    if(this.store.bindings.current(peer.id)&&!actor.binding)throw new BridgeError('stale_context','此房间入口需要当前窗口租约。');
    requireMemberEnabled(this.store,peer);
    const cooperation=this.store.cooperationFor(peer.id);
    if(!cooperation)throw new BridgeError('unpaired','当前会话尚未加入房间。');
    const room=this.store.rooms.room(cooperation.id),member=this.store.rooms.membership(cooperation.id,peer.id);
    if(!room||!member)throw membershipChanged();
    return{room,member,peer};
  }

  status(actor:Actor,withHealth:RosterDetails=true){
    const peer=this.store.resolve(actor);
    if(!peer)throw new BridgeError('unregistered','当前会话尚未登记。');
    if(actor.via||!['root','fork'].includes(peer.kind))throw new BridgeError('subagent_denied','此房间入口只接受当前根会话。');
    if(this.store.bindings.current(peer.id)&&!actor.binding)throw new BridgeError('stale_context','此房间入口需要当前窗口租约。');
    const cooperation=this.store.cooperationFor(peer.id);
    if(!cooperation)return{capabilities:this.capabilities,room:null};
    const room=this.store.rooms.room(cooperation.id)!;
    return{capabilities:this.capabilities,room,self_member_id:peer.id,members:this.memberViews(room.id,peer.host,withHealth)};
  }

  memberViews(roomId:string,viewerHost?:Host,withHealth:RosterDetails=true,statusPeers?:ReadonlyMap<string,Peer>):RoomMemberView[]{
    const members=this.store.rooms.members(roomId);

    const peers=statusPeers??new Map(members.map(({peerId})=>[peerId,this.store.peer(peerId)]));

    const partial=statusPeers&&members.some(member=>!peers.has(member.peerId));
    const roster=()=>members,lookup=(id:string)=>peers.get(id)!;
    return members.flatMap(member=>{
      const current=peers.get(member.peerId);
      if(!current)return [];
      const address=partial?current.id:roomMemberAddress(current,roster,lookup);
      const hostEnabled=this.ports.hostEnabled?.(current.host)??true;
      const details=typeof withHealth==='function'?withHealth(current):undefined;
      const {observed,...provider}=details??{};
      const unavailable=details?undefined:this.ports.unavailableRecommendations?.(current);
      const health=withHealth===true?this.ports.memberHealth?.(current):undefined;

      const failure=this.ports.ownedClaudeLaunchFailure?.(current)??current.launchFailure;
      const activation=failure&&this.store.setting<FormationActivation>(formationActivationKey(current.id));
      const nextAt=activation?.membershipId===member.id&&activation.roomId===roomId&&!activation.launchPark&&
        activation.state!=='blocked'&&activation.nextAt&&activation.nextAt<Number.MAX_SAFE_INTEGER?activation.nextAt:undefined;
      return{member_id:current.id,membership_id:member.id,name:roomMemberName(current),host:current.host,state:current.state,enabled:current.enabled!==false&&hostEnabled,
        ...(unavailable?.length?{unavailable_recommendations:unavailable}:{}),
        ...(health?{health}:{}),
        ...(details?provider:this.ports.providerFacts?.(current)),
        ...(this.ports.hostEnabled?{host_enabled:hostEnabled}:{}),
        ...(failure?{launch_failure:{code:failure.code??'launch_failed',at:failure.at,
          ...(nextAt?{next_at:nextAt}:{}),
          ...(failure.entry?{entry:failure.entry}:{}),
          ...(failure.claude?{claude:failure.claude}:{})}}:{}),
        ...(observed??this.memberFacts(current)),address,reply_syntax:viewerHost==='claude'?`nxbridge:${address}#<id8>`:`to=${address}, in_reply_to=<message_id>`};
    });
  }

  private memberFacts(peer:Peer):RoomMemberFacts{
    return this.ports.memberFacts?.(peer)??observedMemberFacts(this.store,peer);
  }

  refreshMemberFacts():void{
    if(!this.ports.memberFactsChanged)return;
    const seen=new Set<string>();
    for(const room of this.store.rooms.activeGroups()){
      const members=this.store.rooms.members(room.id);
      if(members.length<2)continue;
      for(const member of members){
        seen.add(member.id);
        const peer=this.store.peer(member.peerId),after={...this.memberFacts(peer),sessionId:peer.sessionId},before=this.factSnapshots.get(member.id);
        if(before&&before.sessionId===after.sessionId&&before.model===after.model&&before.model_family===after.model_family&&before.user_window===after.user_window)continue;
        if(before)this.ports.memberFactsChanged(room,{memberId:peer.id,membershipId:member.id,before,after});
        this.factSnapshots.set(member.id,after);
      }
    }
    for(const id of this.factSnapshots.keys())if(!seen.has(id))this.factSnapshots.delete(id);
  }

  resolveMember(members:RoomMember[],selector:string):RoomMember{
    return resolveRoomMember(this.store,members,selector);
  }

  private resolveReply(roomId:string,reference:string,filter?:(message:RoomMessage)=>boolean):RoomMessage{
    const kind=this.store.rooms.room(roomId)!.kind;
    const resolved=resolveRoomMessageId(this.store,roomId,reference,filter);
    if(resolved.status==='ok')return resolved.message;
    if(resolved.status==='ambiguous')throw ambiguousMessageError('ambiguous_reply',reference,resolved.candidates);
    throw invalidReply(reference,kind,false);
  }

  resolveOnly(input:RoomSendRequest){
    return this.admitSend(()=>this.resolveRequestsOnly(input));
  }


  private admitSend<T>(work:()=>T):T{
    try{return work();}
    catch(error){
      if(error instanceof BridgeError&&!('uncertain' in error)&&!('operation' in error))
        Object.assign(error,{operation:'send.preflight',uncertain:false});
      throw error;
    }
  }

  private resolveRequestsOnly(input:RoomSendRequest){
    const {room,member,peer}=this.context(input.actor);
    if(peer.sessionId!==input.actor.sessionId)throw new BridgeError('stale_context','成员当前对话已改变，原操作失效。');
    const route=parseRoute(input);
    if(!route.resolves||route.body.trim()||route.close||input.reply_expected||route.required||input.intent||input.image_refs?.length||route.selectors.includes('op'))
      throw routingConflict();
    if(route.references.length)throw new BridgeError('resolution_address_reference','仅记录请求处理结果时，请只在处理标记中填写请求编号。');
    const resolutions=this.store.rooms.resolveOnly(room.id,member,room.kind==='pair'?pairCallId(input.actor):input.actor.callId,
      room.kind==='pair'?'':actorScope(input.actor),pairCallId(input.actor),roomRequestFingerprint(input,route),
      ()=>this.resolveRequests(room,member,route.resolves!,'bookkeeping'));
    return{status:'resolved' as const,resolved_request_ids:resolutions.map(item=>item.message_id),resolutions,
      model_text:'Request resolution recorded.',user_text:'已记录请求处理结果。'};
  }

  private resolveRequests(room:Room,member:RoomMember,references:readonly string[],mode:'bookkeeping'|'explicit'='explicit'):string[]{
    return references.map(reference=>this.resolveReply(room.id,reference,
      message=>!!this.store.rooms.resolutionReference(room.id,member.id,message,mode)).id);
  }

  pairResolutions(input:RoomSendRequest,sender:Peer):string[]|undefined{
    if(!input.resolves)return;
    const {room,member}=this.context(input.actor,sender);
    if(sender.sessionId!==input.actor.sessionId)throw membershipChanged();
    return this.resolveRequests(room,member,parseRoute(input).resolves!);
  }


  validateFormationDraft(input:RoomSendRequest,sender?:Peer,groups?:readonly (readonly RoomRouteMember[])[]):void{
    const route=parseRoute(input);
    if(route.close||route.selectors.includes('op')||route.references.length||route.resolves)
      throw new BridgeError('room_required','管理广播、回复和话题结案需要已有配对或房间。');
    if(route.selectors.includes('all')&&route.selectors.length!==1)throw routingConflict();
    if(route.required&&!route.selectors.length)throw respondersNotAddressed();
    if(sender&&groups){
      const all=route.selectors.includes('all');
      const addressed=new Set(route.selectors.filter(selector=>selector!=='all').map(selector=>formationAddressSlot(selector,sender,groups)));
      for(const selector of route.required??[]){
        const responder=formationAddressSlot(selector,sender,groups);
        if(!all&&!addressed.has(responder))throw respondersNotAddressed();
      }
    }
  }


  pairRoute(input:RoomSendRequest,peer:Peer,originalKey?:string):{control:true}|{control:false;input:RoomSendRequest;requestKey:string;replay?:RoomAcceptance}{
    const route=parseRoute(input),control=route.close||route.selectors.includes('op');
    const requestKey=originalKey??roomRequestFingerprint(input,route);
    if(!control&&input.to===undefined&&!route.required&&!route.resolves)return{control:false,input,requestKey};
    const pair=this.store.pairFor(peer.id);
    if(control){
      if(!pair)throw new BridgeError('room_required','管理广播和话题结案需要已有配对或房间。');
      return{control:true};
    }
    if(route.selectors.includes('all')&&route.selectors.length>1)throw routingConflict();
    if(pair){
      const ledger=this.store.rooms,members=ledger.members(pair.id),sender=members.find(member=>member.peerId===peer.id)!;
      const replay=ledger.retry(pair.id,sender.id,peer.id,pairCallId(input.actor),'',requestKey,true);
      if(replay)return{control:false,input,requestKey,replay};
      const partner=members.find(member=>member.peerId!==peer.id)!;
      for(const selector of route.selectors)if(selector!=='all'&&this.resolveMember(members,selector).peerId!==partner.peerId)throw routingConflict();
      if(route.required?.some(selector=>this.resolveMember(members,selector).id!==partner.id))throw respondersNotAddressed();
    }else{
      const target=peer.host==='claude'?'codex':'claude';
      if(route.resolves||route.required)throw new BridgeError('room_required','指定回复义务需要已有房间或配对。');
      if(route.selectors.some(selector=>selector!==target))throw new BridgeError('room_required','当前尚未配对，不能将明确的房间地址交给自动选择的搭档。');
    }
    const replies=route.references.map(reference=>pair?this.resolveReply(pair.id,reference):undefined);
    if(replies.some(reply=>!reply||reply.id!==replies[0]?.id))throw routingConflict();
    return{control:false,requestKey,input:{...input,to:route.selectors.includes('all')?'all':input.to,close_topic:undefined,
      message:route.body,...(route.required?{reply_expected:true}:{}),...(replies[0]?{in_reply_to:replies[0].id}:{})}};
  }

  send(input:RoomSendRequest,verifiedSender?:Peer,prepared?:PreparedRoomImages,retainedAttachments?:readonly RoomAttachment[]):RoomAcceptance{
    return this.admitSend(()=>this.acceptSend(input,verifiedSender,prepared,retainedAttachments));
  }

  private acceptSend(input:RoomSendRequest,verifiedSender?:Peer,prepared?:PreparedRoomImages,retainedAttachments?:readonly RoomAttachment[]):RoomAcceptance{
    const context=this.context(input.actor,verifiedSender,verifiedSender!==undefined);
    const {room,member,peer}=context;
    const route=parseRoute(input),operator=route.selectors.includes('op'),pair=room.kind==='pair';
    if(pair&&!operator&&!route.close)throw new BridgeError('legacy_pair','当前配对使用原有发信入口。');
    const callId=pair?pairCallId(input.actor):input.actor.callId;
    const via=input.actor.via??(peer.sessionId!==input.actor.sessionId?input.actor.sessionId:undefined);
    const scope=pair?'':actorScope(input.actor);
    if((operator||route.close||route.resolves)&&(input.actor.via||peer.sessionId!==input.actor.sessionId)||
      operator&&(peer.owner!=='user'||peer.host==='agy'&&this.memberFacts(peer).user_window!=='here'))
      throw new BridgeError('subagent_denied','此操作需要当前主会话，管理消息只能由面向用户的主会话转达。');
    const requestKey=roomRequestFingerprint(input,route);
    const ledger=this.store.rooms,previous=ledger.retry(room.id,member.id,peer.id,callId,scope,requestKey);
    if(previous)return previous;
    const legacyCallId=pairCallId(input.actor);
    if(!pair){
      ledger.assertNoResolutionCall(peer.id,legacyCallId,'');
      const replay=ledger.retry(room.id,member.id,peer.id,legacyCallId,'',requestKey,true);
      if(replay)return replay;
    }

    const replyTarget=(message:RoomMessage)=>{
      if(message.senderMembershipId===member.id)return true;
      const copy=ledger.delivery({messageId:message.id,membershipId:member.id});
      return !!copy&&copy.eligibility!=='cancelled';
    };
    const legacy=!pair&&ledger.messageByCall(peer.id,legacyCallId,'');
    if(legacy){

      const deliveries=ledger.deliveries(legacy.id),addressed=deliveries.filter(copy=>copy.addressed);
      if(legacy.roomId!==room.id||legacy.senderMembershipId!==member.id||route.close||operator||route.required||route.resolves)
        throw new BridgeError('idempotency_conflict','同一次原生调用不能改变房间或消息意图。');
      if(route.selectors.includes('all')&&route.selectors.length!==1)throw routingConflict();
      const members=ledger.members(room.id),requested=route.selectors.includes('all')?
        members.filter(candidate=>candidate.id!==member.id).map(candidate=>candidate.peerId):
        [...new Set(route.selectors.map(value=>this.resolveMember(members,value).peerId))];
      if(route.selectors.length&&(requested.length!==addressed.length||requested.some(id=>!addressed.some(copy=>copy.peerId===id))))
        throw new BridgeError('idempotency_conflict','同一次原生调用不能改变收件人。');
      const replies=route.references.map(value=>this.resolveReply(room.id,value,replyTarget));
      if(replies.some(reply=>reply.id!==replies[0]?.id))throw routingConflict();
      const content=roomImageSelection(route.body,input.image_refs??[],prepared?.sourceRefs);
      const attachments=retainedAttachments??(content.refs.length?this.ports.imageAttachments?.(peer,input.actor,content.refs,prepared):[]);
      if(!attachments)throw new BridgeError('room_images_unavailable','当前房间入口无法核验图片引用。');
      return ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:peer.id,callId:legacy.callId,actorScope:'',
        body:content.body,contentType:attachments.length?'text_images':'text',attachments,intent:legacy.intent,broadcast:legacy.broadcast,
        via,
        inReplyTo:replies[0]?.id??(legacy.replySource==='auto'?legacy.inReplyTo??undefined:undefined),replySource:legacy.replySource,
        addressees:addressed.map(copy=>({peerId:copy.peerId,replyRequired:input.reply_expected??copy.replyRequired}))});
    }
    const accepted=this.store.transaction(()=>{
      if(room.paused)throw new BridgeError('paused','房间已暂停。');
      const members=ledger.members(room.id),explicitAll=route.selectors.includes('all');
      const all=explicitAll||!route.selectors.length&&!route.references.length&&!route.close&&!route.resolves;
      if((operator||explicitAll)&&route.selectors.length!==1||operator&&(route.close||route.references.length||input.reply_expected||route.required||route.resolves)||
        route.close&&route.replyExpected)throw routingConflict();
      const named=route.selectors.filter(value=>value!=='op'&&value!=='all');
      const explicit=route.references.map(reference=>this.resolveReply(room.id,reference,replyTarget));
      if(explicit.some(item=>item.id!==explicit[0]!.id))throw routingConflict();
      const counterpart=pair?members.find(candidate=>candidate.id!==member.id):undefined;
      let addressees=explicitAll||all&&input.reply_expected?members.filter(candidate=>candidate.id!==member.id):named.map(value=>this.resolveMember(members,value));
      const reply=explicit[0],resolves=route.resolves&&this.resolveRequests(room,member,route.resolves);
      if(!addressees.length&&!operator&&!all&&!route.close){
        const requesters=resolves?.map(id=>ledger.message(id)!.senderId)??[];
        if(reply&&reply.senderId!==peer.id)requesters.push(reply.senderId);
        addressees=[...new Set(requesters)].map(id=>this.resolveMember(members,id));
      }
      const addresseeIds=[...new Set(addressees.map(m=>m.peerId))];
      if(addresseeIds.includes(peer.id))throw routingConflict();
      const intent:RoomIntent=operator?'operator':route.close?'close':addresseeIds.length&&input.intent!=='progress'?'message':'progress';
      const required=route.required&&new Set(route.required.map(selector=>this.resolveMember(members,selector).peerId));
      if(required&&[...required].some(id=>!addresseeIds.includes(id)))throw respondersNotAddressed();
      if(input.reply_expected&&!addresseeIds.length)throw new BridgeError('room_addressee_required','需要回复时，请指定负责回答的成员。');
      const address:RoomAddressee[]=addresseeIds.map(peerId=>({peerId,replyRequired:required?required.has(peerId):!!input.reply_expected}));
      const now=Date.now(),decision=this.ports.topics.plan({
        room,members,sender:{id:peer.id},addressees:address,reply,intent,all,close:route.close,now
      });
      const content=roomImageSelection(route.body,input.image_refs??[],prepared?.sourceRefs);
      if(content.refs.length&&!this.ports.imageAttachments&&!retainedAttachments)throw new BridgeError('room_images_unavailable','当前房间入口无法接收图片引用。');
      const attachments=retainedAttachments??(content.refs.length?this.ports.imageAttachments!(peer,input.actor,content.refs,prepared):[]);
      const saved=ledger.accept({roomId:room.id,senderId:peer.id,expectedRevision:room.revision,callId,actorScope:scope,requestKey,
        body:content.body,contentType:attachments.length?'text_images':'text',attachments,intent,broadcast:all||route.close,
        via,inReplyTo:reply?.id,replySource:'explicit',addressees:address,
        topic:decision.topic,deferredMembershipIds:decision.deferredMembershipIds,resolves,
        replyPolicy:required?'named':input.reply_expected&&address.length>1?'any':input.reply_expected?'named':undefined},now);
      this.ports.snapshot?.(context,saved,input.actor);
      if(counterpart)this.store.event('message.accepted',{messageId:saved.message.id,pairId:room.id,from:peer.id,to:counterpart.peerId},[peer.id,counterpart.peerId]);
      decision.release?.(saved);
      if(saved.resolutions)this.ports.topics.settled(saved.resolutions.filter(result=>result.status==='answered').map(result=>result.message_id));
      this.store.afterCommit('room_send',()=>this.ports.topics.committed(saved));
      return saved;
    });
    return accepted;
  }

  follow(actor:Actor,topicId:string):{released:RoomDeliveryKey[]}{
    const context=this.context(actor),topic=this.store.rooms.topic(topicId);
    if(!topic||topic.roomId!==context.room.id)throw new BridgeError('topic_changed','话题不属于当前房间。');
    return{released:this.ports.topics.follow({...context,topicId})};
  }

  read(actor:Actor,input:{message_ids?:readonly string[];before?:number;limit?:number}={}){
    const {room,member}=this.context(actor);
    const visible=input.message_ids
      ?input.message_ids.map(reference=>{
        const resolved=resolveVisibleRoomMessageId(this.store,room.id,member.id,reference);
        if(resolved.status==='ok')return resolved.message;
        if(resolved.status==='ambiguous')throw ambiguousMessageError('ambiguous_reply',reference,resolved.candidates);
        throw new BridgeError('message_unavailable','消息不属于当前成员已发布的房间历史。');
      })
      :this.store.rooms.history(room.id,input).filter(message=>this.store.rooms.visibleMessage(room.id,member.id,message.id));
    const ledger=this.store.rooms;
    return{room_id:room.id,messages:visible.map(message=>({...message,body:this.ports.readBody?.(message)??message.body,
      deliveries:ledger.deliveries(message.id).map(delivery=>{
        const replyResolution=ledger.replyResolution(delivery);
        return{...delivery,...(replyResolution?{replyResolution}:{})};
      })}))};
  }


  replaceClaude(roomId:string,revision:number,previous:string,next:string):void{
    this.replaceMember(roomId,revision,previous,next);
  }

  replaceMember(roomId:string,revision:number,previous:string,next:string):void{
    const ledger=this.store.rooms,ids=ledger.members(roomId).map(member=>member.peerId);
    if(!ledger.leave(roomId,previous,revision))throw membershipChanged();
    ledger.join(roomId,next,revision+1);
    ids.push(next);
    this.rosterChanged(ledger.room(roomId)!,ids,'replace');
  }

  rosterChanged(room:Room,ids:string[],action:RoomRosterChange['action']|'replace'):void{
    for(const id of ids)this.store.selections.invalidate(id);
    this.store.event('room.roster',{action,roomId:room.id,revision:room.revision},ids);
    this.ports.rosterChanged?.(room,ids);
  }

  adopted(room:Room):void{
    const ids=this.store.cooperationMembers(room.id);
    for(const id of ids)this.store.selections.invalidate(id);
    this.ports.rosterChanged?.(room,ids);
  }

  async roster(change:RoomRosterChange,actor:Actor|undefined,proof:unknown):Promise<Room>{
    await this.ports.authorizeRoster(change,actor,proof);
    const ledger=this.store.rooms,room=change.action==='create'?undefined:ledger.room(change.roomId);
    const ids=change.action==='create'?change.peerIds:ledger.members(change.roomId).map(m=>m.peerId);
    if(change.action==='join'&&!ids.includes(change.peerId))ids.push(change.peerId);
    return this.ports.changeRoster(change,ids,()=>this.store.transaction(()=>{
      if(change.action!=='create'&&(!room||room.archived||ledger.room(change.roomId)?.revision!==change.revision))throw membershipChanged();
      if(actor&&room&&this.context(actor).room.id!==room.id)throw membershipChanged();
      const candidates=change.action==='create'?ids:change.action==='join'?[change.peerId]:[];
      for(const id of candidates){
        const peer=this.store.peer(id);
        if(!['root','fork'].includes(peer.kind)||peer.host==='agy'&&peer.owner==='user'&&this.memberFacts(peer).user_window!=='here')
          throw new BridgeError('room_invalid_member','房间只接收已核验的独立会话。');
      }
      let next:Room;
      switch(change.action){
        case'create':
          if(actor&&!ids.includes(this.store.resolve(actor)?.id??''))throw membershipChanged();
          if(ids.length<2)throw new BridgeError('room_invalid_roster','至少选择两个不同成员。');
          next=ledger.create(ids);break;
        case'join':ledger.join(change.roomId,change.peerId,change.revision);next=ledger.room(change.roomId)!;break;
        case'leave':
          if(room!.kind!=='room')throw legacyPairExitError(change.roomId);
          ledger.leave(change.roomId,change.peerId,change.revision);next=ledger.room(change.roomId)!;break;
        case'archive':
          if(room!.kind!=='room')throw legacyPairExitError(change.roomId);
          next=ledger.archive(change.roomId);break;
        default:
          ledger.setPaused(change.roomId,change.action==='pause');next=ledger.room(change.roomId)!;
      }
      if(next.revision!==room?.revision||!room)this.rosterChanged(next,ids,change.action);
      return next;
    }),actor);
  }

  claim(key:RoomDeliveryKey,epoch:string,attempts:number):RoomDelivery|undefined{
    if(!this.store.rooms.claim(key,epoch,attempts))return;
    return this.store.rooms.delivery(key);
  }

  receipt(key:RoomDeliveryKey,expected:Pick<RoomDelivery,'attempts'|'epoch'>,
    state:'runtimeQueued'|'contextObserved'|'held'|'refused'|'expired'|'unknown',evidence?:string):RoomDelivery|undefined{
    return this.store.rooms.transition(key,state,{expected,evidence});
  }
}
