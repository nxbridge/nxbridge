import type {RoomOutboundBucket,RoomOutboundCopy,RoomOutboundFacts} from '../../storage/rooms.js';
import type {RoomDeliveryState,RoomMemberView} from '../../shared/room-model.js';
import {clip} from '../../integration/room-copy.js';

const deliveryEvidence={
  accepted:'saved',sending:'delivery claimed',runtimeQueued:'native queue acknowledged',held:'delivery held',
  unknown:'submission outcome unknown',contextObserved:'context observed',responded:'linked reply recorded',
  refused:'refused',expired:'expired',
} satisfies Record<RoomDeliveryState,string>;

const reasonText={
  room_paused:['room paused','房间已暂停'],
  disabled:['member disabled','成员已停用'],member_paused:['member paused','成员已暂停'],
  awaiting_human:['waiting for native user input','等待原生窗口的人工操作'],
  context_changing:['context changing','对话正在切换'],route_unverified:['recipient route unverified','接收通道尚待核验'],
  delivery_held:['delivery held','投递暂缓'],next_pull:["waiting for recipient's next pickup",'等待对方下次取件'],
  recipient_active:['recipient turn active','收件人正在进行一轮工作'],
} satisfies Record<string,readonly [string,string]>;

export type RoomOutboundReason=keyof typeof reasonText;

const countText={accepted:['queued','条待送'],topic_held:['topic-held','条待话题放行'],sending:['claimed','条已领取待确认'],
  runtimeQueued:['native-queued','条宿主已接收待处理'],held:['held','条暂缓'],unknown:['unconfirmed','条结果不明'],
  awaiting_reply:['awaiting reply','条待回复'],
} satisfies Record<RoomOutboundBucket,readonly [string,string]>;

export function roomOutboundStatus(facts:RoomOutboundFacts,members:readonly RoomMemberView[],queuedReason:(peerId:string)=>RoomOutboundReason|undefined){
  if(!facts.totals.length&&!facts.activeTotals?.length)return;
  const counts=new Map<string,Partial<Record<RoomOutboundBucket,number>>>();
  for(const {peerId,bucket,count} of facts.totals){
    const member=counts.get(peerId)??{};
    member[bucket]=count;
    counts.set(peerId,member);
  }
  const activeCounts=new Map(facts.activeTotals?.map(({peerId,offered,observed})=>[peerId,{offered,observed}]));
  const reasons=new Map<string,RoomOutboundReason|undefined>();
  const recipients=members.flatMap(member=>{
    const pending=counts.get(member.member_id),active=activeCounts.get(member.member_id);
    if(!pending&&!active)return[];
    const reason=pending?.accepted?queuedReason(member.member_id):undefined;
    reasons.set(member.member_id,reason);
    return[{member_id:member.member_id,counts:pending??{},...(reason?{queued_reason:reason}:{}),...(active?{active_delivery:active}:{})}];
  });
  const recent=new Map<string,{message_id:string;topic_id?:string;recipients:ReturnType<typeof recipientView>[]}>();
  const names=new Map(members.map(member=>[member.member_id,clip(member.name,32)]));
  function recipientView(copy:RoomOutboundCopy){
    const reason=copy.eligibility==='deferred'?'topic_held':copy.state==='accepted'?reasons.get(copy.peerId):undefined;
    return{member_id:copy.peerId,addressed:!!copy.addressed,transport:copy.state,eligibility:copy.eligibility,
      evidence:deliveryEvidence[copy.state],...(reason?{reason}:{}),
      ...(copy.activeDelivery?{active_delivery:copy.activeDelivery}:{}),
      ...(copy.completed?{completed:true as const}:{}),
      ...(copy.replyRequired?{reply_required:true as const,reply_open:!!copy.replyOpen}:{}),
      ...(copy.resolution&&copy.resolution!=='answered'?{reply_resolution:copy.resolution}:{}),
      ...(copy.replyMessageId?{linked_reply_id:copy.replyMessageId}:{}),
      ...(copy.repliedAt!==null?{reply_recorded:true as const}:{})};
  }
  for(const copy of facts.recent){
    const message=recent.get(copy.messageId)??{message_id:copy.messageId,...(copy.topicId?{topic_id:copy.topicId}:{}),recipients:[]};
    message.recipients.push(recipientView(copy));
    recent.set(copy.messageId,message);
  }
  const parts=(lang:0|1)=>recipients.map(({member_id,counts,queued_reason,active_delivery})=>{
    const label=names.get(member_id)??member_id;
    const summary=(Object.keys(counts) as RoomOutboundBucket[]).map(bucket=>`${counts[bucket]} ${countText[bucket][lang]}`);
    if(queued_reason)summary.push(reasonText[queued_reason][lang]);
    if(active_delivery?.offered)summary.push(`${active_delivery.offered} ${lang===0?'offered this turn (not yet confirmed)':'条已送给它这一轮（还没确认看到）'}`);
    if(active_delivery?.observed)summary.push(`${active_delivery.observed} ${lang===0?'confirmed seen this turn':'条已确认它这一轮看到了'}`);
    return `${label} ${summary.join(lang===0?', ':'、')}`;
  });
  const heading=facts.totals.length?['Sent messages pending','发件待处理']:['Sent messages','发件状态'];
  return{recipients,recent:[...recent.values()],status_text:{en:clip(`${heading[0]} · ${parts(0).join(' · ')}`,300),
    zh:clip(`${heading[1]} · ${parts(1).join(' · ')}`,300)}};
}
