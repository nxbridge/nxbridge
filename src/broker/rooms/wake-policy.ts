import type {Store} from '../../storage/store.js';
import type {RoomPendingActivity} from '../../storage/rooms.js';
import type {BridgeConfig} from '../../types.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';

export type PassiveWakePolicy=Pick<BridgeConfig,'passiveWakeMinutes'|'passiveWakeMessages'>;


export function isPassiveRoomCopy({message,delivery}:{
  message:Pick<RoomPendingActivity['message'],'intent'|'broadcast'>;
  delivery:Pick<RoomPendingActivity['delivery'],'addressed'|'replyRequired'>;
}):boolean{
  return !delivery.addressed&&!delivery.replyRequired&&
    message.intent!=='operator'&&(!message.broadcast||message.intent==='close');
}
const eligible=({delivery}:RoomPendingActivity)=>delivery.eligibility==='ready'&&!['responded','refused','expired'].includes(delivery.state);
const accepted=({delivery}:RoomPendingActivity)=>delivery.state==='accepted'&&delivery.eligibility==='ready';

function pendingPassive(work:readonly RoomPendingActivity[]){
  let count=0,oldestAt=Infinity;
  for(const activity of work)if(accepted(activity)&&isPassiveRoomCopy(activity)){
    count++;
    oldestAt=Math.min(oldestAt,activity.message.createdAt);
  }
  return{count,oldestAt};
}

function passiveDue(policy:PassiveWakePolicy,count:number,oldestAt:number):boolean{
  return count>=policy.passiveWakeMessages||Date.now()-oldestAt>=policy.passiveWakeMinutes*60_000;
}

function immediate(store:Store,{message,delivery}:RoomPendingActivity):boolean{
  if(message.intent==='operator'||message.intent==='close'||message.broadcast||delivery.replyRequired)return true;
  return message.intent!=='progress'||!!message.topicId&&(store.rooms.topics.throughOrder(message.topicId,delivery.membershipId)??0)>=message.order;
}


export function roomNeedsTurn(store:Store,activity:RoomPendingActivity,work:readonly RoomPendingActivity[],
  policy:PassiveWakePolicy=DEFAULT_CONFIG,batch?:Parameters<Store['rooms']['passiveWakeBatch']>[1]):boolean{
  if(!eligible(activity))return false;
  if(!isPassiveRoomCopy(activity))return immediate(store,activity);
  const {membershipId,peerId}=activity.delivery;
  if(!batch||store.getPeer(peerId)?.state!=='ready')return false;
  const pending=pendingPassive(work),claimed=store.rooms.passiveWakeBatch(membershipId,batch);
  return passiveDue(policy,pending.count+claimed.count,Math.min(pending.oldestAt,claimed.oldestAt??Infinity));
}


export function roomWakeWork(store:Store,work:readonly RoomPendingActivity[],policy:PassiveWakePolicy=DEFAULT_CONFIG):RoomPendingActivity[]{
  if(!work.length)return[];
  let due=false;
  if(store.getPeer(work[0]!.delivery.peerId)?.state==='ready'){
    const {count,oldestAt}=pendingPassive(work);
    due=passiveDue(policy,count,oldestAt);
  }
  return work.filter(activity=>accepted(activity)&&(isPassiveRoomCopy(activity)?due:immediate(store,activity)));
}
