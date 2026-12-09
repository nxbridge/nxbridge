import {HOST_METADATA} from '../shared/host-metadata.js';
import type {RoomFormationCandidate,RoomFormationMemberReceipt,RoomFormationPlan,RoomFormationReceipt,RoomFormationSlot} from '../shared/room-formation.js';

export function formationQuestions(plan:RoomFormationPlan){
  return plan.slots.filter(slot=>slot.mode==='choose').map(slot=>{
    const host=HOST_METADATA[slot.host].label;
    return{slot,host,title:`这个房间里的 ${host} 用哪个？`,
      options:slot.candidates.map(candidate=>formationOption(slot,candidate,host))};
  });
}

function activity(at:number|undefined):string|undefined{
  if(at===undefined)return;
  const minutes=Math.max(0,Math.floor((Date.now()-at)/60000));
  return minutes===0?'刚刚':minutes<60?`${minutes} 分钟前`:minutes<1440?`${Math.floor(minutes/60)} 小时前`:`${Math.floor(minutes/1440)} 天前`;
}

const oneLine=(value:string)=>value.replace(/[\u0000-\u001f\u007f-\u009f]/g,' ');
function formationOption(slot:RoomFormationSlot,{key,kind,facts}:RoomFormationCandidate,host:string){
  const name=oneLine(facts.name),at=activity(facts.last_active_at);
  if(kind==='attach'){
    const project=facts.cwd?.split(/[\\/]/).filter(Boolean).at(-1);
    return{key,label:`已打开的窗口「${name}」`,description:[project&&oneLine(project),at&&'最近活动 '+at,
      facts.rules_ready===false&&'这个窗口还没换上新规则，选它这次组不成房间'].filter(Boolean).join(' · ')};
  }
  if(kind==='restore')return{key,label:`接回之前的后台 ${host}「${name}」`,
    description:'接着它原来的会话，保留之前的上下文'+(at?' · 上次活动 '+at:'')};
  const profile=slot.requested_profile??facts,profileText=[profile.model,profile.effort].filter(value=>value!==undefined).join('，');
  return{key,label:`新建后台 ${host}`,description:`由 nxbridge 在后台新开一个 ${host}${profileText?'（'+oneLine(profileText)+'）':''}，看不到之前的上下文`};
}

export const blockedFormation=(plan:RoomFormationPlan)=>plan.slots.some(slot=>slot.mode==='unavailable')||
  !!plan.reason_code&&plan.reason_code!=='formation_pending';

export function priorFormationPrompt(pendingDraft:boolean,fromSend=false):string{
  if(pendingDraft)return fromSend?
    '你之前有一条消息还在等组房间，这条新消息没有发出，也没有排队。选好后发出的是之前那条。':
    '你之前有一条消息还在等组房间。选好后会处理那条消息。';
  return fromSend?
    '你之前有一个组房间计划还在等确认。这条消息没有发出，也没有排队。组成房间后可以重发。':
    '你之前有一个组房间计划还在等确认。';
}

const kindUser={self:'本窗口',retained:'已在房间里',attach:'已打开的窗口',restore:'接回之前的会话',new:'新建'};
const kindModel={self:'you',retained:'retained',attach:'attached',restore:'restored',new:'new'};

const named=(member:RoomFormationMemberReceipt,host:string)=>member.kind==='attach'||member.kind==='retained'&&!!member.name&&member.name.toLowerCase()!==host.toLowerCase();

export function formationReceiptText(receipt:RoomFormationReceipt):string{
  const members=receipt.members.map(member=>{
    const host=HOST_METADATA[member.host].label;
    if(member.activation==='unavailable')return `${host}（暂时加不进来：${oneLine(member.reason??'原因未知')}）`;

    const suffix=member.activation==='starting'?'，启动中':member.activation==='queued'?(member.kind==='retained'?'，消息先排队':'，暂时离线，消息先排队'):'';
    return `${host}${named(member,host)?'「'+oneLine(member.name)+'」':''}（${kindUser[member.kind]}${suffix}）`;
  });
  return '已组成房间：'+members.join('、')+'。'+(receipt.draft_message_id?'你的消息已保存，等待成员接收。':'');
}

export function formationReceiptModel(receipt:RoomFormationReceipt,earlier=false):string{
  const members=receipt.members.map(member=>`${member.name} (${member.host}, ${kindModel[member.kind]}${member.kind==='self'?'':', '+member.activation})`);
  const draft=receipt.draft_message_id?`${earlier?'Earlier message':'Message'} ${receipt.draft_message_id} saved for delivery (native receipt pending).`:'';
  return 'Room formed: '+members.join(', ')+'.'+(draft?' '+draft:'');
}
