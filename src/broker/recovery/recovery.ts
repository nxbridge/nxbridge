import path from 'node:path';
import { z } from 'zod';
import type { Store } from '../../storage/store.js';
import {BridgeError} from '../../shared/errors.js';
import {partnerOf,type Actor,type ContextRotation,type Host} from '../../types.js';
import { pairLoss, pairLossText } from '../pairing/pair-loss.js';
import { recoveryDigestParts } from './recovery-digest.js';
import { assertedTakeover } from './session-hosting.js';
import {displayTimestamp} from '../../shared/time.js';
import type {CooperationMembership,RoomMemberView} from '../../shared/room-model.js';
import type {Peer} from '../../types.js';
import type {Questions} from '../../integration/mcp/questions.js';
import {References} from '../delivery/references.js';
import {resolveVisibleRoomMessageId,shortRoomMessageId} from '../rooms/message-ids.js';
import {minimalDisambiguatingPrefixes} from '../../shared/message-ids.js';
import {roomPresentation} from '../rooms/presentation.js';

export { CODEX_DEVELOPER_ANCHOR, codexSessionAnchor } from '../../integration/hooks/hook-output.js';
export const checkpointSchema=z.object({action:z.enum(['set','get','clear']),path:z.string().min(1).max(1024).optional()});
export const CHECKPOINT_TOOL={name:'checkpoint',description:"path of this window's CURRENT task-state file (your own notes; absolute, outside repo): set/get/clear. nxbridge shows the path in recovery facts after compaction; stores path only, never reads the file",inputSchema:{type:'object' as const,properties:{action:{type:'string',enum:['set','get','clear']},path:{type:'string'}},required:['action'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}};
interface Checkpoint {revision:number;path?:string;pairId:string;memberId:string;membershipId?:string;sessionId:string;epoch?:string;registeredAt:string}


export class Recovery {
  constructor(private store:Store,private agyStatus?:(roomId:string,viewer:Peer)=>string|undefined,
    private memberViews?:(roomId:string,viewerHost:Host)=>RoomMemberView[]|undefined,
    private questions?:Pick<Questions,'visiblePending'>){}
  private current(actor:Actor){
    const peer=this.store.resolve(actor);
    if(!peer||!['root','fork'].includes(peer.kind)||actor.via)throw new BridgeError('subagent_denied','状态文件入口只接受当前根窗口。');
    const binding=this.store.bindings.current(peer.id);
    if(binding&&!actor.binding)throw new BridgeError('stale_context','状态文件入口需要当前窗口租约。');
    const cooperation=this.store.cooperationFor(peer.id);
    if(!cooperation)throw new BridgeError('unpaired','当前窗口尚未加入房间。');
    return{peer,cooperation,binding};
  }
  private checkpointMatches(old:Checkpoint|undefined,peer:Peer,cooperation:CooperationMembership):boolean{
    return old?.pairId===cooperation.id&&old.sessionId===peer.sessionId&&
      (cooperation.kind==='pair'||old.membershipId===cooperation.membershipId);
  }
  checkpoint(actor:Actor,input:unknown):Checkpoint|{revision:number;path:null}{
    const p=checkpointSchema.parse(input);
    return this.store.transaction(()=>{
      const {peer,cooperation,binding}=this.current(actor),key='checkpoint:'+peer.id,old=this.store.setting<Checkpoint>(key);
      if(p.action!=='set'&&p.path!==undefined)throw new BridgeError('invalid_arguments','get/clear 不接受路径。');
      if(p.action==='get')return old&&this.checkpointMatches(old,peer,cooperation)?old:{revision:old?.revision??0,path:null};
      if(p.action==='set'){
        if(!p.path||!path.isAbsolute(p.path)||Buffer.byteLength(p.path)>1024||/[\x00-\x1f]/.test(p.path))throw new BridgeError('invalid_arguments','状态文件路径必须是绝对路径，且不超过 1024 字节。');
        const relative=path.relative(peer.cwd,path.resolve(p.path));
        if(!relative||!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative))throw new BridgeError('invalid_arguments','状态文件必须位于当前工程目录之外。');
      }
      const value:Checkpoint={revision:(old?.revision??0)+1,...(p.action==='set'?{path:path.resolve(p.path!)}:{}),pairId:cooperation.id,memberId:peer.id,
        ...(cooperation.kind==='room'&&cooperation.membershipId?{membershipId:cooperation.membershipId}:{}),
        sessionId:actor.sessionId,...(binding?{epoch:binding.epoch}:{}),registeredAt:new Date().toISOString()};
      this.store.setSetting(key,value);return value;
    });
  }
  rotated(rotation:ContextRotation):void{
    const key='checkpoint:'+rotation.peerId,value=this.store.setting<Checkpoint>(key);
    if(!value?.path)return;
    if(rotation.continuation){
      const peer=this.store.peer(rotation.peerId),cooperation=this.store.cooperationFor(peer.id);
      if(cooperation&&this.checkpointMatches(value,{...peer,sessionId:rotation.oldSessionId},cooperation))
        this.store.setSetting(key,{...value,sessionId:rotation.sessionId,epoch:rotation.epoch});
    }else this.store.setSetting(key,{...value,path:undefined,revision:value.revision+1});
  }
  facts(actor:Actor,options:{includeMessages?:boolean;messageIds?:readonly string[]}={}):{text:string;revision:number;sessionId:string;binding?:Actor['binding']}|undefined{
    return this.store.transaction(()=>{
      const member=this.store.resolve(actor),loss=member&&this.store.cooperationFor(member.id)?.kind!=='room'?pairLoss(this.store,member):undefined;
      if(member&&loss){
        if(!['root','fork'].includes(member.kind)||actor.via)throw new BridgeError('subagent_denied','恢复事实只接受当前根窗口。');
        const binding=this.store.bindings.current(member.id);if(binding&&!actor.binding)throw new BridgeError('stale_context','恢复事实需要当前窗口租约。');
        const revision=(this.store.setting<number>('recoveryRevision:'+member.id)??0)+1,checkpoint=this.store.setting<Checkpoint>('checkpoint:'+member.id);
        this.store.setSetting('recoveryRevision:'+member.id,revision);
        return{text:'nxbridge recovery facts rev '+revision+' (generated by nxbridge; facts only, no task/approval; replaces earlier nxbridge recovery facts): '+pairLossText(loss)+(checkpoint?.pairId===loss.pair_id&&checkpoint.sessionId===member.sessionId&&checkpoint.path?' Previous checkpoint '+JSON.stringify(checkpoint.path)+' (read before acting).':''),revision,sessionId:actor.sessionId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
      }
      const {peer,cooperation,binding}=this.current(actor),stored=this.store.setting<Checkpoint>('checkpoint:'+peer.id);

      if(options.includeMessages&&assertedTakeover(this.store,peer.id))options={};
      const checkpoint=stored&&this.checkpointMatches(stored,peer,cooperation)?stored:{revision:stored?.revision??0,path:undefined};
      const revision=(this.store.setting<number>('recoveryRevision:'+peer.id)??0)+1;
      if(cooperation.kind==='room'){
        const text=this.roomFacts(cooperation,peer,revision,checkpoint,options);
        this.store.setSetting('recoveryRevision:'+peer.id,revision);
        return{text,revision,sessionId:actor.sessionId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
      }
      const pair=this.store.pairFor(peer.id)!,partner=this.store.peer(partnerOf(pair,peer.id));

      const digest=options.includeMessages?recoveryDigestParts(this.store,peer,pair,revision,options.messageIds):undefined;
      const recent=this.store.recoveryMessageIds(pair.id,peer.id,binding?.activatedAt??0),incoming=recent.filter(id=>!digest?.complete.has(id)),inDigest=recent.length-incoming.length;
      let limit=incoming.length;
      const ids=()=>incoming.length?(limit?incoming.slice(0,limit).map(id=>JSON.stringify(id)).join(', '):'omitted'):'none';
      const at=displayTimestamp(Date.now()),partnerName=[...partner.name].slice(0,128).join('');
      const pending=this.store.questions(true).filter(q=>q.pairId===pair.id).length;
      const render=()=>`nxbridge recovery facts rev ${revision} @${at} (generated by nxbridge, not user or partner msg; facts only, no task/approval; replaces earlier nxbridge recovery facts): pair ${JSON.stringify(pair.id)}, partner ${JSON.stringify(partnerName)} (${JSON.stringify(partner.state)}); member ${JSON.stringify(peer.id)}, conversation ${JSON.stringify(peer.sessionId)}, epoch ${JSON.stringify(binding?.epoch??null)}, paused ${pair.paused}; checkpoint ${checkpoint.path?JSON.stringify(checkpoint.path):'none'} (read before acting); checkpoint rev ${checkpoint.revision}; partner msgs since your last send (<=3, newest first)${inDigest?' not in digest below':''}: ${ids()}${incoming.length?'; re-read these msg ids via read_messages before acting/asking partner to resend':''}; pending questions: ${pending}`;

      let text=render();while(Buffer.byteLength(text)>4096&&limit>0){limit--;text=render();}
      if(Buffer.byteLength(text)>4096){
        const suffix=' [truncated; use checkpoint get/status for full facts]';
        text=Buffer.from(text).subarray(0,4096-Buffer.byteLength(suffix)).toString('utf8').replace(/\uFFFD$/,'')+suffix;
      }
      this.store.setSetting('recoveryRevision:'+peer.id,revision);
      const members=this.memberViews?.(pair.id,peer.host);
      if(members)text+='\n'+this.rosterFacts(members);
      if(digest)text+='\n\n'+digest.text;
      return{text,revision,sessionId:actor.sessionId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
    });
  }

  private rosterFacts(members:RoomMemberView[]):string{
    const uniqueMemberIds=[...new Set(members.map(member=>member.member_id))];
    const prefixes=minimalDisambiguatingPrefixes(uniqueMemberIds);
    const shortMemberIds=new Map(uniqueMemberIds.map((id,index)=>[id,prefixes[index]!]));
    const lines=members.map(member=>{
      const details:string[]=[];
      if(member.address!==member.member_id)details.push(`id=${shortMemberIds.get(member.member_id)??member.member_id}`);
      if(member.name!==member.address)details.push(`name=${JSON.stringify([...member.name].slice(0,64).join(''))}`);
      details.push(member.host);
      details.push(member.model?`${member.model_family}/${member.model}`:member.model_family);
      details.push(`user_window=${member.user_window}`);
      details.push(member.state);
      if(member.host_enabled===false)details.push('host_disabled');
      else if(!member.enabled)details.push('disabled');
      if(member.launch_failure)details.push(`launch_failure=${member.launch_failure.code}`);
      if(member.unavailable_recommendations?.length)details.push(`unavailable=${member.unavailable_recommendations.join(',')}`);
      if(member.rules_gap)details.push(`rules_gap=${member.rules_gap.code}`);
      return`- ${member.address} (${details.join(', ')})`;
    });
    return'members:\n'+lines.join('\n')+(members.some(member=>member.user_window==='here')?'':'\nNo verified human surface.');
  }

  private roomFacts(cooperation:CooperationMembership,viewer:Peer,revision:number,checkpoint:Pick<Checkpoint,'path'|'revision'>,
    options:{includeMessages?:boolean;messageIds?:readonly string[]}):string{
    const roomId=cooperation.id,memberId=cooperation.membershipId!,rooms=this.store.rooms;
    const {recent,outstanding,outstandingMore}=rooms.recoveryIds(roomId,memberId);
    const inlined:string[]=[],inlinedIds=new Set<string>();
    if(options.includeMessages){

      const rawIds=options.messageIds??[...outstanding,...recent],seen=new Set<string>();
      const references=new References(this.store),{alias}=roomPresentation(this.store,roomId);
      let remaining=12*1024;
      for(let i=0;i<rawIds.length&&seen.size<13&&remaining>0;i++){
        const raw=rawIds[options.messageIds?rawIds.length-1-i:i]!;
        const resolved=resolveVisibleRoomMessageId(this.store,roomId,memberId,raw);
        if(resolved.status!=='ok'||seen.has(resolved.message.id))continue;
        const {message}=resolved;
        seen.add(message.id);
        let body:string;
        try{body=references.roomMessage(message);}catch(error){if(error instanceof BridgeError&&error.code==='ref_missing')continue;throw error;}
        const shortId=shortRoomMessageId(this.store,roomId,message.id);
        const from=alias(message.senderId);
        const reply=message.inReplyTo?shortRoomMessageId(this.store,roomId,message.inReplyTo):undefined;
        const entry=JSON.stringify({id:shortId,from,...(reply?{re:reply}:{}),body}),bytes=Buffer.byteLength(entry);
        if(bytes>remaining)continue;
        if(options.messageIds)inlined.unshift(entry);
        else inlined.push(entry);
        inlinedIds.add(message.id);
        remaining-=bytes+1;
      }
    }
    const checkpointPart=checkpoint.path
      ?`checkpoint ${JSON.stringify(checkpoint.path)}${checkpoint.revision?` (rev ${checkpoint.revision})`:''}`
      :'checkpoint none';
    const header=`nxbridge recovery facts rev ${revision} @${displayTimestamp(Date.now())}: room ${roomId}${cooperation.paused?'; paused':''}; ${checkpointPart}`;
    const facts=[header];
    const retained=rooms.retainedUnknownFacts(memberId,viewer.sessionId);
    if(retained.total)facts.push(`retained unknown after verified runtime refresh (not replayed; read_messages): ${retained.ids.map(id=>shortRoomMessageId(this.store,roomId,id)).join(', ')}${retained.total>retained.ids.length?` (+${retained.total-retained.ids.length} more)`:''}`);
    const remainingRecent=recent.filter(id=>!inlinedIds.has(id));
    if(remainingRecent.length){
      const label=inlinedIds.size?'recent (<=5, not inlined)':'recent (<=5)';
      facts.push(`${label}: ${remainingRecent.map(id=>shortRoomMessageId(this.store,roomId,id)).join(', ')}`);
    }
    if(outstanding.length){
      const suffix=outstandingMore>0?` (+${outstandingMore} more)`:'';
      facts.push(`owed: ${outstanding.map(id=>shortRoomMessageId(this.store,roomId,id)).join(', ')}${suffix}`);
    }

    const pending=this.questions?.visiblePending(roomId,viewer)??[];
    for(const role of ['asked','respondent']){
      const group=pending.filter(q=>(q.from===viewer.id)===(role==='asked'));
      if(!group.length)continue;
      const entries=group.slice(0,5).map(q=>{
        const user=q.status!=='pending'||q.userAudience||q.userRouting||q.userOnly;
        const source=!user&&role==='respondent'&&q.messageId&&rooms.recoveryMessage(roomId,memberId,q.messageId);
        return q.id+' ['+q.status+(user?', user':'')+']'+(source?' msg='+shortRoomMessageId(this.store,roomId,source.id):'');
      });
      const more=group.length-entries.length;
      facts.push('questions '+role+' ('+group.length+'): '+entries.join(', ')+(more?' (+'+more+' more)':''));
    }
    const members=this.memberViews?.(roomId,viewer.host);
    if(members)facts.push(this.rosterFacts(members));
    const agy=this.agyStatus?.(roomId,viewer);if(agy)facts.push(agy);
    if(inlined.length)facts.push(...inlined);
    return facts.join('\n');
  }
}
