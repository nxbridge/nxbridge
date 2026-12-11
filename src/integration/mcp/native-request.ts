import type {Server} from '@modelcontextprotocol/sdk/server/index.js';
import type {RequestOptions} from '@modelcontextprotocol/sdk/shared/protocol.js';
import {ElicitRequestFormParamsSchema, ErrorCode, McpError} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {BridgeError} from '../../shared/errors.js';
import {NATIVE_REQUEST_EXPIRED_MESSAGE} from '../room-copy.js';
import {userQuestionFeedback} from './question-audience.js';

export const NATIVE_REQUEST_TOOL={
  name:'resolve_native_request',
  description:"show the user, in this window, a pending request from a background room member (permission or form). input: request_id from the nxbridge notice. you can't answer it; only the user can, in the native form. call it when about to end your turn",
  inputSchema:{type:'object' as const,properties:{request_id:{type:'string'}},required:['request_id'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
};

export const nativeRequestInput=z.object({request_id:z.string().min(1).max(256)}).strict();
type Claim={request_id:string;lease:string;expires_at:number;message:string;requested_schema:unknown;question_items?:unknown};
type Lease={request_id:string;lease:string};
type NativeRequestRpc=<T>(method:string,params:Record<string,unknown>)=>Promise<T>;
type PendingReason='native_form_unavailable'|'form_shape_unsupported'|'window_form_unavailable'|'form_dismissed'|'form_timed_out'|'form_interrupted';
const pendingMessages:Record<PendingReason,string>={
  native_form_unavailable:'This window cannot display the native form. The request is still pending.',
  form_shape_unsupported:'This client cannot represent this request without changing it. The request is still pending.',
  window_form_unavailable:'This window cannot display native forms. The request is still pending; the member in the user conversation can ask in plain text.',
  form_dismissed:'The form closed without an answer. The request is still pending.',
  form_timed_out:'The form timed out. The request is still pending.',
  form_interrupted:'The form was interrupted. The request is still pending.',
};

interface InlineQuestionReceipt {
  request_id:string;
  inline_form?:Pick<Claim,'lease'|'expires_at'|'message'|'requested_schema'>&{reason_supported?:true};
}
export async function resolveInlineQuestion(server:Pick<Server,'getClientCapabilities'|'elicitInput'>,receipt:InlineQuestionReceipt,
  rpc:NativeRequestRpc,options:Pick<RequestOptions,'signal'|'relatedRequestId'>):Promise<unknown>{
  const {inline_form:claim,...pending}=receipt;
  if(!claim)return pending;
  const finish=(action:'accept'|'decline'|'cancel',content?:unknown,reason?:'form_shape_unsupported'|'window_form_unavailable')=>rpc('question.user.submit',
    {request_id:receipt.request_id,lease:claim.lease,action,...(content===undefined?{}:{content}),...(reason&&claim.reason_supported?{reason}:{})});
  const cancel=async(reason:PendingReason)=>{
    const presentationIssue=reason==='form_shape_unsupported'||reason==='window_form_unavailable'?reason:undefined;
    const closed=await finish('cancel',undefined,presentationIssue).catch(error=>{
      if(error instanceof BridgeError&&error.code==='obsolete_form')return{...pending,status:'needs_user'};
      throw error;
    });
    const feedback=userQuestionFeedback(presentationIssue??(reason==='native_form_unavailable'?'native_form_unavailable':'native_form_interrupted'),claim.expires_at,false,{surface:'mcp'});
    return{...closed as object,reason,...feedback,message:feedback.model_text};
  };
  const form=ElicitRequestFormParamsSchema.safeParse({mode:'form',message:claim.message,requestedSchema:claim.requested_schema});
  if(!form.success)return cancel('form_shape_unsupported');
  if(!server.getClientCapabilities()?.elicitation?.form)return cancel('window_form_unavailable');
  if(options.signal?.aborted)return cancel('form_interrupted');
  const timeout=claim.expires_at-Date.now();
  if(timeout<=0)return cancel('form_timed_out');
  let result:Awaited<ReturnType<Server['elicitInput']>>;
  try{result=await server.elicitInput(form.data,{...options,timeout,maxTotalTimeout:timeout});}
  catch(error){return cancel(error instanceof McpError&&error.code===ErrorCode.RequestTimeout?'form_timed_out':'form_interrupted');}
  if(options.signal?.aborted||Date.now()>=claim.expires_at)return cancel(options.signal?.aborted?'form_interrupted':'form_timed_out');
  return result.action==='accept'&&result.content?finish('accept',result.content):result.action==='decline'?finish('decline'):cancel('form_dismissed');
}


export async function resolveNativeRequest(server:Pick<Server,'getClientCapabilities'|'elicitInput'>,request_id:string,
  rpc:NativeRequestRpc,options:Pick<RequestOptions,'signal'|'relatedRequestId'>) {
  const pending=(reason:PendingReason)=>({status:'pending',request_id,reason,message:pendingMessages[reason]});
  if(!server.getClientCapabilities()?.elicitation?.form)return pending('window_form_unavailable');
  if(options.signal?.aborted)return pending('form_interrupted');
  let claim:Claim;
  try{claim=await rpc<Claim>('native-user.claim',{request_id});}
  catch(error){
    if(error instanceof BridgeError&&error.code==='native_request_expired')return{status:'expired',request_id,message:NATIVE_REQUEST_EXPIRED_MESSAGE};
    throw error;
  }
  const lease:Lease={request_id,lease:claim.lease};
  const dismiss=async(reason:PendingReason)=>{
    try{await rpc('native-user.release',{...lease,...(reason==='form_shape_unsupported'?{reason:'unrenderable'}:{})});}
    catch(error){
      if(error instanceof BridgeError&&error.code==='native_request_expired')return{status:'expired',request_id,message:NATIVE_REQUEST_EXPIRED_MESSAGE};
      throw error;
    }
    return pending(reason);
  };

  if(claim.question_items)return dismiss('form_shape_unsupported');
  const deadline=Math.min(claim.expires_at,Date.now()+60000);
  const timeout=deadline-Date.now();
  if(timeout<=0)return dismiss('form_timed_out');
  let result:Awaited<ReturnType<Server['elicitInput']>>;
  const form=ElicitRequestFormParamsSchema.safeParse({mode:'form',message:claim.message,requestedSchema:claim.requested_schema});
  if(!form.success)return dismiss('form_shape_unsupported');
  try{
    result=await server.elicitInput(form.data,{...options,timeout,maxTotalTimeout:timeout});
  }catch(error){
    return dismiss(error instanceof McpError&&error.code===ErrorCode.RequestTimeout?'form_timed_out':'form_interrupted');
  }
  if(options.signal?.aborted)return dismiss('form_interrupted');
  if(Date.now()>=deadline)return dismiss('form_timed_out');

  if(result.action!=='accept'||!result.content)return dismiss('form_dismissed');
  try{return await rpc('native-user.answer',{...lease,action:result.action,content:result.content});}
  catch(error){

    await rpc('native-user.release',lease).catch(()=>{});
    throw error;
  }
}
