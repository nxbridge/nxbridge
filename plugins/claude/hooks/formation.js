import { call, captureContext, OFF_TEXT } from './mod-control.js';
import {sendFailure,invocation as newInvocation,observeInvocation} from './mod-outcome.js';
import {helperOutcomeError} from './mod-helper.js';
import { modelMessage, userMessage } from './errors.js';
import { nativeForm } from './native-form.js';
import { inputSource, attestedHuman } from './human-origin.js';
import { pairingCommand, openPartnerCall } from './pairing.js';




export const FORMATION={


  ops:{prepare:'formation-prepare',form:'formation-form',commit:'formation-commit',cancel:'formation-cancel',release:'formation-release',get:'formation-get',refresh:'formation-refresh'},

  reshow:['formation_changed','formation_expired','formation_choice_required'],

  expired:['formation_expired'],

  held:['formation_form_claimed'],

  replaced:['formation_lease_changed'],

  noChoice:['formation_choice_not_required'],

  notReady:['formation_candidate_not_ready'],


  unsupported:['unknown_mod_operation','unknown_method','formation_unavailable'],
};
const isCode=(error,kind)=>FORMATION[kind].includes(error?.code);

let formationCap,queueCap=false;
export function observeFormation(value,authoritative=false){
  const caps=value&&typeof value==='object'&&value.capabilities&&typeof value.capabilities==='object'?value.capabilities:undefined;
  if(caps){formationCap=caps.formation===true||typeof caps.formation==='number'&&caps.formation>=1;queueCap=caps.formation_queue===true;}
  else if(authoritative){formationCap=false;queueCap=false;}
}

export const formationSupport=()=>formationCap;
export const formationClientOptions=()=>({formation_capability:queueCap?2:1});
const HOST_LABEL={claude:'Claude',codex:'Codex',agy:'Gemini'};
export const hostLabel=host=>HOST_LABEL[host]??String(host);

const SLOT_REASON={workspace_untrusted:host=>`这个文件夹在 ${hostLabel(host)} 里还没设为信任`,invalid_config:'nxbridge 配置有误（可运行 nxbridge doctor 查看）',host_disabled:host=>`已在配置里关闭（hosts.${host}.enabled=false）`,member_disabled:'已在设置里关闭',waiting_rules:'还在等成员换上新规则',room_promotion_pending:'还在等之前的消息确认送达，原来的配对照常可用',inventory_unverified:'还没查清有哪些可用的会话',creation_disabled:'当前配置不允许新建后台成员',formation_unavailable:'暂时没法组房间',formation_launch_pending:'之前的后台启动或回收仍在核对'};
const slotReason=(code,host)=>{const text=code?SLOT_REASON[code]??'原因代码 '+code:'原因未知';return typeof text==='function'?text(host):text;};

const PLAN_REASON={waiting_rules:'成员还在确认协作规则',room_promotion_pending:'还在等之前的消息确认送达，原来的配对照常可用',
  room_promotion_unverified:'之前的原生投递缺少可核实的回执或退役凭据，原来的配对照常可用',
  member_disabled:'有成员的 nxbridge 已关闭',host_disabled:'有宿主已停用',formation_unavailable:'暂时没法组房间',
  formation_host_missing:'计划中的宿主启动入口已不可用',
  formation_launch_pending:'之前的后台启动或回收仍在核对',rules_carrier_unsupported:'请升级 Claude，当前版本无法接收协作规则',
  rules_refresh_unavailable:'当前无法自动刷新 Codex 会话',rules_hook_trust_required:'需要在 Codex 确认信任 nxbridge 的规则 hook',
  rules_restart_incomplete:'尚未核实原 Codex 会话的重启结果',rules_session_unverified:'尚未确认收到协作规则，当前没有可以自动完成的路径',
  formation_changed:'候选、成员名单或启动配置已改变',formation_origin_changed:'原发起窗口或对话已改变',image_ref_unavailable:'原消息的图片引用已失效',room_paused:'房间已暂停'};
const planReason=code=>PLAN_REASON[code]??'原因代码 '+code;
const transient=code=>['waiting_rules','room_promotion_pending','formation_launch_pending'].includes(code);
const reasonMember=plan=>(plan?.reason_member??'房间成员').replace(/[\u0000-\u001f\u007f-\u009f]/g,' ');
const blockedPlanText=plan=>plan.reason_code?.startsWith('rules_')?
  `这次组不成房间：${reasonMember(plan)}换不上新规则（${planReason(plan.reason_code)}）。`:`组队暂缓。${planReason(plan.reason_code)}。`;
