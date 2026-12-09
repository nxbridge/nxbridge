import type {Store} from '../../storage/store.js';
import type {RoomPendingActivity} from '../../storage/rooms.js';


export function roomShouldWake(store:Store,{message,delivery}:RoomPendingActivity):boolean{
  return delivery.state==='accepted'&&roomNeedsTurn(store,{message,delivery});
}


export function roomNeedsTurn(store:Store,{message,delivery}:RoomPendingActivity):boolean{
  if(delivery.eligibility!=='ready'||['responded','refused','expired'].includes(delivery.state))return false;
  if(message.intent==='operator'||message.intent==='close'||message.broadcast||delivery.replyRequired)return true;
  if(message.topicId&&(store.rooms.topics.throughOrder(message.topicId,delivery.membershipId)??0)>=message.order)return true;
  if(message.intent==='progress')return false;
  return delivery.addressed||!!message.topicId&&store.rooms.topics.firstOrder(message.topicId)===message.order;
}
