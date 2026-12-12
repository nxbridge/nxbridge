import type {Server} from '@modelcontextprotocol/sdk/server/index.js';
import type {RequestOptions} from '@modelcontextprotocol/sdk/shared/protocol.js';
import {ElicitRequestFormParamsSchema} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import type {RoomFormationPlan} from '../../shared/room-formation.js';
import {modelProfileEffortJson,modelProfileSchema} from '../../broker/profiles/partner-profile.js';
import {blockedFormation,formationHoldText,formationQuestions,formationReceiptModel,formationStateText,priorFormationPrompt} from '../room-formation-view.js';
import {confirmFormation,formationCode,type FormationDisplay,type FormationOutcome,type FormationRequired,type FormationRpc} from '../room-formation-confirm.js';
import {errors} from './model-error.js';

const profiles=z.object({claude:modelProfileSchema.strict().optional(),
  codex:modelProfileSchema.extend({service_tier:z.string().min(1).optional()}).strict().optional(),
  agy:modelProfileSchema.strict().optional()}).strict();
export const formationChooseInput=z.object({mode:z.enum(['form','grow']).optional(),plan_id:z.string().min(1).optional(),
  profiles:profiles.optional()}).strict();
const profileFields={type:'object',properties:{model:{type:'string'},effort:modelProfileEffortJson},
  additionalProperties:false};
export const formationChooseProperties={
  mode:{type:'string',enum:['form','grow'],description:'form a room or explicitly add currently eligible hosts to the existing room'},
  plan_id:{type:'string',description:'continue this pending room plan and keep its existing draft'},
  profiles:{type:'object',properties:{claude:profileFields,codex:{...profileFields,
    properties:{...profileFields.properties,service_tier:{type:'string'}}},agy:profileFields},additionalProperties:false},
};

export function formationNeeded(value:unknown):value is FormationRequired{
  return !!value&&typeof value==='object'&&'status' in value&&value.status==='formation_required';
}

export async function prepareMcpFormation(input:z.infer<typeof formationChooseInput>,rpc:FormationRpc):Promise<FormationOutcome|undefined>{
  try{
    const {plan_id,mode,profiles}=input;
    const {service_tier,...codex}=profiles?.codex??{};
    const requested_profiles=profiles?{...profiles,...(profiles.codex?{codex:{...codex,...(service_tier!==undefined?{serviceTier:service_tier}:{})}}:{})}:undefined;
    if(!plan_id)return await rpc<FormationOutcome>('room.formation.prepare',{...(mode?{mode}:{}),...(requested_profiles?{requested_profiles}:{})});
    const plan=await rpc<RoomFormationPlan>('room.formation.get',{plan_id});
    if(plan.status==='queued'||plan.status==='blocked')return {...plan,pending_plan:true};
    if(plan.status!=='pending'||!requested_profiles&&!blockedFormation(plan))return plan;
    return await rpc<RoomFormationPlan>('room.formation.refresh',{plan_id,version:plan.version,
      ...(requested_profiles?{requested_profiles}:{})});
  }catch(error){
    if(formationCode(error)!=='unknown_method'||Object.keys(input).length)throw error;
    return undefined;
  }
}

