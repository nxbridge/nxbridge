import {z} from 'zod';
import {BridgeError} from '../shared/errors.js';
import type {Store} from '../storage/store.js';
import {hostLabel,type Host,type Peer} from '../types.js';
import {targetSchema,text} from './requests/contracts.js';

export const memberControlFields={target_member_id:text.optional(),target:z.enum(['self','partner']).optional()};
export const memberControlTargetSchema=targetSchema.extend(memberControlFields);
type Selector=z.infer<typeof memberControlTargetSchema>;
export type MemberTargetCommand=(peer:Peer)=>string;
export interface MemberTargetFormatOptions {
  command?:MemberTargetCommand;
  ambiguousHeader?:string;
}
const sanitize=(value:string)=>value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
const candidateLabel=(peer:Peer)=>{
  const host=hostLabel(peer.host);
  return peer.name.toLowerCase()===host.toLowerCase()?sanitize(peer.name):`${sanitize(peer.name)}（${host}）`;
};
export const formatMemberCandidates=(peers:readonly Peer[],command?:MemberTargetCommand)=>
  peers.map(peer=>`  - ${candidateLabel(peer)} · ${sanitize(peer.cwd)} · ${command?command(peer):`--member ${peer.id}`}`).join('\n');
const formatCandidates=formatMemberCandidates;

export function nativeControlCaller(store:Store,native:NonNullable<Selector['native']>):Peer{
  const {host,pid,procStart}=native;
  const matches=store.bindings.all().filter(binding=>binding.active&&binding.host===host&&binding.pid===pid&&binding.procStart===procStart);
  if(matches.length!==1)throw new BridgeError('ambiguous_context','当前原生进程没有唯一窗口绑定，请明确选择成员。');
  return store.peer(matches[0]!.peerId);
}

function unique(peers:Peer[],format?:MemberTargetFormatOptions):Peer|undefined{
  if(peers.length>1){
    const header=format?.ambiguousHeader??(format?.command?'有多个可操作的成员，请运行下面其中一条命令：':'有多个可操作的成员，请指定 target_member_id 或 --member：');
    throw new BridgeError('target_required',`${header}\n${formatCandidates(peers,format?.command)}`);
  }
  return peers[0];
}

export function roomControlMember(store:Store,caller:Peer,selector:Pick<Selector,'target_member_id'|'target'>,
  {host,otherOnly=false,includeSelf=false,command,ambiguousHeader}:{host?:Host;otherOnly?:boolean;includeSelf?:boolean;command?:MemberTargetCommand;ambiguousHeader?:string}={}):Peer{
  const membership=store.cooperationFor(caller.id);
  const members=membership?store.cooperationMembers(membership.id):[caller.id];
  const matches=members.map(id=>store.peer(id)).filter(peer=>{
    if(host&&peer.host!==host)return false;
    if(otherOnly||selector.target==='partner')return peer.id!==caller.id&&selector.target!=='self';
    if(selector.target==='self')return peer.id===caller.id;
    return includeSelf||!!selector.target_member_id||peer.id!==caller.id;
  });
  const target=selector.target_member_id?matches.find(peer=>peer.id===selector.target_member_id):unique(matches,{command,ambiguousHeader});
  if(target)return target;
  if(selector.target_member_id||host&&membership)throw new BridgeError('invalid_target','目标与当前房间或成员选择不一致。');
  if(membership)throw new BridgeError('no_member_match','当前房间里没有符合条件的可操作成员。');
  throw new BridgeError('unpaired','当前窗口没有可操作的房间成员。');
}


export function terminalControlMember(store:Store,selector:Selector,host?:Host,eligible:(peer:Peer)=>boolean=peer=>peer.kind!=='subagent',format?:MemberTargetCommand|MemberTargetFormatOptions):Peer{
  const opts:MemberTargetFormatOptions=typeof format==='function'?{command:format}:format??{};
  const accepts=(peer:Peer)=>(!host||peer.host===host)&&(!selector.session_id||peer.sessionId===selector.session_id)&&eligible(peer);
  const explicit=selector.target_member_id??selector.peer_id;
  if(selector.target||selector.target_member_id&&selector.peer_id&&selector.target_member_id!==selector.peer_id)
    throw new BridgeError('invalid_target','终端成员选择互相冲突。');
  let roomId=selector.pair_id;
  if(selector.native){
    const room=store.cooperationFor(nativeControlCaller(store,selector.native).id);
    if(!room||roomId&&roomId!==room.id)throw new BridgeError('pair_selector_mismatch','所选房间与当前窗口不一致。');
    roomId=room.id;
  }
  if(explicit){
    const peer=store.peer(explicit);
    if(!accepts(peer)||roomId&&store.cooperationFor(peer.id)?.id!==roomId)
      throw new BridgeError('target_mismatch','目标成员与所选房间、宿主或会话不一致。');
    return peer;
  }
  const candidates=roomId?store.cooperationMembers(roomId).map(id=>store.peer(id)).filter(peer=>store.cooperationFor(peer.id)?.id===roomId):
    store.peers().filter(peer=>selector.session_id||store.cooperationFor(peer.id));
  const matches=candidates.filter(accepts);
  if(selector.session_id&&matches.length>1){
    const header=opts.command?'原会话 ID 对应多个成员，请运行下面其中一条命令：':'原会话 ID 对应多个成员，请明确指定 --member：';
    throw new BridgeError('ambiguous_context',`${header}\n${formatCandidates(matches,opts.command)}`);
  }
  const peer=unique(matches,opts);
  if(!peer)throw new BridgeError('unpaired','找不到符合条件的房间成员。');
  return peer;
}