export const formationPlanText=plan=>plan?.status==='queued'?
  `已排队：${plan.reason_code==='waiting_rules'?`等${reasonMember(plan)}换上新规则后自动完成，无需操作`:`${planReason(plan.reason_code)}。条件满足后自动完成，无需操作`}。${plan.draft_pending?'你的消息已保存，房间组好后自动发出。':''}`:
  plan?.status==='blocked'?blockedPlanText(plan):undefined;
const planBlocked=plan=>plan.status==='pending'&&typeof plan.reason_code==='string'&&plan.reason_code?
  {status:'blocked',plan_reason:plan.reason_code,slots:[],...(plan.reason_member?{reason_member:plan.reason_member}:{})}:undefined;

const stopOf=plan=>{const slots=blockedSlots(plan);return slots.length?{status:'blocked',slots}:planBlocked(plan);};
const cwdTail=cwd=>typeof cwd==='string'?cwd.split(/[\\/]+/).filter(Boolean).at(-1):undefined;

export function relativeTime(at,now=Date.now()){
  if(!Number.isFinite(at))return;
  const minutes=Math.floor(Math.max(0,now-at)/60000);
  return minutes<1?'刚刚':minutes<60?`${minutes} 分钟前`:minutes<1440?`${Math.floor(minutes/60)} 小时前`:`${Math.floor(minutes/1440)} 天前`;
}

const profileText=(facts,profile)=>{const parts=[facts?.model??profile?.model,facts?.effort??profile?.effort].filter(value=>value!==undefined&&value!==null&&value!=='');return parts.length?`（${parts.join('，')}）`:'';};
function candidateOption(slot,candidate,now){
  const host=hostLabel(slot.host),facts=candidate.facts??{},seen=relativeTime(facts.last_active_at,now);

  if(candidate.kind==='attach')return{label:`已打开的窗口「${facts.name}」`,description:[cwdTail(facts.cwd),seen&&'最近活动 '+seen,facts.rules_ready===false&&'尚未确认收到协作规则'].filter(Boolean).join(' · ')};
  if(candidate.kind==='restore')return{label:`接回之前的后台 ${host}「${facts.name}」`,description:'接着它原来的会话，保留之前的上下文'+(seen?' · 上次活动 '+seen:'')};
  return{label:`新建后台 ${host}`,description:`由 nxbridge 在后台新开一个 ${host}${profileText(facts,slot.requested_profile)}，看不到之前的上下文`};
}


const SHOWN=3;

const SKIP_OPTION={label:'这次先不组房间',description:'什么都不会改；之后发信时会再问你',cancel:true};
export function formationQuestions(plan,now=Date.now()){
  const perHost=new Map();
  return plan.slots.filter(slot=>slot.mode==='choose').map(slot=>{
    const host=hostLabel(slot.host),fresh=slot.candidates.find(candidate=>candidate.kind==='new');
    const existing=slot.candidates.filter(candidate=>candidate.kind!=='new').sort((a,b)=>(b.facts?.last_active_at??0)-(a.facts?.last_active_at??0));
    const shown=existing.slice(0,fresh?SHOWN:SHOWN+1);
    const options=[...shown,...(fresh?[fresh]:[])].map(candidate=>({...candidateOption(slot,candidate,now),key:candidate.key}));
    if(options.length<2)options.push({...SKIP_OPTION});

    const labels=new Map();
    for(const option of options){const count=(labels.get(option.label)??0)+1;labels.set(option.label,count);if(count>1)option.label+=` #${count}`;}

    const nth=(perHost.get(slot.host)??0)+1;perHost.set(slot.host,nth);
    const question=`这个房间里的${nth>1?`第 ${nth} 个`:''} ${host} 用哪个？`+(existing.length>shown.length?`共有 ${existing.length} 个可选，下面列出最近活动的 ${shown.length} 个；要用别的，直接输入它的名字。`:'');
    return{slot_id:slot.slot_id,header:host.slice(0,12),question,options,existing};
  });
}

