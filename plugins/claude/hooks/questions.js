import { modelMessage, processError } from './errors.js';
import { runHelper, helperCwd, helperOutcomeError, helperValue, helperOwner, assertHelperOwner } from './mod-helper.js';
import {invocation,observeInvocation,failInvocation,questionFailureText} from './mod-outcome.js';
import { call, captureContext, unpackContext, modelTime } from './mod-control.js';
import { nativeForm, isNativeForm } from './native-form.js';
import { questionForm } from './question-form.js';
import { presentForwardedQuestion } from './native-user.js';

const peerOrigin = origin => ['peer', 'peer-send-message'].includes(origin?.kind);
const unknownQuestionSource = "not asked: can't tell who gave this task. For engineering, use SendMessage with [reply] to ask the named responsible member. For a decision only the user can make, use ask_user.";







const CLOSE_TAG = '</cross-session-message>';
const SINGLE = /^\[nxbridge message_id=([0-9a-f-]+)(?=[\s\]])[^\]\r\n]*\]/;
const NOTICE = /^\[nxbridge system_notice source=[\w-]+ notice_id=([\w:.-]+)(?=[\s\]])[^\]\r\n]*\]/;
const receiptOf = header => { const match = /\sroom_receipt=([^\s\];]+)\s+room_anchor=([^\s\];]+)(?=[\s\];])/.exec(header); return match ? { id: match[1], anchor: match[2] } : undefined; };

function headerOf(line) {
  const single = SINGLE.exec(line), notice = single ? undefined : NOTICE.exec(line), match = single ?? notice;
  if (!match) return undefined;
  const receipt = receiptOf(match[0]);
  return { id: match[1], notice: !!notice, ...(receipt ? { receipt } : {}) };
}

function blockHeader(block) {
  const [first = '', second = ''] = block.split(/\r?\n/, 2);
  const header = headerOf(first);
  if (header) return { ids: [header.id], notices: new Set(header.notice ? [header.id] : []), ...(header.receipt ? { receipt: header.receipt } : {}) };
  const batch = /^\[nxbridge batch count=(\d+) message_ids=([\w:.-]+(?:,[\w:.-]+)*)(?=[\s\]])/.exec(first);
  const ids = batch ? batch[2].split(',') : [];
  if (!batch || Number(batch[1]) !== ids.length) return { ids: [], notices: new Set() };
  const component = headerOf(second), matched = component && component.id === ids[0] ? component : undefined;
  return { ids, notices: new Set(matched?.notice ? [matched.id] : []), ...(matched?.receipt ? { receipt: matched.receipt } : {}) };
}
function blockHeaders(text) {
  if (typeof text !== 'string') return [];

  const head = blockHeader(text.trimStart());
  if (head.ids.length) return [head];
  const open = /<cross-session-message\b[^>\n]*>\r?\n/g, blocks = [];
  for (let match; (match = open.exec(text));) {
    const start = match.index + match[0].length, end = text.indexOf(CLOSE_TAG, start);
    blocks.push(blockHeader(text.slice(start, end < 0 ? undefined : end)));
    if (end < 0) break;
    open.lastIndex = end + CLOSE_TAG.length;
  }
  return blocks;
}

export const messageIds = text => blockHeaders(text).flatMap(block => block.ids.filter(id => !block.notices.has(id)));

export const receiptIds = (text, includeNotices = false) => blockHeaders(text).flatMap(block => (includeNotices || block.receipt) ? block.ids : block.ids.filter(id => !block.notices.has(id)));

export const messageReceipt = text => blockHeaders(text).find(block => block.receipt)?.receipt;

