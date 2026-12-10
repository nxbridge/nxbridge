import { z } from 'zod';
import {displayTimestamp} from '../../shared/time.js';
import type { Store } from '../../storage/store.js';
import { References } from './references.js';
import {resolvePairMessageId} from '../rooms/message-ids.js';
import {ambiguousMessageError} from '../../shared/message-ids.js';
import {BridgeError} from '../../shared/errors.js';
import {pairMemberIds,type Peer} from '../../types.js';
import { modelPeerName } from '../../integration/mcp/model-output.js';

export const readMessagesSchema=z.object({message_ids:z.array(z.string().min(1).max(128)).min(1).max(20)}).strict();
export const READ_MESSAGES_TOOL={name:'read_messages',description:"re-read msgs by id (read-only; your sent/received pair msgs incl archived pairs, or msgs published to your current room membership); after compact re-read task ids before asking a member to resend",inputSchema:{type:'object' as const,properties:{message_ids:{type:'array',items:{type:'string',minLength:1,maxLength:128},minItems:1,maxItems:20}},required:['message_ids'],additionalProperties:false},annotations:{readOnlyHint:true,openWorldHint:false}};


export function readMessages(store:Store,peer:Peer,input:unknown){
  const {message_ids}=readMessagesSchema.parse(input),references=new References(store),messages=[],unavailable:string[]=[];
  const pairIds=store.pairHistory(peer.id).map(pair=>pair.id);
  for(const id of message_ids){
    try{
      const resolved=resolvePairMessageId(store,pairIds,peer.id,id);
      if(resolved.status==='ambiguous')throw ambiguousMessageError('ambiguous_reply',id,resolved.candidates);
      if(resolved.status==='missing'){unavailable.push(id);continue;}
      const message=resolved.message,pair=store.pairById(message.pairId);
      if(!pair||!pairMemberIds(pair).includes(peer.id)||message.from!==peer.id&&message.to!==peer.id){unavailable.push(id);continue;}
      const reply=store.pairReplyFacts(message);
      messages.push({message_id:message.id,pair_id:pair.id,from:modelPeerName(store.peer(message.from)),to:modelPeerName(store.peer(message.to)),
        direction:message.from===peer.id?'outgoing':'incoming',message:references.message(message),state:message.state,
        created_at:displayTimestamp(message.createdAt),...(message.inReplyTo?{in_reply_to:message.inReplyTo}:{}),
        ...(reply?.resolution?{reply_resolution:reply.resolution}:{}),
        ...(reply?.replyMessageId?{reply_message_id:reply.replyMessageId,replied_at:displayTimestamp(reply.repliedAt??undefined)}:{})});
    }catch(error){
      if(!(error instanceof BridgeError)||!['message_missing','ref_missing'].includes(error.code))throw error;
      unavailable.push(id);
    }
  }
  return{messages,unavailable};
}