export function resolveAnswer(question,answer){
  if(typeof answer!=='string'||!answer.trim())return{missing:true};
  const option=question.options.find(item=>item.label===answer)??question.options.find(item=>item.label===answer.trim());
  if(option)return option.cancel?{cancel:true}:{key:option.key};
  const name=answer.trim().replace(/^「(.*)」$/,'$1').trim(),hits=question.existing.filter(candidate=>candidate.facts?.name===name);
  return hits.length===1?{key:hits[0].key}:{unmatched:name};
}

export function blockedSlots(plan){
  return plan.slots.filter(slot=>slot.mode==='unavailable'||slot.mode==='choose'&&!slot.candidates.length||!['self','choose','auto_create','unavailable'].includes(slot.mode))
    .map(slot=>({slot_id:slot.slot_id,host:slot.host,reason_code:slot.reason_code??(slot.mode==='choose'?'no_candidates':slot.mode)}));
}
const nativeQuestion=({header,question,options})=>({header,question,options:options.map(({label,description})=>({label,description})),multiSelect:false});



async function askSlots($,questions,expiresAt,prefix){
  const selections={};
  let pending=questions,misses={};
  for(let round=0;round<2;round++){

    const timeoutMs=Number.isFinite(expiresAt)?Math.max(1000,expiresAt-Date.now()-3000):undefined;
    const shown=pending.map(question=>misses[question.slot_id]?{...question,question:`没找到「${misses[question.slot_id]}」。`+question.question}:question);
    if(prefix)shown[0]={...shown[0],question:prefix+shown[0].question};
    let answers;
    try{answers=(await nativeForm($,shown.map(nativeQuestion),{timeoutMs}))?.result?.answers;}
    catch{return{release:'unanswered'};}
    const retry=[];misses={};
    for(const [index,question] of shown.entries()){
      const answer=resolveAnswer(question,answers?.[question.question]);
      if(answer.key!==undefined)selections[question.slot_id]=answer.key;
      else if(answer.unmatched!==undefined&&round===0){misses[question.slot_id]=answer.unmatched;retry.push(pending[index]);}
      else return{cancel:answer.cancel?'skipped':answer.unmatched!==undefined?'unmatched':'dismissed'};
    }
    if(!retry.length)return{selections};
    pending=retry;
  }
}
async function quietly(run){try{return await run();}catch{return undefined;}}

function settledFormation(value){
  const receipt=value?.receipt??value;
  if(value?.status==='committed'&&typeof receipt?.room_id==='string'&&Array.isArray(receipt.members))return{status:'committed',receipt};
  if(value?.status==='cancelled')return{status:'cancelled'};
  if(value?.status==='queued'||value?.status==='blocked')return{status:value.status,plan:value};
}