export async function elicitRoomFormation(server:Pick<Server,'getClientCapabilities'|'elicitInput'>,initial:FormationOutcome,
  rpc:FormationRpc,options:Pick<RequestOptions,'signal'|'relatedRequestId'>,memberId:string|undefined,fromSend=false){
  if(initial.status==='formation_current')return initial;
  const pendingDraft=initial.pending_draft===true;
  const pendingPlan=initial.pending_plan===true||pendingDraft||
    formationNeeded(initial)&&initial.reason_code==='formation_pending';
  const earlier=fromSend&&pendingPlan;
  const draftPrompt=pendingPlan?priorFormationPrompt(pendingDraft,fromSend):'';
  const formCapability=server.getClientCapabilities()?.elicitation;
  const display:FormationDisplay|undefined=formCapability&&(formCapability.form||!Object.keys(formCapability).length)?async(plan,expiresAt,retryNotice)=>{
    const timeout=expiresAt-Date.now();
    if(timeout<=0||options.signal?.aborted)return{action:'dismiss'};
    const questions=formationQuestions(plan);
    const management=plan.status==='queued'||plan.status==='blocked';
    const form=ElicitRequestFormParamsSchema.parse({mode:'form',message:management?formationStateText(plan,'zh'):
      [draftPrompt,retryNotice,'请选择这个房间要使用的会话。'].filter(Boolean).join('\n'),requestedSchema:management?{
      type:'object',required:['action'],properties:{action:{type:'string',title:'组队计划',oneOf:[
        {const:'keep',title:'保留计划'},{const:'cancel',title:'取消计划'},{const:'repick',title:'重新核对成员'},
      ]}},
    }:{
      type:'object',required:questions.map(({slot})=>slot.slot_id),
      properties:Object.fromEntries(questions.map(({slot,title,options})=>[slot.slot_id,{type:'string',title,
        oneOf:options.map(option=>({const:option.key,title:option.label+(option.description?' · '+option.description:'')}))}])),
    }});
    try{
      const result=await server.elicitInput(form,{...options,timeout,maxTotalTimeout:timeout});
      if(options.signal?.aborted||Date.now()>=expiresAt)return{action:'dismiss'};
      if(management){
        return result.action==='accept'&&result.content?.action==='cancel'?{action:'decline'}:
          result.action==='accept'&&result.content?.action==='repick'?{action:'repick'}:{action:'dismiss'};
      }
      if(result.action==='decline')return{action:'decline'};
      return result.action==='accept'&&result.content?{action:'accept',content:result.content}:{action:'dismiss'};
    }catch{return{action:'dismiss'};}
  }:undefined;
  const {plan,receipt,reason}=await confirmFormation(formationNeeded(initial)?initial.plan:initial,rpc,'mcp',
    options.signal?.aborted?undefined:display,!fromSend&&pendingPlan);
  if(receipt)return earlier?{status:pendingDraft?'formation_previous_draft':'formation_previous_plan',receipt,
    new_message_sent:false,new_message_queued:false,
    message:formationReceiptModel(receipt,pendingDraft)+' Your latest message was neither sent nor queued. Send it again if still needed.'}:
    {...receipt,message:formationReceiptModel(receipt,pendingDraft)};
  const skipped=earlier?' Your latest message was neither sent nor queued.':'';
  const state=formationStateText(plan,'en');
  if(state&&plan.status!=='pending')return{status:plan.status,plan,message:state+skipped,...(earlier?{new_message_sent:false,new_message_queued:false}:{})};
  if(plan.status==='cancelled')return{status:'formation_cancelled',plan,message:'The user declined room formation.'+
    (earlier&&pendingDraft?' The earlier draft was cancelled.':fromSend&&!earlier?' The draft was not sent.':'')+skipped};
  if(plan.status==='expired')return{status:'formation_expired',plan,message:'The room plan expired. A fresh send creates a new plan.'+skipped};
  const terminal=memberId?`nxbridge room form --member ${memberId} --plan ${plan.plan_id}`:'nxbridge room form --member <member_id>';
  const message=reason==='unavailable'?`This window cannot show the native form. The user can confirm the same plan in an independent terminal with \`${terminal}\`.`:
    reason==='blocked'?state??`Room formation is pending. ${formationHoldText(plan.reason_code??plan.slots.find(slot=>slot.reason_code)?.reason_code,'en')}.`:
    reason==='candidate_not_ready'?errors.formation_candidate_not_ready:
    reason==='held'?'A native form is already open for this plan.':
    reason==='changed'?'The plan changed while the form was open. Use choose_partner with this plan ID to review the current choices.':
    reason==='dismissed'?'The form closed without a decision. Use choose_partner with this plan ID to reopen it.':
    'Room formation is pending.';
  return{status:'formation_required',plan,...(reason?{reason}:{}),...(pendingPlan?{pending_plan:true}:{}),...(pendingDraft?{pending_draft:true}:{}),
    message:message+(pendingDraft?' The earlier draft stays pending.':'')+
      (earlier?skipped:fromSend?' The draft has not been sent.':'')};
}
