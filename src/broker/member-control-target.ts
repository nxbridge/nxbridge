import {z} from 'zod';
import {BridgeError} from '../shared/errors.js';
import type {Store} from '../storage/store.js';
import type {Host,Peer} from '../types.js';
import {targetSchema,text} from './requests/contracts.js';

export const memberControlFields={target_member_id:text.optional(),target:z.enum(['self','partner']).optional()};
export const memberControlTargetSchema=targetSchema.extend(memberControlFields);
type Selector=z.infer<typeof memberControlTargetSchema>;
export function nativeControlCaller(store:Store,native:NonNullable<Selector['native']>):Peer{
  const {host,pid,procStart}=native;
  const matches=store.bindings.all().filter(binding=>binding.active&&binding.host===host&&binding.pid===pid&&binding.procStart===procStart);
  if(matches.length!==1)throw new BridgeError('ambiguous_context','当前原生进程没有唯一窗口绑定，请明确选择成员。');
  return store.peer(matches[0]!.peerId);
}

function unique(peers:Peer[]):Peer|undefined{
  if(peers.length>1)throw new BridgeError('target_required','有多个可操作的成员，请指定 target_member_id 或 --member。');
  return peers[0];
}

export function roomControlMember(store:Store,caller:Peer,selector:Pick<Selector,'target_member_id'|'target'>,
  {host,otherOnly=false,includeSelf=false}:{host?:Host;otherOnly?:boolean;includeSelf?:boolean}={}):Peer{
  const membership=store.cooperationFor(caller.id);
  const members=membership?store.cooperationMembers(membership.id):[caller.id];
  const matches=members.map(id=>store.peer(id)).filter(peer=>{
    if(host&&peer.host!==host)return false;
    if(otherOnly||selector.target==='partner')return peer.id!==caller.id&&selector.target!=='self';
    if(selector.target==='self')return peer.id===caller.id;
    return includeSelf||!!selector.target_member_id||peer.id!==caller.id;
  });
  const target=selector.target_member_id?matches.find(peer=>peer.id===selector.target_member_id):unique(matches);
  if(target)return target;
  if(selector.target_member_id||host&&membership)throw new BridgeError('invalid_target','目标与当前房间或成员选择不一致。');
  throw new BridgeError('unpaired','当前窗口没有可操作的房间成员。');
}


export function terminalControlMember(store:Store,selector:Selector,host?:Host,eligible:(peer:Peer)=>boolean=peer=>peer.kind!=='subagent'):Peer{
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
  if(selector.session_id&&matches.length>1)throw new BridgeError('ambiguous_context','原会话 ID 对应多个成员，请明确指定 --member。');
  const peer=unique(matches);
  if(!peer)throw new BridgeError('unpaired','找不到符合条件的房间成员。');
  return peer;
}