export async function formRoom($,plan,{interactive=false,inTurn=false,agentId,prefix,manage=false,invocation}={}){
  if(agentId)return{status:'subagent'};
  const context=await captureContext($),fields={context,invocation,...formationClientOptions()},refresh=id=>call($,FORMATION.ops.get,{plan_id:id,...fields});
  const recover=(error,id,version)=>isCode(error,'expired')?refresh(id):call($,FORMATION.ops.refresh,{plan_id:id,version,...fields});

  let current=plan,retried=false,waiting=false,lease,notReady;

  const settle=async op=>{const held=lease;lease=undefined;if(held)return quietly(()=>call($,op,held));};
  const settleKnown=async op=>settledFormation(await settle(op));
  try{
    for(;;){
      if(current?.disabled===true)return{status:'off'};

      if(current?.status==='formation_current')return{status:'current',room_id:current.room_id,members:Array.isArray(current.members)?current.members:[]};
      const settled=settledFormation(current);if(settled&&['committed','cancelled'].includes(settled.status))return settled;
      if(!current||!Array.isArray(current.slots))return{status:'failed',error:{message:'后台没有给出组房间计划',model_message:'room plan missing from backend'},uncertain:false};
      if(current.status==='committed'&&current.receipt)return{status:'committed',receipt:current.receipt};
      if(current.status==='queued'||current.status==='blocked'){
        if(!manage||!interactive)return{status:current.status,plan:current};
        manage=false;
        let form;
        try{form=await call($,FORMATION.ops.form,{plan_id:current.plan_id,version:current.version,...fields});}
        catch(error){if(!isCode(error,'reshow'))throw error;current=await refresh(current.plan_id);continue;}
        lease={plan_id:form.plan_id,lease_id:form.lease_id,...fields};
        if(inTurn&&!waiting){waiting=true;await call($,'state',{state:'needsHuman',context});}
        const header='组队计划',question=formationPlanText(form.plan),keep='保留计划',cancel='取消计划',repick='重新核对成员';
        const options=[{label:keep,description:'保留当前选择'},{label:cancel,description:'结束这次组队计划'},
          {label:repick,description:'重新查看可用成员'}];
        const result=await quietly(()=>nativeForm($,[{header,question,multiSelect:false,options}],
          {timeoutMs:Math.max(1000,form.expires_at-Date.now()-3000)}));
        const answer=result?.result?.answers?.[question];
        if(answer!==cancel&&answer!==repick){
          current=await settle(FORMATION.ops.release)??await refresh(current.plan_id);
          if(current.status==='pending')return{status:'changed'};
          continue;
        }
        try{current=await call($,FORMATION.ops.cancel,{...lease,...(answer===repick?{reopen:true}:{})});lease=undefined;}
        catch(error){
          const latest=await quietly(()=>refresh(form.plan_id));
          if(latest?.status!=='committed'&&latest?.status!=='cancelled')throw error;
          current=latest;lease=undefined;
        }
        if(current.status==='cancelled')return{status:'cancelled'};
        if(answer===repick&&current.status==='pending')current=await recover(undefined,current.plan_id,current.version);
        continue;
      }
      if(current.status!=='pending')return{status:'closed',plan_status:current.status};

      const stopped=stopOf(current);
      if(stopped)return stopped;
      if(formationQuestions(current).length&&!interactive)return{status:'no_user'};
      let form;
      try{form=await call($,FORMATION.ops.form,{plan_id:current.plan_id,version:current.version,...fields});}
      catch(error){
        if(isCode(error,'unsupported'))return{status:'unsupported'};
        if(isCode(error,'held'))return{status:'held'};
        if(isCode(error,'noChoice')){const latest=await quietly(()=>refresh(current.plan_id));return latest?.status==='committed'&&latest.receipt?{status:'committed',receipt:latest.receipt}:{status:'changed'};}
        if(isCode(error,'reshow')&&!retried){retried=true;current=await recover(error,current.plan_id,current.version);continue;}
        if(isCode(error,'reshow'))return{status:'changed'};
        throw error;
      }
      if(form?.disabled===true)return{status:'off'};

      lease={plan_id:form.plan_id,lease_id:form.lease_id,...fields};
      const fresh=form.plan;
      if(fresh.status==='committed'&&fresh.receipt){lease=undefined;return{status:'committed',receipt:fresh.receipt};}
      const freshStop=stopOf(fresh);
      if(freshStop)return await settleKnown(FORMATION.ops.release)??freshStop;
      const questions=formationQuestions(fresh);
      let answered={selections:{}};
      if(questions.length){
        if(inTurn&&!waiting){waiting=true;await call($,'state',{state:'needsHuman',context});}
        answered=await askSlots($,questions,form.expires_at??fresh.expires_at,(notReady?`刚才选的${notReady}，这次组不成房间，请换一个。`:'')+(prefix??''));

        const latest=await quietly(()=>refresh(form.plan_id));
        if(latest?.status==='committed'&&latest.receipt){lease=undefined;return{status:'committed',receipt:latest.receipt};}
        if(latest?.status==='queued'||latest?.status==='blocked'){lease=undefined;return{status:latest.status,plan:latest};}
        if(latest?.status&&latest.status!=='pending'){lease=undefined;return{status:'closed',plan_status:latest.status};}
      }
      if(answered.cancel){
        const settled=await settleKnown(FORMATION.ops.cancel);
        return settled?{...settled,...(settled.status==='cancelled'?{reason:answered.cancel}:{})}:{status:'failed',error:invocation?.error??Object.assign(Error('Room form settlement was not confirmed'),{uncertain:true}),uncertain:true};
      }
      if(answered.release)return await settleKnown(FORMATION.ops.release)??{status:'released'};
      try{const result=await call($,FORMATION.ops.commit,{plan_id:form.plan_id,version:form.version,lease_id:form.lease_id,selections:answered.selections,...fields});
        lease=undefined;
        if(result?.disabled===true)return{status:'off'};
        if(result?.status==='queued'||result?.status==='blocked')return{status:result.status,plan:result};
        if(result?.status==='cancelled')return{status:'cancelled'};
        const settled=settledFormation(result);if(settled)return settled;
        throw helperOutcomeError(Error('room formation helper returned no recognized receipt'));}
      catch(error){
        if(isCode(error,'reshow')&&!retried){retried=true;const settled=await settleKnown(FORMATION.ops.release);if(settled)return settled;current=await recover(error,form.plan_id,form.version);continue;}
        if(isCode(error,'reshow'))return await settleKnown(FORMATION.ops.release)??{status:'changed'};

        if(isCode(error,'replaced')){lease=undefined;return{status:'replaced'};}

        if(isCode(error,'notReady')){
          const text=(typeof error.user_text==='string'&&error.user_text.trim()?error.user_text.trim():'选中的会话还没换上新规则').replace(/[。.]+$/,'');
          const settled=await settleKnown(FORMATION.ops.release);if(settled)return settled;
          const refreshed=retried?undefined:await quietly(()=>call($,FORMATION.ops.refresh,{plan_id:form.plan_id,version:form.version,...fields}));
          if(!refreshed)return{status:'not_ready',user_text:text};
          retried=true;notReady=text;current=refreshed;continue;
        }

        const latest=await quietly(()=>refresh(form.plan_id));
        if(latest?.status==='committed'&&latest.receipt){lease=undefined;return{status:'committed',receipt:latest.receipt};}
        if(latest?.status==='queued'||latest?.status==='blocked'){lease=undefined;return{status:latest.status,plan:latest};}
        if(latest?.status==='cancelled'){lease=undefined;return{status:'cancelled'};}

        const uncertain=error?.uncertain!==false;
        if(uncertain)lease=undefined;
        const settled=await settleKnown(FORMATION.ops.release);if(settled)return settled;
        return{status:'failed',error,uncertain};
      }
    }
  }catch(error){

    const settled=await settleKnown(FORMATION.ops.release);if(settled)return settled;
    if(isCode(error,'unsupported'))return{status:'unsupported'};
    return{status:'failed',error,uncertain:error?.uncertain!==false};
  }finally{if(waiting)try{await call($,'state',{state:'busy',context});}catch{}}
}
const MEMBER_KIND={self:'本窗口',retained:'已在房间里',attach:'已打开的窗口',restore:'接回之前的会话',new:'新建'};

