import { modelMessage, processError } from './errors.js';
import { call, captureContext, unpackContext, modelTime } from './mod-control.js';
import { nativeForm, isNativeForm } from './native-form.js';

const peerOrigin = origin => ['peer', 'peer-send-message'].includes(origin?.kind);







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
  const {context,...data}=payload;
  return { operation,...(context??await captureContext($)),...data };
}
async function control($, operation, payload = {}) {
  const context=payload.context??await captureContext($);
  const result = await $.process.run(['node', '--no-warnings', $.plugin.root + '/bridge.cjs', 'question-control'], { stdin: JSON.stringify(await input($, operation, {...payload,context})) });
  if (result.exitCode !== 0) {
    throw processError(result.stderr, 'question control failed'             );
  }
  return unpackContext(JSON.parse(result.stdout),context);
}

const verifications = new WeakMap();
function verifySource($, evidence, context) {
  if (!verifications.has(evidence)) verifications.set(evidence, (async () => {
    try {
      const original = await control($, 'origin', { message_id: evidence.id, context });
      if (evidence.text.includes(original.body.replaceAll('</cross-session-message>', '&lt;/cross-session-message&gt;'))) return true;
      note({p:'append',id:evidence.id,r:'body_mismatch'});
    } catch (error) { note({p:'append',id:evidence.id,r:'origin_error',code:typeof error?.code==='string'?error.code.slice(0,64):'unknown'}); }
    return false;
  })());
  return verifications.get(evidence);
}
async function wait($, requestId,context) {
  let stdout = '', stderr = '';
  const stream = $.process.spawn({ argv: ['node', '--no-warnings', $.plugin.root + '/bridge.cjs', 'question-control'], input: JSON.stringify(await input($, 'wait', { request_id: requestId,context })) });
  for await (const piece of stream) {
    if (piece.stream === 'stdout') stdout += piece.text;
    else stderr += piece.text;
  }
  if (!stdout.trim()) throw new Error(stderr || 'partner wait interrupted'              );
  return unpackContext(JSON.parse(stdout),context);
}
async function human($, next, run,context) {
  try { await call($,'state',{state:'needsHuman',context}); } catch {}
  try { return await run(); }
  finally { if (!next.signal.aborted) try { await call($,'state',{state:'busy',context}); } catch {} }
}

const heldText = (requestId, expiresAt) => `nxbridge: can't pick a user window for this question now (none, or several w/o a clear one); saved${expiresAt != null ? ' until ' + modelTime(expiresAt) : ''} (request ${requestId}, shown in status); if one becomes clear by then, the user's answer arrives as an nxbridge notice; don't decide it for the user; continue work that doesn't depend on it`;


const USER_SOURCES = ['user_via_native', 'user_via_claude'];
function answeredResult(e, result, requestId, defaultUser) {
  const kind = result.source?.kind, byUser = kind ? USER_SOURCES.includes(kind) : defaultUser;

  return { result: { questions: e.questions, answers: result.answers, ...(result.annotations ? { annotations: result.annotations } : {}) },
    context: [byUser ? `answered by the user in their window; request ${requestId}` : `answered by a member, not the user; request ${requestId}; rationale: ${result.rationale}`] };
}


function settleUserReceipt(e, receipt, id, expiresAt) {
  const status = receipt?.status;
  if (status === 'answered') return answeredResult(e, receipt, id, true);
  if (status === 'needs_user') return { deny: heldText(id, receipt.expires_at ?? expiresAt) };

  if (status === 'timed_out') return { deny: `nxbridge: user didn't answer in time (request ${id}, timed_out); question closed; still needed -> ask again later; don't decide it for the user; continue work that doesn't depend on it` };


  if (status === 'cancelled' || status === 'expired') return { deny: `nxbridge: question closed unanswered (request ${id}, ${status}); don't decide it for the user; still needed -> ask again later; continue work that doesn't depend on it` };
  return undefined;
}





async function askUser($, next, e, context, { requestId, task, nativeFallback } = {}) {
  let routed, failure;
  try {
    routed = await control($, 'user', { callId: e.tool_use_id + (requestId || task ? ':user' : ''), questions: e.questions, ...(requestId ? { request_id: requestId } : {}),
      ...(task ? { task_message_id: task } : {}), ...(sources.current?.turnId ? { turn_id: sources.current.turnId } : {}), tool_use_id: e.tool_use_id, context });
  } catch (error) {
    if (next.signal.aborted) throw error;
    failure = error;
  }
  if ((await captureContext($)) !== context) return { deny: 'origin context changed; old native question canceled' };
  if (routed?.native_allowed === true) return human($, next, () => next(e), context);
  const id = routed?.request_id ?? requestId;
  let receipt = routed;
  if (receipt?.user_routed === true && receipt.status === 'awaiting_user') {
    receipt = await wait($, routed.request_id, context);
    if ((await captureContext($)) !== context) throw new Error('origin context changed');
    if (next.signal.aborted) throw new Error('user interrupted'            );
  }

  const settled = settleUserReceipt(e, receipt, id, routed?.expires_at);
  if (settled) return settled;
  if (nativeFallback?.(context)) return human($, next, () => next(e), context);

  return { deny: `nxbridge: couldn't route this question to the user (${failure ? modelMessage(failure) : 'unexpected reply'}); not asked here since this window may be unattended; continue work that doesn't depend on it, ask again later` };
}

