import {modelMessage} from './errors.js';
import {helperSendFailure} from './mod-helper.js';


export function invocation(kind,callId){return{kind,callId,uncertain:false};}
const id=value=>typeof value==='string'&&value.trim()?value:undefined;
export function committedMessageId(value){
  if(value?.persisted===false||value?.disabled===true)return;
  if(value.status==='selection_required'&&value.reason!=='hosting'||['formation_required','lineage_held','bootstrap_required','selection_declined'].includes(value.status))return;
  if(value.status==='launch_precondition'&&value.persisted!==true)return;
  return id(value.message_id)??id(value.draft_message_id);
}
export function observeInvocation(state,operation,value){
  if(!state||!value||typeof value!=='object')return;
  state.phase=operation;

  if(value.pending_plan||value.pending_draft)state.earlierPlan=true;
  if(state.kind==='send'&&(operation==='send'||operation.startsWith('selection-')||operation.startsWith('formation-'))){
    const saved=committedMessageId(value);if(saved)state.message={id:saved,owner:state.earlierPlan?'prior':'current'};
  }
  if(state.kind==='question'&&typeof value.status==='string'&&['create','user','user_submit','get','answer','answer_user','cancel','wait'].includes(operation))state.questionReceipt=value;
  if(state.kind==='question'&&operation==='native-user-answer'&&value.applied===true)state.nativeAnswerReceipt=value;
  if(id(value.selection_id))state.selectionId=value.selection_id;
  const plan=value.plan??(id(value.plan_id)?value:undefined);
  if(id(plan?.plan_id))state.planId=plan.plan_id;
  if(state.kind==='send'&&['cancelled','expired','committed'].includes(plan?.status))state.closure=plan.status;
  if(id(value.lease_id))state.formationLease=value.lease_id;
  if(id(value.request_id)){if(operation.startsWith('native-user-'))state.nativeRequestId=value.request_id;else state.requestId=value.request_id;}
  if(id(value.native_request_id))state.nativeRequestId=value.native_request_id;
  if(id(value.form_lease))state.formLease=value.form_lease;
  if(id(value.inline_form?.lease))state.inlineLease=value.inline_form.lease;
  if(operation==='native-user-claim'&&id(value.lease))state.nativeLease=value.lease;
  if(state.kind==='send'){
    if(value.receipt)observeInvocation(state,operation,value.receipt);
    if(value.plan?.receipt)observeInvocation(state,operation,value.plan.receipt);
  }

  if(['cancelled','selection_declined','expired','committed'].includes(value.status))state.closure=value.status;
}
export function failInvocation(state,operation,error){if(state){state.phase=operation;state.error=error;if(error?.uncertain!==false)state.uncertain=true;}}
const callSuffix=state=>state?.callId?'; request_id='+state.callId:'';
export function sendFailure(state,error,outer=false){
  if(state?.message?.owner==='current')return{success:true,message:`saved; later confirmation unavailable; message_id=${state.message.id}; do not resend`,display:'消息已保存，后续状态未确认'};
  if(state?.selectionId||state?.planId){
    const identity=state.selectionId?`selection_id=${state.selectionId}`:`plan_id=${state.planId}`;
    const route=identity+(state.selectionId?'; continue the original selection via select_partner':'; user continues the original room plan via /nxbridge pair');
    const display=state.closure?(state.earlierPlan?'原来的组队流程已经结束，这条消息没有发出。':state.closure==='committed'?'发送结果未确认：消息可能已经送出，不会自动重发。':'原来的组队流程已经结束，这条消息已跟着处理，不用重发。')
      :state.uncertain||outer||error?.uncertain===true?'发送结果未确认：消息可能已经送出，不会自动重发。'
      :state.earlierPlan?'这条消息没有发出，也没有存下来：之前的组队计划还没完成。要接着组队，在输入框输入 /nxbridge pair。'
      :state.selectionId?'这条消息已经和原来的搭档选择一起保存，没有丢；完成那次选择后会接着处理。'
      :'这条消息已经随原来的组队计划保存，没有丢；要接着组队，在输入框输入 /nxbridge pair。';
    return{success:false,message:`original ${state.earlierPlan?'room plan':'message draft'} was saved; ${state.closure?'original continuation closed; '+identity+'; check its result':route}; do not resend${state.earlierPlan?'; this new message was not sent or queued':''}${state.message?.owner==='prior'?'; prior_message_id='+state.message.id:''}`+callSuffix(state)+(error?'; '+modelMessage(error):''),display};
  }
  if(outer||state?.uncertain||error?.uncertain===true)return{success:false,
    message:(outer?'outcome unknown: nxbridge send hook failed/timed out; message may still arrive; check status before any retry':error?.uncertain===true?modelMessage(error):'send outcome unknown; original operation may still commit; check status before any retry')+callSuffix(state),
    display:'发送结果未确认：消息可能已经送出，不会自动重发。'};
  return helperSendFailure(error)??{success:false,message:modelMessage(error),display:typeof error?.user_text==='string'&&error.user_text.trim()?'未发送：'+error.user_text.trim():'未发送'};
}
export function questionFailureText(state,error){
  const facts=[state?.requestId?'question_id='+state.requestId:undefined,state?.nativeRequestId?'native_request_id='+state.nativeRequestId:undefined,state?.callId?'call_id='+state.callId:undefined].filter(Boolean).join('; ');
  return 'Question operation not confirmed; check the original request before asking or answering again; do not resubmit'+(facts?'; '+facts:'')+(error?'; '+modelMessage(error):'');
}

export function settledToolIds(result){
  const content=result?.message?.content;
  return Array.isArray(content)?content.filter(block=>block?.type==='tool_result'&&id(block.tool_use_id)).map(block=>block.tool_use_id):[];
}