const named=(member,host)=>member.kind==='attach'||member.kind==='retained'&&!!member.name&&member.name.toLowerCase()!==host.toLowerCase();
const ACTIVATION_TEXT={starting:'启动中',queued:'暂时离线，消息先排队'};

const activationText=member=>member.kind==='retained'&&member.activation==='queued'?'消息先排队':ACTIVATION_TEXT[member.activation];
function memberText(member,{activation=true}={}){
  const host=hostLabel(member.host);
  if(!activation){const note=MEMBER_KIND[member.kind];return member.kind==='attach'||!note?`${host}${member.name?`「${member.name}」`:''}${note?`（${note}）`:''}`:`${host}（${note}）`;}
  if(member.activation==='unavailable')return`${host}（暂时加不进来：${member.reason??'原因未知'}）`;
  const note=[MEMBER_KIND[member.kind]??member.kind,activationText(member)].filter(Boolean).join('，');
  return named(member,host)?`${host}「${member.name}」（${note}）`:`${host}（${note}）`;
}


const PENDING_SEND_PREFIX='你之前有一条消息还在等组房间，这条新消息没有发出，也没有排队。选好后发出的是之前那条。';
const PENDING_OPEN_PREFIX='之前有一条消息还在等组房间，选好后会发出它。';
const PENDING_UNSENT='，之前那条消息仍在等组房间，这次的新消息没有发出';

const PLAN_SEND_PREFIX='之前已经有一次组房间在等你选，这条新消息没有发出，也没有排队。选好后会组成房间，但不会发出任何消息。';

const PLAN_MODEL='; an earlier room plan is pending; this message was not sent or queued';

const PENDING_MODEL='; an earlier message still awaits room formation; this message was not sent or queued';