export const isRoomWire = text => typeof text === 'string' && (
  /<cross-session-message\b[^>\n]*\bfrom-name="nxbridge runtime"/.test(text) ||
  /(?:^|\n)\[nxbridge (?:batch count=\d+ message_ids=|message_id=[0-9a-f-]+ from ")/.test(text)
);
const contentText = content => typeof content === 'string'
  ? content
  : Array.isArray(content)
    ? content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
    : undefined;

export const appendedText = (e, result) => !e.agentId && peerOrigin(e.origin) && result?.message?.role === 'user'
  ? contentText(result.message.content) : undefined;
const messageId = text => messageIds(text).at(-1);



const trace=[];
const note=entry=>{trace.push({at:Date.now(),...entry});if(trace.length>12)trace.shift();};

export class TurnSources {
  candidate;
  current;
  submit(e) {
    const id = peerOrigin(e.origin) && messageId(e.text);
    note({p:'submit',kind:e.origin?.kind??'none',inTurn:!!e.turnId,...(id?{id}:{})});
    if (e.turnId) return;
    this.candidate = id ? { id } : undefined;
  }

  append(id, uuid, text, ids = [id]) {
    const evidence = { id, text, ids };
    const candidate = this.candidate?.id === id ? this.candidate : this.current?.candidate?.id === id ? this.current.candidate : undefined;
    if (candidate) { candidate.uuid = uuid; candidate.evidence = evidence; }
    if (candidate && this.current?.candidate === candidate) this.current.source = candidate.uuid ? id : undefined;
    note({p:'append',id,r:candidate?(candidate.uuid?'ok':'no_uuid'):'no_candidate'});
    return evidence;
  }
  start(e) {
    if (e.agentId) return;
    const candidate = this.candidate;
    this.current = { turnId: e.turnId, candidate, source: candidate?.uuid ? candidate.id : undefined };
    note({p:'start',candidate:!!candidate,uuid:!!candidate?.uuid,source:!!this.current.source});
    this.candidate = undefined;
  }
  source(agentId) { return agentId ? undefined : this.current?.source; }
  clear() { this.candidate = undefined; this.current = undefined; }
}

async function input($, operation, payload) {
  const {context,invocation,...data}=payload;
  return { operation,...(context??await captureContext($)),...data };
}
async function control($, operation, payload = {}) {
  if(payload.invocation)payload.invocation.phase=operation;
  const context=payload.context??await captureContext($);
  try{
  const result = await runHelper($,['node', '--no-warnings', $.plugin.root + '/bridge.cjs', 'question-control'], { stdin: JSON.stringify(await input($, operation, {...payload,context})) });
  if (result.exitCode !== 0) {
    throw processError(result.stderr, 'question control failed'             );
  }
  const value=questionReceipt(operation,unpackContext(helperValue(result.stdout),context));
  observeInvocation(payload.invocation,operation,value);return value;
  }catch(error){failInvocation(payload.invocation,operation,error);throw error;}
}
const QUESTION_STATUSES=new Set(['pending','awaiting_user','answered','needs_user','timed_out','cancelled','expired']);
function questionReceipt(operation,value){
  if(['create','user','user_submit','get','answer','answer_user','cancel','wait'].includes(operation)&&
    !(operation==='user'&&value?.native_allowed===true)&&(!value||typeof value!=='object'||!QUESTION_STATUSES.has(value.status)))
    throw helperOutcomeError(Error('question helper response is not a recognized receipt'));
  return value;
}

const verifications = new WeakMap();
function verifySource($, evidence, context) {
  if (!verifications.has(evidence)) verifications.set(evidence, (async () => {
    try {
      const originals = evidence.ids.length === 1 ? [await control($, 'origin', { message_id: evidence.id, context })] :
        (await control($, 'origin', { message_ids: evidence.ids, context })).messages;
      if (originals.length === evidence.ids.length && originals.every(original =>
        evidence.text.includes(original.body.replaceAll('</cross-session-message>', '&lt;/cross-session-message&gt;')))) return originals.map(original => original.message_id);
      note({p:'append',id:evidence.id,r:'body_mismatch'});
    } catch (error) { note({p:'append',id:evidence.id,r:'origin_error',code:typeof error?.code==='string'?error.code.slice(0,64):'unknown'}); }
    return false;
  })());
  return verifications.get(evidence);
}
async function wait($, requestId,context,outcome) {
  let stdout = '', stderr = '';
  const expected=helperOwner(),cwd=await helperCwd($,expected),data=JSON.stringify(await input($, 'wait', { request_id: requestId,stop_on_user_routing:true,context }));
  let terminal;
  assertHelperOwner(expected);
  try{
    const stream = $.process.spawn({ argv: ['node', '--no-warnings', $.plugin.root + '/bridge.cjs', 'question-control'], cwd, input:data });
    for(;;){
      const step=await stream.next();if(step.done){terminal=step.value;break;}
      const piece=step.value;
      if (piece.stream === 'stdout') stdout += piece.text;
      else stderr += piece.text;
    }
  }catch(error){throw helperOutcomeError(error);}
  if(terminal?.code!==0)throw processError(stderr,'question wait failed'             );
  if (!stdout.trim()) throw helperOutcomeError(new Error(stderr || 'partner wait interrupted'              ));
  const value=questionReceipt('wait',unpackContext(helperValue(stdout),context));

  observeInvocation(outcome,'wait',value);return value;
}
async function human($, next, run,context) {
  try { await call($,'state',{state:'needsHuman',context}); } catch {}
  try { return await run(); }
  finally { if (!next.signal.aborted) try { await call($,'state',{state:'busy',context}); } catch {} }
}


const USER_SOURCES = ['user_via_native', 'user_via_claude'];
function answeredResult(e, result, requestId, defaultUser) {
  const kind = result.source?.kind, byUser = kind ? USER_SOURCES.includes(kind) : defaultUser;

  return { result: { questions: e.questions, answers: result.answers, ...(result.annotations ? { annotations: result.annotations } : {}) },
    context: [byUser ? `answered by the user in their window; request ${requestId}` : `answered by a member, not the user; request ${requestId}; rationale: ${result.rationale}`] };
}

function unansweredResult(e, receipt) {
  const status=modelJson(receipt);
  return e.tool==='AskUserQuestion'?{result:{questions:e.questions,answers:{}},context:[status]}:{result:status};
}
function retainedQuestionResult(e,outcome,error,nativeAnswers,nativeAnnotations){
  const receipt=outcome?.questionReceipt;
  if(!receipt)return{deny:questionFailureText(outcome,error)};
  if(e.tool==='AskUserQuestion'&&receipt.status==='answered'&&receipt.answers)return answeredResult(e,receipt,outcome.requestId,false);
  const terminal=['answered','cancelled','timed_out','expired'].includes(receipt.status);
  return unansweredResult(e,{...receipt,...(terminal?{}:{confirmation_unavailable:true,next_step:questionFailureText(outcome,error)}),
    ...(outcome.nativeAnswerReceipt?{native_answer_receipt:outcome.nativeAnswerReceipt}:{}),
    ...(nativeAnswers?{user_answers:nativeAnswers}:{}),...(nativeAnnotations?{user_annotations:nativeAnnotations}:{})});
}
async function askUser($, next, e, context, tasks, verifiedUserTurn,outcome) {
  const turnId=sources.current?.turnId;
  try {
    const receipt=await control($,'user',{version:1,form_supported:true,callId:e.tool_use_id+':user',
      questions:e.questions,...(tasks?{task_message_ids:tasks}:{}),...(e.tool==='AskUserQuestion'?{local_only:true}:{}),
      turn_id:turnId,tool_use_id:e.tool_use_id,context,invocation:outcome});
    if(await captureContext($)!==context||sources.current?.turnId!==turnId)return{deny:questionFailureText(outcome)};
    const claim=receipt?.inline_form;
    if(!claim){
      if(!receipt?.request_id)return{deny:'nxbridge: user question routing is unavailable in this version'};
      if(e.tool==='AskUserQuestion'&&receipt.status==='answered')return answeredResult(e,receipt,receipt.request_id,true);
      return unansweredResult(e,receipt);
    }
    if(typeof claim.lease!=='string'||!claim.lease)return{deny:questionFailureText(outcome)};
    const form=questionForm(claim.question_items,claim.question_intro),timeout=claim.expires_at-Date.now();


    let answer,issue=form?undefined:'form_shape_unsupported';
    if(form&&timeout>0&&!next.signal.aborted)try{
      const native=await human($,next,()=>nativeForm($,form.questions,{timeoutMs:timeout}),context);
      answer=form.interpret(native.result);
    }catch(error){if(error?.code==='native_form_incomplete')issue='window_form_unavailable';}
    if(await captureContext($)!==context||sources.current?.turnId!==turnId)return{deny:questionFailureText(outcome)};
    const aborted=next.signal.aborted,supported=claim.reason_supported===true;
    const result=await control($,'user_submit',{callId:e.tool_use_id+':inline',request_id:receipt.request_id,lease:claim.lease,
      ...(!aborted&&answer?answer:{action:'cancel',...(issue&&!aborted&&supported?{reason:issue}:{})}),turn_id:turnId,context,invocation:outcome});
    if(issue&&!aborted)return unansweredResult(e,supported&&result?.reason?result:{...result,reason:issue});
    return e.tool==='AskUserQuestion'&&result.status==='answered'?answeredResult(e,result,receipt.request_id,true):unansweredResult(e,result);
  }catch(error){
    if(outcome?.requestId)return retainedQuestionResult(e,outcome,error);
    if(next.signal.aborted)throw error;
    if(error.code==='stale_context')return{deny:modelMessage(error)};
    if(e.tool==='AskUserQuestion'&&error.code==='not_paired'&&await captureContext($)===context&&
      sources.current?.turnId===turnId&&verifiedUserTurn?.(context,turnId))return human($,next,()=>next(e),context);
    return{deny:questionFailureText(outcome,error)};
  }
}

export const ASK_USER_SPEC={
  name:'ask_user',isDeferred:false,
  description:"Ask for a decision only the user can make. If the user typed this turn in this window, open the native form now. Else route to the member the user talks to and return status immediately. Keep working and wait for the answer message. Don't poll.",
  inputSchema:{type:'object',additionalProperties:false,required:['questions'],properties:{
    questions:{type:'array',minItems:1,maxItems:4,items:{type:'object',additionalProperties:false,required:['question','header','options','multiSelect'],properties:{
      question:{type:'string',description:'Complete question the user can answer'},header:{type:'string',description:'Short task label'},
      options:{type:'array',minItems:2,maxItems:4,items:{type:'object',additionalProperties:false,required:['label','description'],properties:{
        label:{type:'string'},description:{type:'string'},preview:{type:'string'},
      }}},multiSelect:{type:'boolean'},
    }}},
  }},
};

export const ANSWER_SPEC = {
  name: 'answer_question', isDeferred: false,



  description: "answer a member's pending q: request_id, answers for every q {exact question text: answer}, rationale. user must decide -> action=needs_user + rationale, omit answers (nxbridge takes it to the user's window). optional: annotations. no counter-ask",
  inputSchema: { type: 'object', properties: { request_id: { type: 'string' }, annotations: { type: 'object' }, action: { type: 'string', enum: ['answer', 'needs_user'] }, answers: { type: 'object', additionalProperties: { type: 'string' } }, rationale: { type: 'string' } }, required: ['request_id'], additionalProperties: false },
};


const modelJson = value => JSON.stringify(value?.expires_at != null ? { ...value, expires_at: modelTime(value.expires_at) } : value);

const sources = new TurnSources();
let answerTool;
let askUserTool;
let sourceSession;
const questionInvocations=new Map();
const questionTool=e=>e.tool==='AskUserQuestion'||!!answerTool&&e.tool===answerTool||!!askUserTool&&e.tool===askUserTool;

export function beginQuestionInvocation(e){
  if(isNativeForm(e))return;
  if(e.tool_use_id)questionInvocations.delete(e.tool_use_id);
  if(!questionTool(e))return;
  const outcome=invocation('question',e.tool_use_id);
  if(e.tool===answerTool&&typeof e.request_id==='string')outcome.requestId=e.request_id;
  if(e.tool_use_id)questionInvocations.set(e.tool_use_id,outcome);
  return outcome;
}

export function questionFailure($,e,next){
  if(isNativeForm(e)||!questionTool(e))throw next.error;
  const outcome=questionInvocations.get(e.tool_use_id);
  if(outcome)return retainedQuestionResult(e,outcome,next.error);
  throw next.error;
}
export function retireQuestionInvocations(ids){for(const id of ids)questionInvocations.delete(id);}
async function questionContext($){const context=await captureContext($);if(sourceSession!==context){if(sourceSession)note({p:'reset'});sources.clear();sourceSession=context;}return context;}
export async function questionSubmit($, e, next) { await questionContext($);sources.submit(e); return next(e); }

export async function questionCall($, e, next, { off, verifiedUserTurn,outcome } = {}) {
    outcome??=beginQuestionInvocation(e);
    const context=await questionContext($);
    if (answerTool && e.tool === answerTool) {

      if (e.agentId) return { deny: 'nxbridge answer_question: root session only' };
      const args = Object.fromEntries(['request_id', 'annotations', 'action', 'answers', 'rationale'].filter(key => e[key] !== undefined).map(key => [key, e[key]]));
      outcome.requestId??=args.request_id;
      let escalating = false, nativeAnswers, nativeAnnotations,formLease;
      try {

        const turnId=sources.current?.turnId;
        const rawReceipt = await control($, 'answer', { callId: e.tool_use_id, input: args,context,invocation:outcome,...(turnId?{turn_id:turnId,tool_form:true}:{}) });
        const {native_request_id:requestId,...receipt}=rawReceipt;
        if(requestId&&!receipt.replayed){
          const current=async()=>!next.signal.aborted&&await captureContext($)===context&&sources.current?.turnId===turnId;
          if(await current()){
            await presentForwardedQuestion($,context,requestId,receipt.expires_at,current,open=>human($,next,open,context),outcome);
            if(await current())return {result:modelJson(await control($,'get',{request_id:receipt.request_id,context,invocation:outcome}))};
          }
          return {result:modelJson(receipt)};
        }


        if (!['ask_user', 'needs_user'].includes(args.action) || receipt.status !== 'awaiting_user' || receipt.replayed || receipt.user_routed !== undefined) return { result: modelJson(receipt) };
        escalating = true;
        formLease=receipt.form_lease;
        const native = await human($, next, () => nativeForm($,receipt.questions),context);
        nativeAnswers = native.result?.answers; nativeAnnotations = native.result?.annotations;
        if (!native.result?.answers) throw Object.assign(new Error('native ask returned incomplete answers'                   ), { model_message: 'native form returned no full answers' });

        const result = await control($, 'answer_user', { callId: e.tool_use_id + ':user',context,invocation:outcome,form_lease:formLease, input: { request_id: args.request_id, answers: native.result.answers, rationale: 'answered by user via claude native form', ...(native.result.annotations ? { annotations: native.result.annotations } : {}) } });
        return { result: modelJson({ ...result, user_answers: nativeAnswers, ...(nativeAnnotations ? { user_annotations: nativeAnnotations } : {}) }) };
      } catch (error) {
        if(error.code==='stale_context'&&!next.signal.aborted&&!outcome.questionReceipt)return{deny:modelMessage(error)};
        if (escalating&&typeof formLease==='string'&&formLease) try {
          const ended = await control($, 'cancel', { request_id: args.request_id,context,invocation:outcome,form_lease:formLease });
          if (ended.status === 'answered') return { result: modelJson({ ...ended, ...(nativeAnswers ? { user_answers: nativeAnswers } : {}), ...(nativeAnnotations ? { user_annotations: nativeAnnotations } : {}) }) };
          if(['cancelled','timed_out'].includes(ended.status))return{result:modelJson({...ended,...(nativeAnswers?{user_answers:nativeAnswers}:{}),...(nativeAnnotations?{user_annotations:nativeAnnotations}:{})})};
        } catch {}
        if(outcome.questionReceipt)return retainedQuestionResult(e,outcome,error,nativeAnswers,nativeAnnotations);
        if (next.signal.aborted) throw error;
        return { deny: questionFailureText(outcome,error) + (nativeAnswers ? '\n' + JSON.stringify({ request_id: args.request_id, user_answers: nativeAnswers, ...(nativeAnnotations ? { user_annotations: nativeAnnotations } : {}) }) : '') };
      }
    }
    const explicitUser=!!askUserTool&&e.tool===askUserTool;
    if(e.tool!=='AskUserQuestion'&&!explicitUser)return next(e);
    if(isNativeForm(e))return next(e);
    if(e.agentId)return{deny:'nxbridge questions: root session only'};

    if(off?.())return explicitUser?{deny:'nxbridge is disabled in this window'}:human($,next,()=>next(e),context);
    const turn=sources.current,evidence=turnSource(e.agentId, context);
    let tasks;
    if(evidence){
      const verified=await verifySource($,evidence,context);
      if((await captureContext($))!==context||sources.current!==turn||turn.candidate.evidence!==evidence)return{deny:'origin context changed; old native question canceled'};
      if(verified)tasks=verified.map((id,index)=>id??evidence.ids[index]);else turn.sourceUnverified=true;
    }
    if(explicitUser||!tasks){

      if (!e.agentId && trace.slice(trace.findLastIndex(entry => entry.p === 'reset') + 1).some(entry => entry.id)) { note({ p:'ask', source:false }); try { await call($, 'register', { context, question_diagnostics: trace.slice() }); } catch {} }
      if(await captureContext($)!==context||sources.current!==turn)return{deny:'origin context changed; old native question canceled'};
      if(explicitUser||verifiedUserTurn?.(context,turn?.turnId))
        return askUser($,next,e,context,tasks??(turn?.sourceUnverified?[]:undefined),verifiedUserTurn,outcome);
    }
    let requestId;
    try {
      const created = await control($, 'create', { callId:e.tool_use_id,questions:e.questions,turn_id:turn?.turnId,
        tool_use_id:e.tool_use_id,task_message_id:tasks?.length===1?tasks[0]:undefined,task_message_ids:tasks??(turn?.sourceUnverified?[]:undefined),peer_routing:true,context,invocation:outcome });
      requestId=created.request_id;
      const result = created.status === 'pending' ? await wait($, requestId,context,outcome) : created;
      if((await captureContext($))!==context)throw new Error('origin context changed');
      if (next.signal.aborted) throw new Error('user interrupted'            );

      if(result.status==='answered')return answeredResult(e,result,requestId,false);
      return unansweredResult(e,result);
    } catch (error) {
      if (error.code === 'question_pending') return { deny: modelMessage(error) };
      if (['unknown_turn_source','room_respondent_required'].includes(error.code)) return { deny: unknownQuestionSource };
      if (next.signal.aborted) throw error;
      if (requestId) return retainedQuestionResult(e,outcome,error);
      if (error.code === 'stale_context') return { deny: modelMessage(error) };
      if (error.uncertain === true) return { deny: questionFailureText(outcome,error) };
      return { deny: 'Member question could not be completed. Use SendMessage with [reply] to ask the responsible member. ' + modelMessage(error) };
    }
}


export async function questionStart($) {
  sources.clear();note({p:'reset'});sourceSession=await captureContext($);
  answerTool=(await $.tool.register(ANSWER_SPEC)).tool;
  askUserTool=(await $.tool.register(ASK_USER_SPEC)).tool;
}
export async function questionAppend($, e, result,context) {
      const current=await questionContext($);
      if(context&&current!==context)return;
      if (e.agentId || result?.message?.role !== 'user') return;
      const text = contentText(result.message.content);
      if (!peerOrigin(e.origin)) { if (text && messageId(text)) note({ p:'append', kind:e.origin?.kind??'none', r:'not_peer' }); return; }
      if (!text) return;
      const ids = messageIds(text); if (!ids.length) return;

      return sources.append(ids.at(-1), result.uuid || e.uuid, text, ids);
}
export function questionTurn(e) { sources.start(e); }

export function turnSource(agentId,context) { return sourceSession===context&&sources.source(agentId)?sources.current.candidate.evidence:undefined; }
export async function questionComplete($, e,context) {
  if (e.agentId) return;

  const candidate=sources.candidate;
  if (e.isAborted) try { await control($, 'cancel_turn', { turn_id: e.turnId,context }); } catch {}
  if(sourceSession===context&&(!sources.current||sources.current.turnId===e.turnId)){sources.current=undefined;if(sources.candidate===candidate)sources.candidate=undefined;}
}
export function questionReset(){sources.clear();sourceSession=undefined;}
