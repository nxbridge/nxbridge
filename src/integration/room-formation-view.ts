import {HOST_METADATA} from '../shared/host-metadata.js';
import {formationRuleReasons} from '../shared/room-formation.js';
import type {RoomFormationCandidate,RoomFormationMemberReceipt,RoomFormationPlan,RoomFormationReceipt,RoomFormationSlot} from '../shared/room-formation.js';
import {applyStatusVisibility} from '../shared/status-visibility.js';
import type {AgyEnrollmentView,StatusProblem} from './room-copy.js';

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
      facts.rules_ready===false&&'尚未确认收到协作规则'].filter(Boolean).join(' · ')};
  }
  if(kind==='restore')return{key,label:`接回之前的后台 ${host}「${name}」`,
    description:'接着它原来的会话，保留之前的上下文'+(at?' · 上次活动 '+at:'')};
  const profile=slot.requested_profile??facts,profileText=[profile.model,profile.effort].filter(value=>value!==undefined).join('，');
  return{key,label:`新建后台 ${host}`,description:`由 nxbridge 在后台新开一个 ${host}${profileText?'（'+oneLine(profileText)+'）':''}，看不到之前的上下文`};
}

export const blockedFormation=(plan:RoomFormationPlan)=>plan.slots.some(slot=>slot.mode==='unavailable')||
  !!plan.reason_code&&plan.reason_code!=='formation_pending';

const holdText:Record<string,{zh:string;en:string}>={
  ...formationRuleReasons,
  waiting_rules:{zh:'成员还在确认协作规则',en:'members are confirming the collaboration rules'},
  room_promotion_pending:{zh:'还在等之前的消息确认送达，原来的配对照常可用',en:'a previous native delivery still needs its receipt; the pair remains usable'},
  room_promotion_unverified:{zh:'之前的原生投递缺少可核实的回执或退役凭据，原来的配对照常可用',en:'a previous native delivery lacks a verifiable receipt or retirement evidence; the pair remains usable'},
  formation_launch_pending:{zh:'之前的后台启动或回收仍在核对',en:'a previous background launch or retirement is still unverified'},
  formation_candidate_not_ready:{zh:'所选窗口尚未确认收到协作规则',en:'the chosen window has not confirmed adoption of the collaboration rules'},
  member_disabled:{zh:'成员已停用',en:'a member is disabled'},
  host_disabled:{zh:'宿主已停用',en:'a host is disabled'},
  formation_host_missing:{zh:'计划中的宿主启动入口已不可用',en:'a host in the plan is no longer installed'},
  formation_changed:{zh:'候选、成员名单或启动配置已改变',en:'a candidate, roster or launch configuration changed'},
  formation_origin_changed:{zh:'原发起窗口或对话已改变',en:'the requesting window or conversation changed'},
  image_ref_unavailable:{zh:'原消息的图片引用已失效',en:'the original draft attachment is no longer available'},
  inventory_unverified:{zh:'还没查清有哪些可用的会话',en:'Available sessions could not be verified'},
  lineage_choice:{zh:'这个窗口之前的搭档状态无法确认，请用 nxbridge pair 选择要配对的窗口',en:'the earlier partner could not be verified; use nxbridge pair to choose an existing window'},
  room_paused:{zh:'房间已暂停',en:'the room was paused'},
};

export function formationHoldText(code:string|undefined,language:'zh'|'en'):string{
  return code?holdText[code]?.[language]??code:language==='zh'?'组队条件尚未满足':'formation prerequisites are pending';
}

type FormationStatusView=Pick<RoomFormationPlan,'status'|'reason_code'|'reason_member'|'status_text'>&{draft_pending?:boolean;since?:number};
export function blockedFormationText(plan:Pick<RoomFormationPlan,'reason_code'|'reason_member'|'status_text'>):string{
  if(plan.reason_code==='rules_codex_session_start_required')return plan.status_text?.zh??formationHoldText(plan.reason_code,'zh');
  const reason=formationHoldText(plan.reason_code,'zh'),member=oneLine(plan.reason_member??'房间成员');
  return plan.reason_code?.startsWith('rules_')?`这次组不成房间：${member}换不上新规则（${reason}）。`:`组队暂缓。${reason}。`;
}

export function formationStateText(plan:FormationStatusView,language:'zh'|'en',enrollment?:{zh:string;en:string;owner:'auto'|'user'}):string|undefined{
  if((plan.status==='pending'||plan.status==='blocked')&&plan.reason_code==='rules_codex_session_start_required')
    return plan.status_text?.[language]??formationHoldText(plan.reason_code,language);
  const reason=formationHoldText(plan.reason_code,language);
  if(plan.status==='queued'){
    if(language==='en')return (enrollment?.en??`Room plan saved. Waiting while ${reason}. Formation continues automatically when ready; no action is needed.`)+
      (plan.draft_pending?(enrollment?.owner==='user'?' The original draft is saved.':' The original draft will be submitted when the room is formed.'):'');
    const waiting=plan.reason_code==='waiting_rules'?`等${oneLine(plan.reason_member??'房间成员')}换上新规则后自动完成，无需操作`:`${reason}。条件满足后自动完成，无需操作`;
    return (enrollment?.zh??`已排队：${waiting}。`)+(plan.draft_pending?(enrollment?.owner==='user'?'你的消息已保存。':'你的消息已保存，房间组好后自动发出。'):'');
  }
  if(plan.status==='blocked')return language==='zh'?blockedFormationText(plan):`The room plan is blocked. ${reason}.`;
}


export function formationStatusProblem(plan:FormationStatusView|undefined,enrollment:AgyEnrollmentView|undefined,now=Date.now()):StatusProblem|undefined{
  const zh=enrollment?.status_text?.zh??(plan&&formationStateText(plan,'zh'));
  const en=enrollment?.status_text?.en??(plan&&formationStateText(plan,'en'));
  if(!zh||!en)return;
  const owner=enrollment?.owner??(plan?.status==='blocked'||plan?.reason_code==='rules_codex_session_start_required'?'user':'auto');
  const problem={owner,zh,en};
  const since=enrollment?enrollment.since:plan?.status==='queued'?plan.since:undefined;
  return owner==='auto'?applyStatusVisibility(problem,{since},now):problem;
}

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