export function receiptText(receipt,{draft=false,pending=false}={}){
  const tail=pending==='plan'?'这次的新消息没有发出，需要的话请再发一次':pending?(receipt.draft_sent?'你之前那条消息已保存，等待成员接收；这次的新消息没有发出，需要的话请再发一次':receipt.draft_message_id?'你之前那条消息已保存，还没有发出；这次的新消息没有发出':'这次的新消息没有发出，需要的话请再发一次')
    :receipt.draft_sent?'你的消息已保存，等待成员接收':receipt.draft_message_id?'你的消息已保存，还没有发出':draft?'你的消息没有发出':'';
  return'已组成房间：'+receipt.members.map(memberText).join('、')+'。'+(tail?tail+'。':'');
}
const KIND_MODEL={retained:'retained',attach:'attached',restore:'restored',new:'new'};
const hostModel=host=>hostLabel(host).toLowerCase();
function memberModel(member){
  if(member.kind==='self')return`${member.name} (${hostModel(member.host)}, you)`;
  return`${member.name} (${hostModel(member.host)}, ${KIND_MODEL[member.kind]??member.kind}; ${member.activation==='unavailable'?'unavailable'+(member.reason?': '+member.reason:''):member.activation})`;
}




export function receiptModel(receipt,{draft=false,pending=false}={}){
  const earlier=pending==='plan'?'':receipt.draft_sent?`your EARLIER pending message${receipt.draft_message_id?' '+receipt.draft_message_id:''} was saved for delivery; `:receipt.draft_message_id?`your EARLIER pending message ${receipt.draft_message_id} saved, not sent yet; `:'';
  const tail=pending?earlier+'THIS message was not sent or queued: resend it if still needed':receipt.draft_sent?`your message${receipt.draft_message_id?' '+receipt.draft_message_id:''} saved for delivery`:receipt.draft_message_id?`your message ${receipt.draft_message_id} saved, not sent yet; do not resend`:draft?'your message not sent; resend if still needed':'';
  return'room formed: '+receipt.members.map(memberModel).join(', ')+(tail?'; '+tail:'');
}

export const currentText=outcome=>'已在房间里：'+outcome.members.map(member=>memberText(member,{activation:false})).join('、')+'。';

export const currentModel=outcome=>`already in room ${outcome.room_id}: `+outcome.members.map(member=>`${member.name} (${hostModel(member.host)})`).join(', ');
const blockedText=slots=>slots.map(slot=>`${hostLabel(slot.host)} 暂时加不进来（${slotReason(slot.reason_code,slot.host)}）`).join('；');

export function formationText(outcome,{draft=false,pending=false}={}){
  if(outcome.plan)return formationPlanText(outcome.plan)+(pending?'这次的新消息没有发出或排队。':'');
  const clause=pending==='plan'?'，这次的新消息没有发出':PENDING_UNSENT,unsent=pending?clause:draft?'，消息没有发出':'';
  switch(outcome.status){
    case'committed':return receiptText(outcome.receipt,{draft,pending});
    case'cancelled':return pending==='plan'?'没有组房间，这次的新消息没有发出；下次发信时会再问你。':pending?'没有组房间，之前那条消息和这次的新消息都没有发出；下次发信时会再问你。':draft?'没有组房间，消息没有发出；下次发信时会再问你。':'没有组房间，什么都没有改；之后发信时会再问你。';
    case'released':return`这次没选成（选择框超时或打不开）${draft&&pending!=='plan'?'，原来那条消息还保留着':''}。要接着组队，在输入框输入 /nxbridge pair。`;
    case'current':return currentText(outcome);
    case'blocked':return outcome.plan_reason?.startsWith('rules_')?blockedPlanText({reason_code:outcome.plan_reason,reason_member:outcome.reason_member})+(draft?'消息没有发出。':''):
      `组队暂缓。${outcome.plan_reason?planReason(outcome.plan_reason):blockedText(outcome.slots)}${unsent}。`;
    case'changed':return`你选择的时候可选的成员有了变化，这次没有组成房间${draft&&pending!=='plan'?'，原来那条消息还保留着':''}。要接着组队，在输入框输入 /nxbridge pair。`;
    case'not_ready':return`组队暂缓。${outcome.user_text}${unsent}。`;
    case'replaced':return`这个组房间的选择框已经在别处重新打开，这里的选择没有生效${unsent}；请在最新打开的那个选择框里选。`;
    case'held':return`另一个窗口正开着这次组房间的选择框，请到那边选${pending?'；'+clause.slice(1):draft?'；消息先不发出':''}。`;
    case'closed':return`这次组房间已经结束（${outcome.plan_status==='expired'?'已过期':'已取消'}）${unsent}；再发一次会重新问你。`;
    case'no_user':return'组房间需要你在选择框里选，但这里没有可交互的界面；请在 Claude 输入框里输入 /nxbridge pair。'+(pending?clause.slice(1)+'。':'');
    case'subagent':return'只有主会话能打开组房间的选择框。'+(pending?clause.slice(1)+'。':'');
    case'off':return OFF_TEXT;
    case'unsupported':return`后台不支持组房间${unsent}。`;
    default:return'没能完成组房间：'+(outcome.error?.user_text??outcome.error?.message??'原因未知')+(outcome.uncertain?'。结果不确定，可以用 /nxbridge 查看状态'+(pending?'；这次的新消息没有发出':'')+'。':pending?'。'+clause.slice(1)+'。':draft?'。消息没有发出。':'。');
  }
}