export const ANSWER_SPEC = {
  name: 'answer_question', isDeferred: false,



  description: "answer a member's pending q: request_id, answers for every q {exact question text: answer}, rationale. user must decide -> action=needs_user + rationale, omit answers (nxbridge takes it to the user's window). optional: annotations. no counter-ask",
  inputSchema: { type: 'object', properties: { request_id: { type: 'string' }, annotations: { type: 'object' }, action: { type: 'string', enum: ['answer', 'needs_user'] }, answers: { type: 'object', additionalProperties: { type: 'string' } }, rationale: { type: 'string' } }, required: ['request_id'], additionalProperties: false },
};


const modelJson = value => JSON.stringify(value?.expires_at != null ? { ...value, expires_at: modelTime(value.expires_at) } : value);

const sources = new TurnSources();
let answerTool;
let sourceSession;
async function questionContext($){const context=await captureContext($);if(sourceSession!==context){if(sourceSession)note({p:'reset'});sources.clear();sourceSession=context;}return context;}
export async function questionSubmit($, e, next) { await questionContext($);sources.submit(e); return next(e); }

export async function questionCall($, e, next, { nativeFallback, off } = {}) {
    const context=await questionContext($);
    if (answerTool && e.tool === answerTool) {

      if (e.agentId) return { deny: 'nxbridge answer_question: root session only' };
      const args = Object.fromEntries(['request_id', 'annotations', 'action', 'answers', 'rationale'].filter(key => e[key] !== undefined).map(key => [key, e[key]]));
      let escalating = false, nativeAnswers, nativeAnnotations,formLease;
      try {

        const receipt = await control($, 'answer', { callId: e.tool_use_id, input: args,context,...(sources.current?.turnId?{turn_id:sources.current.turnId}:{}) });


        if (!['ask_user', 'needs_user'].includes(args.action) || receipt.status !== 'awaiting_user' || receipt.replayed || receipt.user_routed !== undefined) return { result: modelJson(receipt) };
        escalating = true;
        formLease=receipt.form_lease;
        const native = await human($, next, () => nativeForm($,receipt.questions),context);
        nativeAnswers = native.result?.answers; nativeAnnotations = native.result?.annotations;
        if (!native.result?.answers) throw Object.assign(new Error('native ask returned incomplete answers'                   ), { model_message: 'native form returned no full answers' });

        const result = await control($, 'answer_user', { callId: e.tool_use_id + ':user',context,form_lease:formLease, input: { request_id: args.request_id, answers: native.result.answers, rationale: 'answered by user via claude native form', ...(native.result.annotations ? { annotations: native.result.annotations } : {}) } });
        return { result: modelJson({ ...result, user_answers: nativeAnswers, ...(nativeAnnotations ? { user_annotations: nativeAnnotations } : {}) }) };
      } catch (error) {
        if (escalating || ['ask_user', 'needs_user'].includes(args.action) && error?.uncertain === true) try {
          const ended = await control($, 'cancel', { request_id: args.request_id,context,...(formLease?{form_lease:formLease}:{}) });
          if (ended.status === 'answered') return { result: modelJson({ ...ended, ...(nativeAnswers ? { user_answers: nativeAnswers } : {}), ...(nativeAnnotations ? { user_annotations: nativeAnnotations } : {}) }) };
        } catch {}
        if (next.signal.aborted) throw error;
        return { deny: 'answer to member q not completed: '                    + modelMessage(error) + (nativeAnswers ? '\n' + JSON.stringify({ request_id: args.request_id, user_answers: nativeAnswers, ...(nativeAnnotations ? { user_annotations: nativeAnnotations } : {}) }) : '') };
      }
    }
    if (e.tool !== 'AskUserQuestion') return next(e);
    if(isNativeForm(e))return next(e);

    if (off?.()) return human($, next, () => next(e), context);
    const evidence = turnSource(e.agentId, context);
    let task;
    if(evidence){
      const turn=sources.current,verified=await verifySource($,evidence,context);
      if((await captureContext($))!==context||sources.current!==turn||turn.candidate.evidence!==evidence)return{deny:'origin context changed; old native question canceled'};
      if(verified)task=evidence.id;else turn.source=undefined;
    }
    if (!task) {

      if (!e.agentId && trace.slice(trace.findLastIndex(entry => entry.p === 'reset') + 1).some(entry => entry.id)) { note({ p:'ask', source:false }); try { await call($, 'register', { context, question_diagnostics: trace.slice() }); } catch {} }
      return askUser($, next, e, context, { nativeFallback });
    }
    let requestId, cancelled = false;
    try {
      const created = await control($, 'create', { callId: e.tool_use_id, questions: e.questions, turn_id: sources.current?.turnId, tool_use_id: e.tool_use_id, task_message_id: task,context });
      requestId = created.request_id;
      const result = created.status === 'pending' ? await wait($, requestId,context) : created;
      if((await captureContext($))!==context)throw new Error('origin context changed');
      if (next.signal.aborted) throw new Error('user interrupted'            );

      if (result.status === 'answered') return answeredResult(e, result, requestId, false);
    } catch (error) {
      if (error.code === 'question_pending') return { deny: modelMessage(error) };
      if (next.signal.aborted) throw error;
      if (requestId) try { await control($, 'cancel', { request_id: requestId,context }); cancelled = true; } catch {}
    }
    if((await captureContext($))!==context)return{deny:'origin context changed; old native question canceled'};

    return askUser($, next, e, context, { requestId: cancelled ? undefined : requestId, task, nativeFallback });
}


export async function questionStart($) { sources.clear();note({p:'reset'});sourceSession=await captureContext($); answerTool = (await $.tool.register(ANSWER_SPEC)).tool; }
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
