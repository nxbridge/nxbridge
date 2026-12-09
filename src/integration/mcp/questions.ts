import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {QUESTION_POLL_HOLD_MS} from '../../shared/question-poll-budget.js';
import {displayTimestamp} from '../../shared/time.js';
import { Store } from '../../storage/store.js';
import { memberEnabled } from '../../broker/member-control.js';
import {BridgeError} from '../../shared/errors.js';
import {QUESTION_ROUTING_INSTRUCTIONS} from '../instructions.js';
import {partnerOf,type Actor,type BridgeConfig,type ContextRotation,type Host,type Pair,type Peer} from '../../types.js';
import type {Room} from '../../shared/room-model.js';
import type {NativeUserDecision,NativeUserInput,UserWindowOrigin} from '../../shared/native-user.js';
import {nativeQuestionAllowed} from '../../broker/rooms/native-user.js';

const text=z.string().min(1).max(262144);
const option=z.object({label:text,description:z.string(),preview:z.string().optional()}).strict();
const codexQuestion=z.object({id:text,header:text,question:text,isOther:z.boolean().default(true),options:z.array(option.omit({preview:true})).min(2).max(4).optional()}).strict();
const claudeQuestion=z.object({question:text,header:text,options:z.array(option).min(2).max(4),multiSelect:z.boolean()}).strict();
export const codexAskSchema=z.object({questions:z.array(codexQuestion).min(1).max(3)}).strict();
const claudeAskSchema=z.array(claudeQuestion).min(1).max(4);
const answerSchema=z.object({request_id:text,questions:z.array(z.unknown()).optional(),annotations:z.record(z.string(),z.unknown()).optional(),action:z.enum(['answer','needs_user','ask_user']).default('answer'),answers:z.record(z.string(),z.unknown()).optional(),rationale:z.string().optional()}).strict();


const optionJson={type:'object',properties:{label:{type:'string',description:'display text; keep recommended marker eg "(Recommended)"'},description:{type:'string',description:'effect if chosen'}},required:['label','description'],additionalProperties:false};


export const codexQuestionJson={type:'object',properties:{id:{type:'string',description:'stable id'},header:{type:'string',description:'short group label'},question:{type:'string',description:'full standalone question'},isOther:{type:'boolean',description:'allow free text, default true'},options:{type:'array',minItems:2,maxItems:4,items:optionJson,description:'give if user may decide (claude user form needs 2-4)'}},required:['id','header','question'],additionalProperties:false};