export function formationModel(outcome,{draft=false,pending=false}={}){
  if(outcome.plan)return(outcome.status==='queued'?`room plan saved (${outcome.plan.reason_code}); formation continues automatically when ready; no user action needed${outcome.plan.draft_pending?'; original draft will be submitted after formation':''}`:
    `room plan blocked (${outcome.plan.reason_code})`)+(pending?'; this latest message was not sent or queued':'');
  if(pending&&outcome.status!=='committed'){


    if(outcome.status==='cancelled')return pending==='plan'?'room not formed (user cancelled); this message was not sent or queued':'room not formed (user cancelled); the earlier pending message and this message were both not sent; next send asks again';
    return formationModel(outcome)+(pending==='plan'?PLAN_MODEL:PENDING_MODEL);
  }
  const unsent=draft?'; message not sent':'';
  switch(outcome.status){
    case'committed':return receiptModel(outcome.receipt,{draft,pending});

    case'cancelled':return draft?'room not formed (user cancelled); message not sent; next send asks again':'room not formed (user cancelled); nothing changed';

    case'released':return'room not formed (form timed out or unavailable, not a user decline); user continues the original room plan via /nxbridge pair; do not resend';
    case'current':return currentModel(outcome);

    case'blocked':return`room formation pending: ${outcome.plan_reason?outcome.plan_reason:outcome.slots.map(slot=>`${hostModel(slot.host)} unavailable (${slot.reason_code})`).join(', ')}${unsent}`+
      (transient(outcome.plan_reason)||outcome.slots.some(slot=>transient(slot.reason_code))?'; report the pending condition if relevant':'');

    case'changed':return'room not formed: members changed while the form was open; user continues the original room plan via /nxbridge pair; do not resend';



    case'not_ready':return`room not formed: a chosen session lacks current rules${unsent}; plan kept; user may pick another option`;
    case'replaced':return`room form replaced by a newer one (another window or a reopen); this choice was not applied${unsent}; user picks in the newest form`;
    case'held':return`room not formed: another window has this room form open; user picks there${draft?'; message not sent yet':''}`;

    case'closed':return`room not formed: plan ${outcome.plan_status}${unsent}; resend to be asked again`;

    case'no_user':return`room not formed: needs user's pick in a native form, no interactive user here${unsent}; tell user to type /nxbridge pair`;

    case'subagent':return`room form: root session only${unsent}; ask main session to send`;

    case'off':return'nxbridge off in this window (user); if needed ask user to type /nxbridge on';

    case'unsupported':return`room forming unsupported by backend${unsent}`;

    default:return'room form failed: '+modelMessage(outcome.error)+(outcome.uncertain?'; outcome uncertain; check status and do not resend while the original may still commit':unsent+'; tell user');
  }
}


