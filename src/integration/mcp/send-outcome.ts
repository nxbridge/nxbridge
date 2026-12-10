const selectionPending=new Set(['selection_required','pick_in_chat','launch_precondition','bootstrap_required','lineage_held']);
const formationPending=new Set(['formation_required','queued','blocked']);
const rejected=new Set(['selection_declined','formation_cancelled','formation_expired','formation_previous_draft','formation_previous_plan','unpaired']);

const fields=(value:unknown):Record<string,unknown>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
const identifier=(value:unknown):value is string=>typeof value==='string'&&value.trim().length>0;


export function committedSendId(value:unknown):string|undefined{
  const reply=fields(value),status=typeof reply.status==='string'?reply.status:'';
  if(reply.persisted===false||reply.disabled===true||rejected.has(status)||
      reply.new_message_sent===false&&reply.new_message_queued===false)return;
  if(status==='committed'&&identifier(reply.plan_id)&&Array.isArray(reply.members)&&identifier(reply.draft_message_id))return reply.draft_message_id;
  if(!identifier(reply.message_id))return;
  if(status==='selection_required'&&reply.reason==='hosting'||status==='paired')return reply.message_id;
  if(reply.persisted===true&&!selectionPending.has(status)&&!(formationPending.has(status)&&reply.plan))return reply.message_id;
}

export function sendOutcome(value:unknown,requestId?:string,resolutionOnly=false){
  const reply=fields(value),status=typeof reply.status==='string'?reply.status:'';
  const request=requestId===undefined?{}:{request_id:requestId};
  const messageId=committedSendId(reply);
  if(messageId)return{...reply,...request,send_outcome:'accepted' as const,persisted:true,message_id:messageId};
  const {message_id:_messageId,persisted:_persisted,...detail}=reply;
  if(resolutionOnly&&status==='resolved'&&Array.isArray(reply.resolved_request_ids)&&reply.resolved_request_ids.length&&
      reply.resolved_request_ids.every(identifier)){
    const {user_text:_userText,...resolution}=detail;
    return{...resolution,...request,send_outcome:'resolved' as const};
  }
  if(reply.disabled===true||rejected.has(status)||reply.new_message_sent===false&&reply.new_message_queued===false||
      status==='no_pair_options'&&!identifier(reply.pairing_code)){
    return{...detail,...request,send_outcome:'rejected' as const,persisted:false};
  }
  if(selectionPending.has(status)&&identifier(reply.selection_id)||formationPending.has(status)&&identifier(fields(reply.plan).plan_id)||
      status==='no_pair_options'&&identifier(reply.pairing_code)){
    return{...detail,...request,send_outcome:'held' as const,persisted:false,
      message:[detail.message,'The original is pending. Wait for an acceptance receipt before deciding whether to resend.']
        .filter(part=>typeof part==='string'&&part).join(' ')};
  }
  return{...request,send_outcome:'unknown' as const,uncertain:true,code:'send_result_unconfirmed',
    message:'Send outcome unknown. No committed message receipt was returned. Check status and do not resend while the original may still commit.'};
}
