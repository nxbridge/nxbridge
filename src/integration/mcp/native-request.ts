import type {Server} from '@modelcontextprotocol/sdk/server/index.js';
import type {RequestOptions} from '@modelcontextprotocol/sdk/shared/protocol.js';
import {ElicitRequestFormParamsSchema, ErrorCode, McpError} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {BridgeError} from '../../shared/errors.js';
import {NATIVE_REQUEST_EXPIRED_MESSAGE} from '../room-copy.js';

export const NATIVE_REQUEST_TOOL={
  name:'resolve_native_request',
  description:"show the user, in this window, a pending request from a background room member (permission or form). input: request_id from the nxbridge notice. you can't answer it; only the user can, in the native form. call it when about to end your turn",
  inputSchema:{type:'object' as const,properties:{request_id:{type:'string'}},required:['request_id'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
};

export const nativeRequestInput=z.object({request_id:z.string().min(1).max(256)}).strict();
type Claim={request_id:string;lease:string;expires_at:number;message:string;requested_schema:unknown};
type Lease={request_id:string;lease:string};
type NativeRequestRpc=<T>(method:string,params:Record<string,unknown>)=>Promise<T>;
type PendingReason='native_form_unavailable'|'form_dismissed'|'form_timed_out'|'form_interrupted';
const pendingMessages:Record<PendingReason,string>={
  native_form_unavailable:'This window cannot display the native form. The request is still pending.',
  form_dismissed:'The form closed without an answer. The request is still pending.',
  form_timed_out:'The form timed out. The request is still pending.',
  form_interrupted:'The form was interrupted. The request is still pending.',
};


export async function resolveNativeRequest(server:Pick<Server,'getClientCapabilities'|'elicitInput'>,request_id:string,
  rpc:NativeRequestRpc,options:Pick<RequestOptions,'signal'|'relatedRequestId'>) {
  const pending=(reason:PendingReason)=>({status:'pending',request_id,reason,message:pendingMessages[reason]});
  if(!server.getClientCapabilities()?.elicitation?.form)return pending('native_form_unavailable');
  if(options.signal?.aborted)return pending('form_interrupted');
  let claim:Claim;
  try{claim=await rpc<Claim>('native-user.claim',{request_id});}
  catch(error){
    if(error instanceof BridgeError&&error.code==='native_request_expired')return{status:'expired',request_id,message:NATIVE_REQUEST_EXPIRED_MESSAGE};
    throw error;
  }
  const lease:Lease={request_id,lease:claim.lease};
  const dismiss=async(reason:PendingReason)=>{
    try{await rpc('native-user.release',lease);}
    catch(error){
      if(error instanceof BridgeError&&error.code==='native_request_expired')return{status:'expired',request_id,message:NATIVE_REQUEST_EXPIRED_MESSAGE};
      throw error;
    }
    return pending(reason);
  };
  const deadline=Math.min(claim.expires_at,Date.now()+60000);
  const timeout=deadline-Date.now();
  if(timeout<=0)return dismiss('form_timed_out');
  let result:Awaited<ReturnType<Server['elicitInput']>>;
  try{
    const form=ElicitRequestFormParamsSchema.parse({mode:'form',message:claim.message,requestedSchema:claim.requested_schema});
    result=await server.elicitInput(form,{...options,timeout,maxTotalTimeout:timeout});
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