export async function formationSend($,response,{interactive=false,agentId,requestId,invocation}={}){
  invocation??=newInvocation('send',requestId);observeInvocation(invocation,'send',response);
  const pending=response.pending_draft===true?'draft':response.pending_plan===true?'plan':false;
  const suffix=requestId?'; request_id='+requestId:'';
  if(typeof response.plan?.plan_id!=='string'||!response.plan.plan_id.trim())
    return{success:false,message:'Send outcome unknown. No formation plan or committed message receipt was returned.'+suffix,display:'发送结果未确认'};
  const outcome=await formRoom($,response.plan,{interactive,inTurn:true,agentId,invocation,...(pending?{prefix:pending==='plan'?PLAN_SEND_PREFIX:PENDING_SEND_PREFIX}:{})});
  const receipt=outcome.status==='committed'?outcome.receipt:undefined;
  const id=typeof receipt?.draft_message_id==='string'&&receipt.draft_message_id.trim()?receipt.draft_message_id:undefined;

  const deferredPlan=(outcome.status==='queued'||outcome.status==='blocked')&&outcome.plan;
  if(id||deferredPlan)return{success:!pending&&!!id,message:formationModel(outcome,{draft:true,pending})+(deferredPlan?'; plan_id='+invocation.planId+'; do not resend':'')+(outcome.uncertain?suffix:''),display:formationText(outcome,{draft:true,pending})};
  const retained=sendFailure(invocation,outcome.error??invocation.error);
  const detailed=['blocked','not_ready','replaced','held','no_user','off','unsupported'].includes(outcome.status);
  return{...retained,message:retained.message+(detailed?'; '+formationModel(outcome):outcome.status==='subagent'?'; room form: root session only':''),
    display:retained.display+(detailed?' '+formationText(outcome):'')};
}
const openPrefix=plan=>plan?.pending_draft===true?{prefix:PENDING_OPEN_PREFIX}:{};

export async function formationCommand($,e){
  if(!/^pair\s*$/.test(e.args?.trim()??''))return pairingCommand($,e);
  if(!attestedHuman(e,await inputSource($,e))||formationCap===false)return pairingCommand($,e);
  let plan;
  try{plan=await call($,FORMATION.ops.prepare,{context:await captureContext($),...formationClientOptions()});}
  catch(error){if(isCode(error,'unsupported'))return pairingCommand($,e);return{text:error?.user_text??'没能打开组房间的选择框：'+userMessage(error)+'。'};}
  const outcome=await formRoom($,plan,{interactive:true,manage:plan.pending_plan===true,...openPrefix(plan)});
  return outcome.status==='unsupported'?pairingCommand($,e):{text:formationText(outcome,{draft:plan.pending_draft===true||plan.draft_pending===true})};
}

const PROFILE_HOSTS=['claude','codex','agy'];
export function requestedProfiles(profiles){
  if(!profiles||typeof profiles!=='object')return;
  const result={};
  for(const host of PROFILE_HOSTS){
    const value=profiles[host];if(!value||typeof value!=='object')continue;
    const profile={...(value.model!==undefined?{model:value.model}:{}),...(value.effort!==undefined?{effort:value.effort}:{}),...(value.service_tier!==undefined?{serviceTier:value.service_tier}:{})};
    if(Object.keys(profile).length)result[host]=profile;
  }
  return Object.keys(result).length?result:undefined;
}

export async function formationOpenCall($,e,next,interactive){
  if(e.agentId)return{deny:'choose_partner: root session only'};
  if(!interactive||formationCap===false)return openPartnerCall($,e,next);
  let plan;
  const profiles=requestedProfiles(e.profiles);
  try{
    const fields={context:await captureContext($),...formationClientOptions()};
    if(e.plan_id){
      plan=await call($,FORMATION.ops.get,{plan_id:e.plan_id,...fields});
      if(plan.status==='pending'&&(profiles||stopOf(plan)))plan=await call($,FORMATION.ops.refresh,{plan_id:e.plan_id,version:plan.version,...fields,...(profiles?{requested_profiles:profiles}:{})});
    }else plan=await call($,FORMATION.ops.prepare,{...fields,...(e.mode?{mode:e.mode}:{}),...(profiles?{requested_profiles:profiles}:{})});
  }

  catch(error){if(isCode(error,'unsupported'))return openPartnerCall($,e,next);return{result:error?.code==='stale_context'?modelMessage(error):'room form failed: '+modelMessage(error)+'; tell user to type /nxbridge pair'};}
  const outcome=await formRoom($,plan,{interactive:true,inTurn:true,manage:!!e.plan_id||plan.pending_plan===true,...openPrefix(plan)});
  return outcome.status==='unsupported'?openPartnerCall($,e,next):{result:formationModel(outcome)+(['released','changed'].includes(outcome.status)?'; plan_id='+plan.plan_id:'')};
}
