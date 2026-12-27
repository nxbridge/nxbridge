import type {Store} from '../../storage/store.js';
import type {AgyRoute} from '../../hosts/agy/contracts.js';
import type {AgyRoomOriginal} from './agy-runtime.js';
import {receivedRoomMessage,roomPresentation} from './presentation.js';
import {shortRoomMessageId} from './message-ids.js';


export function agyTaskContext(store:Store,route:AgyRoute,originals:readonly AgyRoomOriginal[]){
  const first=originals[0]!.message,selected=new Set(originals.map(original=>original.message.id));
  const topics=store.rooms.taskTopics(originals.map(original=>original.message));
  const reference=(id:string)=>shortRoomMessageId(store,route.roomId,id);
  const presentation=roomPresentation(store,route.roomId);
  const observed=store.rooms.observedTaskContext(route.membershipId,first.order,topics).map(message=>
    receivedRoomMessage(store,message,store.rooms.delivery({messageId:message.id,membershipId:route.membershipId})!,undefined,
      {shortMessageId:true,shortRefs:true,presentation}));
  const pending=store.rooms.pendingGroupActivity(route.memberId).filter(original=>original.delivery.membershipId===route.membershipId&&
    original.message.order>first.order&&!selected.has(original.message.id));
  const op=pending.filter(original=>original.message.intent==='operator').slice(-2),
    related=pending.filter(original=>original.message.intent!=='operator'&&!!original.message.topicId&&topics.includes(original.message.topicId)).slice(-2);
  const refs=[...op.map(original=>'op '+reference(original.message.id)),...related.map(original=>'same topic '+reference(original.message.id))];
  const operator=observed.find(message=>message.intent==='operator')?.message_id;
  return{observed,newerThan:reference(first.id),operator,line:refs.length?'newer pending: '+refs.join(', ')+'; check before acting':undefined};
}