export const ASK_TOOL={name:'ask',description:'ask a member: returns pending+request_id at once (pending != answer); answer/timeout later as a member msg w/ same request_id; claude.status shows state; default timeout 10min. '+QUESTION_ROUTING_INSTRUCTIONS,inputSchema:{type:'object' as const,properties:{questions:{type:'array',minItems:1,maxItems:3,items:codexQuestionJson}},required:['questions'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}};


export const ANSWER_TOOL={name:'answer_question',description:'answer a member\'s pending q: request_id + answers for every question id + rationale. user must decide -> action=needs_user + rationale, omit answers (nxbridge takes it to the user\'s window). no counter-ask',inputSchema:{type:'object' as const,properties:{request_id:{type:'string'},action:{type:'string',enum:['answer','needs_user']},answers:{type:'object',additionalProperties:{type:'object',properties:{answers:{type:'array',items:{type:'string'}}},required:['answers'],additionalProperties:false}},rationale:{type:'string'}},required:['request_id'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}};

export interface QuestionItem {id:string;header:string;question:string;isOther:boolean;options?:{label:string;description:string;preview?:string}[];multiSelect:boolean}
export type QuestionStatus='pending'|'awaiting_user'|'answered'|'needs_user'|'timed_out'|'cancelled'|'expired';
export interface PartnerQuestion {
  id:string;pairId:string;from:string;to:string;format:Host;actorKey:string;original:unknown[];items:QuestionItem[];
  createdAt:number;expiresAt:number;status:QuestionStatus;messageId:string;turnId?:string;toolUseId?:string;
  answers?:Record<string,{answers:string[]}>;source?:{kind:'partner'|'user_via_claude'|'user_via_native';host:Host};rationale?:string;annotations?:Record<string,unknown>;
  submissions?:Record<string,{input:unknown;receipt:unknown}>;
  fallback?:'mod_unavailable'|'no_options';
  originEpoch?:string;
  respondentEpoch?:string;
  formLease?:string;
  formTurnId?:string;
  terminalReason?:string;
  userOnly?:true;
  taskMessageId?:string;
  userOrigin?:UserWindowOrigin;
  userRouting?:{state:'held'|'routed';lease:string;origin?:UserWindowOrigin;reason?:'user_window_unavailable'};
}
export interface QuestionUserPort {
  capture(peer:Peer,taskMessageId?:string):UserWindowOrigin|undefined;
  resolve(question:PartnerQuestion):UserWindowOrigin|undefined;
  current(question:PartnerQuestion,origin:UserWindowOrigin):boolean;
  present(input:NativeUserInput):Promise<NativeUserDecision|undefined>;
  nativeAllowed(peer:Peer,taskMessageId?:string):boolean;
  notify(question:PartnerQuestion,result:Record<string,unknown>):void;
}
const active=(q:PartnerQuestion)=>q.status==='pending'||q.status==='awaiting_user';
export function codexView(q:PartnerQuestion){return q.items.map(({id,header,question,isOther,options,multiSelect})=>({id,header,question,isOther,...(q.format==='claude'?{multiSelect}:{}),...(options?{options}:{})}));}
export function claudeView(q:PartnerQuestion){return q.items.map(({header,question,options,multiSelect})=>({question,header,options:options??[],multiSelect}));}
export function questionResult(q:PartnerQuestion):Record<string,unknown>{
  const answers=q.answers&&(q.format!=='claude'?q.answers:Object.fromEntries(q.items.map(item=>[item.question,q.answers![item.id]!.answers.join(', ')])));


  const needsUser=q.format==='claude'?'user must decide; ask user natively with saved questions':q.fallback==='mod_unavailable'?'claude answer tool unavailable; tell user to reload/enable nxbridge Mod, then re-ask; native ask only if user typed task in your window':'user must decide: re-ask claude w/ 2-4 options per q; native ask only if user typed task in your window';
  return{request_id:q.id,status:q.status,...(q.terminalReason?{reason:q.terminalReason}:{}),...(answers?{answers,source:q.source,rationale:q.rationale,...(q.annotations?{annotations:q.annotations}:{})}:{}),...(q.status==='timed_out'?{message:q.terminalReason==='user_routing_timed_out'?"no user answer in time (never reached a user window, or not answered there); question closed; still needed -> ask again later; don't decide it for the user":'no partner answer; if needed re-ask claude; native ask only if user typed task in your window'}:{}),...(q.status==='needs_user'?{rationale:q.rationale,...(!q.userRouting?{message:needsUser}:{})}:{}),
    ...(q.userRouting?{user_routed:q.userRouting.state==='routed',user_routing:{state:q.userRouting.state,...(q.userRouting.origin?{member_id:q.userRouting.origin.peerId}:{}),...(q.userRouting.reason?{reason:q.userRouting.reason}:{})}}:{}),expires_at:new Date(q.expiresAt).toISOString()};
}


export class Questions {
  private waiters=new Map<string,Set<{handoff:boolean;finish:(error?:BridgeError)=>void}>>();
  private waitingPaused=false;
  private userPort?:QuestionUserPort;
  private userForms=new Map<string,{lease:string;abort:AbortController}>();
  constructor(private store:Store,private config:BridgeConfig){}
  configureUserRouting(port:QuestionUserPort):void{this.userPort=port;}
  create(route:Pair|{room:Room;respondentId:string},sender:Peer,actor:Actor,input:{questions:unknown;turn_id?:string;tool_use_id?:string;task_message_id?:string},userOnly=false):Record<string,unknown>{
    const group='room'in route,pair=group?route.room:route,to=userOnly?sender.id:group?route.respondentId:partnerOf(route,sender.id);
    const key=JSON.stringify([sender.id,actor.sessionId,actor.binding?.epoch??null,actor.callId]),previous=this.store.questionByCall(key);
    const original=sender.host!=='claude'?codexAskSchema.parse({questions:input.questions}).questions:claudeAskSchema.parse(input.questions);
    if(previous){
      if(!isDeepStrictEqual(previous.original,original)||!!previous.userOnly!==userOnly||group&&(previous.pairId!==pair.id||previous.to!==to||
        !this.store.questionMemberships(previous.id)?.current))throw new BridgeError('idempotency_conflict','同一次提问不能改变问题或回答方。');
      return questionResult(previous);
    }
    this.sweep();
    if(pair.paused)throw new BridgeError('paused','配对已暂停。');
    if(this.store.questions(true).some(q=>q.pairId===pair.id&&(!group||[q.from,q.to].some(id=>id===sender.id||id===to))))
      throw new BridgeError('question_pending','已有挂起问题；先用 answer_question 回答当前请求或升级给用户，不要反问。');
    const items:QuestionItem[]=original.map((raw,index)=>{
      const q=raw as any;return{id:sender.host!=='claude'?q.id:'q'+(index+1),header:q.header,question:q.question,isOther:sender.host!=='claude'?q.isOther:true,options:q.options,multiSelect:sender.host==='claude'&&q.multiSelect};
    });
    if(new Set(items.map(q=>q.id)).size!==items.length||new Set(items.map(q=>q.question)).size!==items.length)throw new BridgeError('ambiguous_questions','题目 id 和问题文本不能重复。');
    const now=Date.now(),q:PartnerQuestion={id:'q-'+randomUUID(),pairId:pair.id,from:sender.id,to,format:sender.host,actorKey:key,original,items,createdAt:now,expiresAt:now+(this.config.questionTimeoutMs??600000),status:'pending',messageId:'',turnId:input.turn_id,toolUseId:input.tool_use_id};
    q.originEpoch=this.store.bindings.current(sender.id)?.epoch;
    q.respondentEpoch=this.store.bindings.current(q.to)?.epoch;
    q.taskMessageId=input.task_message_id;
    q.userOrigin=this.userPort?.capture(sender,input.task_message_id);
    if(userOnly)q.userOnly=true;
    return this.store.transaction(()=>{

      const body=JSON.stringify({type:'nxbridge.question',request_id:q.id,questions:q.items,expires_at:displayTimestamp(q.expiresAt),instruction:'answer_question: all answers+rationale; unsure -> escalate to user; no counter-ask'});
      if(!userOnly)q.messageId=group?this.publish(route.room,sender.id,to,body,'question:'+q.id):
        this.store.accept(route,sender,body,'question:'+q.id).id;
      this.store.saveQuestion(q);
      if(userOnly)return this.routeUser(q);
      if(sender.host==='codex'&&this.store.endpoint(q.to)?.questionSupport===false){
        q.fallback='mod_unavailable';q.rationale='partner plugin unavailable';return this.finish(q,'needs_user');
      }
      return questionResult(q);
    });
  }
  private publish(room:Room,senderId:string,to:string,body:string,callId:string,inReplyTo?:string):string{
    return this.store.rooms.accept({roomId:room.id,senderId,body,callId,expectedRevision:room.revision,
      intent:'message',inReplyTo,addressees:[{peerId:to,replyRequired:false}]}).message.id;
  }
  private room(q:PartnerQuestion):Room|undefined{
    const membership=this.store.questionMemberships(q.id);
    if(membership){const room=this.store.rooms.room(membership.roomId);if(room?.kind==='room')return room;}
  }
  private valid(q:PartnerQuestion):boolean{
    const current=this.store.cooperationFor(q.from);
    return current?.id===q.pairId&&!current.paused&&(this.store.questionMemberships(q.id)?.current??true);
  }
  get(peer:Peer,id:string):PartnerQuestion{
    this.sweep();
    const q=this.store.question(id),room=this.room(q);
    if(q.from!==peer.id&&q.to!==peer.id||room&&!this.store.questionMemberships(id)?.current)
      throw new BridgeError('not_question_party','当前会话不属于这个问题。');
    return q;
  }
  view(peer:Peer,id:string):Record<string,unknown>{const q=this.get(peer,id);return{...questionResult(q),questions:q.items,from:q.from,to:q.to,format:q.format};}
  user(route:Pair|{room:Room;respondentId:string},peer:Peer,actor:Actor,input:{request_id?:string;questions?:unknown;task_message_id?:string;turn_id?:string;tool_use_id?:string}):Record<string,unknown>{
    if(input.request_id){
      const q=this.get(peer,input.request_id);


      if(q.status==='answered'||q.userRouting&&!q.userOnly&&['cancelled','timed_out','expired'].includes(q.status))return questionResult(q);
      if(['pending','needs_user','awaiting_user'].includes(q.status)&&!(q.status==='needs_user'&&!q.userRouting)&&this.valid(q)&&q.expiresAt>Date.now())return this.routeUser(q);
      if(input.questions===undefined)return questionResult(q);
    }else if(this.userPort?.nativeAllowed(peer,input.task_message_id))return{native_allowed:true};
    return this.create(route,peer,actor,{...input,questions:input.questions},true);
  }
  answer(peer:Peer,actor:Actor,raw:unknown,user=false,formLease?:string):unknown{
    const input=answerSchema.parse(raw);delete input.questions;
    const q=this.get(peer,input.request_id);
    if(peer.id!==q.to)throw new BridgeError('not_question_respondent','只有本次回答方可以提交答案。');
    if(user&&(!formLease||formLease!==q.formLease))throw new BridgeError('obsolete_form','原生问题表单已经失效，旧答案没有提交。');
    this.store.bindings.validate(actor);
    if(q.originEpoch&&this.store.bindings.current(q.from)?.epoch!==q.originEpoch||q.respondentEpoch&&this.store.bindings.current(q.to)?.epoch!==q.respondentEpoch)throw new BridgeError('question_expired','问题所属对话已经改变，旧表单不能提交。');
    const key=JSON.stringify([actor.sessionId,actor.binding?.epoch??null,actor.callId]),cached=q.submissions?.[key];
    if(cached){const {questions:echo,...previous}=cached.input as Record<string,unknown>;if(!isDeepStrictEqual(previous,input))throw new BridgeError('idempotency_conflict','同一次回答不能改变内容。');return input.action!=='answer'?{...questionResult(q),...(q.formLease&&q.status==='awaiting_user'?cached.receipt as object:{}),replayed:true}:cached.receipt;}
    if(!active(q))throw new BridgeError('question_expired','问题已经结束，不能提交迟到答案。');
    if(!this.valid(q))throw new BridgeError('question_expired','问题所属房间已经更换或暂停。');
    if(input.action==='ask_user'||input.action==='needs_user'){
      if(input.answers!==undefined||input.action==='needs_user'&&!input.rationale?.trim())throw new BridgeError('invalid_upgrade','升级给用户时不能提交答案，needs_user 需要说明理由。');
      if(q.status==='awaiting_user')throw new BridgeError('awaiting_user','这个问题已经在等待原生用户回答，不能重复弹表单。');
      q.rationale=input.rationale;
      if(this.userPort){
        return this.store.transaction(()=>{
          const receipt=this.routeUser(q);q.submissions={...q.submissions,[key]:{input,receipt}};this.store.saveQuestion(q);return receipt;
        });
      }

      if(peer.host!=='claude'||q.format!=='codex'||!nativeQuestionAllowed(this.store,peer)){
        return this.store.transaction(()=>{const receipt=this.routeUser(q);q.submissions={...q.submissions,[key]:{input,receipt}};this.store.saveQuestion(q);return receipt;});
      }

      if(q.items.some(item=>!item.options||item.options.length<2)){q.fallback='no_options';q.rationale='claude user form needs 2-4 options per q; some q lack them';return this.finish(q,'needs_user',key,input);}
      return this.store.transaction(()=>{q.status='awaiting_user';q.formLease=randomUUID();q.formTurnId=actor.turnId;const receipt={request_id:q.id,status:q.status,form_lease:q.formLease,questions:claudeView(q)};q.submissions={...q.submissions,[key]:{input,receipt}};this.store.saveQuestion(q);this.changed(q.id);return receipt;});
    }
    if(!input.answers||!input.rationale?.trim())throw new BridgeError('invalid_answer','作答需要完整 answers 和一次性 rationale。');
    if(user&&(peer.host!=='claude'||q.status!=='awaiting_user'))throw new BridgeError('invalid_source','用户答案必须来自正在进行的受控 Claude 原生升级。');
    if(!user&&q.status==='awaiting_user')throw new BridgeError('awaiting_user','正在等待受控原生提问，不接受模型代答。');
    const expected=q.items.map(item=>peer.host!=='claude'?item.id:item.question);
    if(!isDeepStrictEqual(Object.keys(input.answers).sort(),[...expected].sort()))throw new BridgeError('incomplete_answer','答案必须完整覆盖当前问题，不能包含其他题目。');
    q.answers=Object.fromEntries(q.items.map(item=>{
      const value=input.answers![peer.host!=='claude'?item.id:item.question];
      const answers=peer.host!=='claude'?z.object({answers:z.array(text).min(1)}).strict().parse(value).answers:[text.parse(value)];
      if(!item.isOther&&answers.some(answer=>!item.options?.some(option=>option.label===answer)))throw new BridgeError('invalid_choice','该问题只接受给定选项。');
      return[item.id,{answers}];
    }));
    q.source={kind:user?'user_via_claude':'partner',host:peer.host};q.rationale=input.rationale;q.annotations=input.annotations;
    return this.finish(q,'answered',key,input);
  }
  private routeUser(q:PartnerQuestion):Record<string,unknown>{
    const origin=this.userPort?.resolve(q),previous=q.userRouting;
    if(previous&&isDeepStrictEqual(previous.origin,origin)&&
      (previous.state==='held'||q.status==='awaiting_user'&&this.userForms.has(q.id)))return questionResult(q);
    this.userForms.get(q.id)?.abort.abort();this.userForms.delete(q.id);
    return this.store.transaction(()=>{
      const lease=randomUUID();
      q.userRouting=origin?{state:'routed',lease,origin}:{state:'held',lease,reason:'user_window_unavailable'};
      q.status=origin?'awaiting_user':'needs_user';q.formLease=undefined;q.formTurnId=undefined;
      this.store.saveQuestion(q);this.expireNotice(q,'问题已交由用户决定，不再请模型代答');
      const receipt=questionResult(q),room=this.room(q),pair=this.store.pairFor(q.from);
      if(!q.userOnly){
        const body=JSON.stringify({type:'nxbridge.question_result',...receipt,expires_at:displayTimestamp(q.expiresAt)});
        if(room)this.publish(room,q.to,q.from,body,'question-user-route:'+q.id+':'+lease,q.messageId);
        else if(pair?.id===q.pairId)this.store.accept(pair,this.store.peer(q.to),body,'question-user-route:'+q.id+':'+lease,q.messageId);
      }
      this.changed(q.id);
      if(origin)this.store.afterCommit('question_user_route',()=>this.openUserForm(q.id,lease,origin));
      return receipt;
    });
  }
  private openUserForm(id:string,lease:string,origin:UserWindowOrigin):void{
    const q=this.store.question(id),port=this.userPort;
    if(!port||q.userRouting?.lease!==lease||!active(q)||!this.valid(q)||!port.current(q,origin))return;
    const abort=new AbortController(),entry={lease,abort};this.userForms.set(id,entry);
    const properties=Object.fromEntries(q.items.map(item=>{
      const values=item.options?.map(option=>option.label),choice={type:'string',minLength:1,...(!item.isOther&&values?{enum:values}:{})};
      return[item.id,{...(item.multiSelect?{type:'array',items:choice,minItems:1}:{...choice}),title:item.question,
        ...(item.options?{description:item.options.map(option=>`${option.label}: ${option.description}${option.preview?'\n'+option.preview:''}`).join('\n')}:{})}];
    }));
    const request:NativeUserInput['request']={route:{roomId:q.pairId,memberId:q.from},kind:'form',
      message:q.items.map(item=>item.question).join('\n'),requestedSchema:{type:'object',properties,required:q.items.map(item=>item.id),additionalProperties:false}};
    void Promise.resolve().then(()=>port.present({origin,request,expiresAt:q.expiresAt,signal:abort.signal})).catch(()=>undefined).then(decision=>{
      const current=this.store.question(id);
      if(this.userForms.get(id)!==entry||current.userRouting?.lease!==lease||!active(current))return;
      if(!this.valid(current)||current.expiresAt<=Date.now()){this.finish(current,current.expiresAt<=Date.now()?'timed_out':'cancelled');return;}
      if(!port.current(current,origin)){this.userForms.delete(id);this.routeUser(current);return;}
      if(!decision){
        current.status='needs_user';current.userRouting={state:'held',lease,origin,reason:'user_window_unavailable'};
        this.store.saveQuestion(current);this.changed(id);return;
      }
      if(decision.kind!=='form'||decision.action!=='accept'){this.finish(current,'cancelled');return;}
      current.answers=Object.fromEntries(current.items.map(item=>{
        const value=decision.content[item.id],answers=typeof value==='string'?[value]:value as string[];
        return[item.id,{answers:[...answers]}];
      }));

      current.rationale=undefined;
      current.source={kind:'user_via_native',host:this.store.peer(origin.peerId).host};
      this.finish(current,'answered');
    }).catch(error=>this.store.faults.failed('question_user:'+id,error)).finally(()=>{
      if(this.userForms.get(id)===entry)this.userForms.delete(id);
    });
  }
  private expireNotice(q:PartnerQuestion,reason:string):void{
    if(!q.messageId)return;
    if(this.room(q)){
      for(const delivery of this.store.rooms.deliveries(q.messageId))if(delivery.state==='accepted')
        this.store.rooms.transition(delivery,'expired',{expected:delivery,evidence:reason});
    }else{
      const message=this.store.message(q.messageId);
      if(message.state==='accepted')this.store.transition(message.id,'expired',reason);
    }
  }
  private finish(q:PartnerQuestion,status:QuestionStatus,key?:string,input?:unknown,notifyOrigin=true):Record<string,unknown>{
    if(status==='timed_out'&&(q.userRouting||q.status==='awaiting_user'||q.status==='needs_user'))q.terminalReason='user_routing_timed_out';
    this.userForms.get(q.id)?.abort.abort();this.userForms.delete(q.id);
    const result=this.store.transaction(()=>{
      q.status=status;const receipt=questionResult(q);
      if(key)q.submissions={...q.submissions,[key]:{input,receipt}};
      this.store.saveQuestion(q);
      this.expireNotice(q,'问答已结束，不再投递旧问题');
      const body=()=>JSON.stringify({type:'nxbridge.question_result',...receipt,expires_at:displayTimestamp(q.expiresAt)});
      const room=this.room(q),pair=this.store.pairFor(q.from);
      const respondent=q.to;
      if(notifyOrigin&&q.userOnly)this.store.afterCommit('question_user_result',()=>this.userPort?.notify(q,receipt));
      else if(notifyOrigin&&respondent!==q.from&&room&&this.store.questionMemberships(q.id)?.current)
        this.publish(room,respondent,q.from,body(),'question-result:'+q.id,q.messageId||undefined);
      else if(notifyOrigin&&respondent!==q.from&&q.format==='codex'&&pair?.id===q.pairId)
        this.store.accept(pair,this.store.peer(respondent),body(),'question-result:'+q.id,q.messageId||undefined);
      return receipt;
    });this.changed(q.id);return result;
  }
  private liveQuestions():PartnerQuestion[]{return[...new Map([...this.store.questions(true),...this.store.userQuestions()].map(q=>[q.id,q])).values()];}
  cancel(peer:Peer,id:string,formLease?:string):unknown{const q=this.get(peer,id);if(formLease&&q.formLease!==formLease)throw new BridgeError('obsolete_form','原生问题表单已经失效，未取消重新投递的问题。');if(!active(q)&&!(q.status==='needs_user'&&q.userRouting))return questionResult(q);return this.finish(q,'cancelled');}
  cancelTurn(peer:Peer,turnId?:string,formLease?:string):void{
    for(const q of this.liveQuestions())if(q.from===peer.id&&turnId!==undefined&&q.turnId===turnId||q.to===peer.id&&q.status==='awaiting_user'&&(turnId!==undefined&&q.formTurnId===turnId||formLease!==undefined&&q.formLease===formLease))this.cancel(peer,q.id,q.to===peer.id?q.formLease:undefined);
  }
  cancelPeer(peerId:string):void{for(const q of this.liveQuestions())if(q.from===peerId||q.to===peerId)this.finish(q,'cancelled');}
  rotate(rotation:ContextRotation):void{
    for(const q of this.liveQuestions()){
      if(q.from===rotation.peerId){q.terminalReason='origin_context_changed';this.finish(q,'cancelled',undefined,undefined,false);(rotation.cancelledQuestions??=[]).push(q.id);}
      else if(q.to===rotation.peerId){
        if(this.room(q)){q.terminalReason='respondent_context_changed';this.finish(q,'cancelled');continue;}
        q.status='pending';q.respondentEpoch=rotation.epoch;q.formLease=undefined;q.formTurnId=undefined;q.submissions={};
        const pair=this.store.pairFor(q.from);
        if(!pair||pair.id!==q.pairId){this.finish(q,'cancelled');continue;}
        const callId='question-reoffer:'+q.id+':'+rotation.epoch,previous=this.store.message(q.messageId);

        const body=previous.callId===callId?previous.body:JSON.stringify({type:'nxbridge.question',request_id:q.id,questions:q.items,expires_at:displayTimestamp(q.expiresAt),instruction:'q from partner, asked before your context changed; deadline unchanged; answer_question: all answers+rationale; unsure -> escalate to user; no counter-ask'});
        if(previous.state==='accepted')this.store.transition(previous.id,'expired','回答方已切换上下文，问题在新上下文重新提供');
        q.messageId=this.store.accept(pair,this.store.peer(q.from),body,callId).id;
        this.store.saveQuestion(q);this.changed(q.id);
      }
    }
  }
  endContext(peerId:string):void{
    for(const q of this.liveQuestions()){
      if(q.from===peerId){q.terminalReason='origin_context_ended';this.finish(q,'cancelled',undefined,undefined,false);}
      else if(q.to===peerId&&this.room(q)){q.terminalReason='respondent_context_ended';this.finish(q,'cancelled');}
      else if(q.to===peerId&&q.status==='awaiting_user'){q.status='pending';q.formLease=undefined;q.formTurnId=undefined;q.submissions={};this.store.saveQuestion(q);this.changed(q.id);}
    }
  }
  private enabled(q:PartnerQuestion):boolean{return memberEnabled(this.store,this.store.peer(q.from))&&memberEnabled(this.store,this.store.peer(q.to));}
  recover():void{for(const q of this.store.questions(true))this.store.faults.sync('question_recover:'+q.id,()=>this.store.transaction(()=>{if(this.enabled(q)){q.terminalReason='broker_restarted';this.finish(q,'expired');}}));}
  markHandoff(generation:string,updateId:string):void{this.store.setSetting('questionContinuity',{generation,updateId});}
  recoverAfterStart():void{
    const planned=this.store.transaction(()=>{
      const marker=this.store.setting<{generation:string;updateId:string}>('questionContinuity');
      if(!marker)return false;
      this.store.setSetting('questionContinuity',null);return true;
    });
    if(planned)this.sweep();else this.recover();
  }
  pauseWaiters():void{
    if([...this.waiters.values()].some(list=>[...list].some(waiter=>!waiter.handoff)))throw new BridgeError('handoff_legacy_wait','旧版调用正在等待问题结果，协调器更新已延后。');
    this.waitingPaused=true;
    for(const list of [...this.waiters.values()])for(const waiter of [...list])waiter.finish(handoffRetry());
  }
  resumeWaiters():void{this.waitingPaused=false;}
  stopWaiters():void{
    this.waitingPaused=true;
    for(const list of [...this.waiters.values()])for(const waiter of [...list])waiter.finish(new BridgeError('stopping','协调器正在关闭，问题等待已结束。'));
    for(const form of this.userForms.values())form.abort.abort();this.userForms.clear();
  }
  sweep():void{
    for(const q of this.store.questions(true))this.store.faults.sync('question_sweep:'+q.id,()=>this.store.transaction(()=>{
      if(this.room(q)&&!this.store.questionMemberships(q.id)?.current){q.terminalReason='room_membership_changed';this.finish(q,'cancelled');return;}
      if(!this.enabled(q))return;
      if(!this.valid(q))this.finish(q,'cancelled');
      else if(q.expiresAt<=Date.now())this.finish(q,'timed_out');
    }));
    for(const q of this.store.userQuestions()){
      if(!this.valid(q)){this.finish(q,'cancelled');continue;}
      if(!this.enabled(q)||q.expiresAt<=Date.now())continue;
      const origin=q.userRouting?.origin;
      if(q.status==='awaiting_user'&&origin&&this.userForms.has(q.id)&&this.userPort?.current(q,origin))continue;
      this.routeUser(q);
    }

    for(const q of this.store.expiredQuestionRoutes())this.store.faults.sync('question_route:'+q.id,()=>this.store.transaction(()=>{if(this.enabled(q))this.finish(q,'timed_out',undefined,undefined,false);}));
  }
  async wait(peer:Peer,id:string,handoff=false):Promise<Record<string,unknown>>{
    if(this.waitingPaused)throw handoffRetry();
    const q=this.get(peer,id);if(!active(q))return this.view(peer,id);
    await new Promise<void>((resolve,reject)=>{
      const waiter={handoff,finish:(error?:BridgeError)=>{clearTimeout(timer);listeners.delete(waiter);if(!listeners.size)this.waiters.delete(id);if(error)reject(error);else resolve();}};

      const remaining=q.expiresAt-Date.now();
      const timer=setTimeout(waiter.finish,remaining>0?Math.min(QUESTION_POLL_HOLD_MS,remaining):QUESTION_POLL_HOLD_MS);
      const listeners=this.waiters.get(id)??new Set();listeners.add(waiter);this.waiters.set(id,listeners);
    });return this.view(peer,id);
  }
  private changed(id:string):void{this.store.afterCommit('question_changed',()=>{for(const waiter of [...(this.waiters.get(id)??[])])waiter.finish();});}
}

const handoffRetry=()=>new BridgeError('handoff_retry','协调器正在交接，请重连后继续等待同一问题。');
