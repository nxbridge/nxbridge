import { call } from './mod-control.js';
import { nativeForm } from './native-form.js';
import { debugLog } from './errors.js';
import { questionForm } from './question-form.js';







const SUPPRESS_MS = 2 * 60_000, WAIT_MS = 60_000, MIN_WAIT_MS = 1_000, QUIET = new Set(['native_request_expired', 'native_request_claimed']);
const DECLINE_PERMISSION = '都不选（取消这一步）', SUBMIT = '提交', DECLINE_FORM = '拒绝', EMPTY = '留空', TYPE = '输入内容';
const SAVED_QUESTION = '有问题需要你决定，已保存。在这个窗口里发一句话（比如“继续”），就会弹出完整的问题。';
const valid = request => request && typeof request === 'object' && typeof request.request_id === 'string' && request.request_id && ['permission', 'form'].includes(request.kind) && Number.isFinite(request.expires_at);

const memberName = value => typeof value?.label === 'string' && value.label.trim() ? value.label.trim() : '房间成员';

export function createNativeUser() { return { requests: undefined, questions: undefined, suppressed: new Map(), dismissed: new Set(), open: false }; }

export function observeNativeRequests(state, status) {
  if (!status || typeof status !== 'object') return;
  state.requests = Array.isArray(status.native_requests) ? status.native_requests.filter(valid) : undefined;
  const memberId=status.self_member_id??status.self?.id??status.self?.member_id;
  const mine=memberId&&Array.isArray(status.questions)?status.questions.filter(question=>question?.user_routing?.member_id===memberId):undefined;

  state.questions=mine?.filter(question=>question.user_routing.tool_only&&(question.user_routing.state==='routed'||question.user_routing.same_window===true));
}

const handledElsewhere = (state, request) => request.native_form_required === true || state.suppressed.get(request.request_id) === Infinity;


export function nativeRequestsText(state) {
  const now = Date.now(), members = new Map();
  let fullForm=state.questions?.some(question=>Date.parse(question.expires_at)>now)===true;
  for (const request of state.requests ?? []) {
    if (request.expires_at <= now || handledElsewhere(state, request)) continue;
    if (request.tool_only) { fullForm=true;continue; }
    const name = memberName(request), entry = members.get(name) ?? { count: 0, earliest: Infinity, dismissed: false };
    members.set(name, { count: entry.count + 1, earliest: Math.min(entry.earliest, request.expires_at), dismissed: entry.dismissed || state.dismissed.has(request.request_id) });
  }
  const lines=[...members].map(([name, { count, earliest, dismissed }]) => dismissed
    ? `${name} 有 ${count} 个请求等你确认（你关掉了表单，${Math.max(1, Math.ceil((earliest - now) / 60_000))} 分钟后到期，到期按“取消”处理）`
    : `${name} 有 ${count} 个请求等你确认，本窗口空闲时会弹出`);
  if(fullForm)lines.unshift(SAVED_QUESTION);
  return lines.length?lines.join('；'):undefined;
}

export function nextNativeRequest(state) {
  if (state.open) return undefined;
  const now = Date.now(), live = new Set((state.requests ?? []).map(request => request.request_id));
  for (const [id, until] of state.suppressed) if (until <= now || !live.has(id)) state.suppressed.delete(id);
  for (const id of state.dismissed) if (!live.has(id)) state.dismissed.delete(id);
  return (state.requests ?? []).find(request => !request.claimed && request.native_form_required !== true && request.tool_only !== true && request.expires_at > now + MIN_WAIT_MS && !state.suppressed.has(request.request_id));
}
export async function popNativeRequest($, state, context, idle) {
  const request = nextNativeRequest(state);
  if (!request || !idle()) return;
  state.open = true;
  try { await handleRequest($, state, context, request, idle); }
  catch (error) { debugLog($, 'native request', error); }
  finally { state.open = false; }
}
export function presentForwardedQuestion($, context, requestId, expiresAt, current, show,invocation) {
  return handleRequest($, undefined, context, { request_id:requestId, expires_at:Date.parse(expiresAt) }, current, show,invocation);
}
async function handleRequest($, state, context, request, current, show,invocation) {
  const id = request.request_id, suppress = () => { state?.suppressed.set(id, Date.now() + SUPPRESS_MS); };
  let claim;
  try { claim = await call($, 'native-user-claim', { context, request_id: id,invocation }); }
  catch (error) { if (QUIET.has(error?.code)) { suppress(); return; } throw error; }
  const lease = claim?.lease, member = memberName(claim?.label ? claim : request);
  if (typeof lease !== 'string' || !lease) { suppress(); return; }
  if (claim.tool_only && !show) { await settle($, context, id, lease, undefined,undefined,invocation); return; }
  const form = buildForm(claim, member), wait = Math.min((Number(claim.expires_at) || request.expires_at) - Date.now(), WAIT_MS);

  if (!form) { await settle($, context, id, lease, undefined, 'unrenderable',invocation); state?.suppressed.set(id, Infinity); return; }

  if (!await current() || wait < MIN_WAIT_MS) { await settle($, context, id, lease, undefined,undefined,invocation); suppress(); return; }
  let result;
  const open=()=>nativeForm($, form.questions, { timeoutMs: wait, plainSingle: !!claim.question_items && claim.tool_only === false });
  try { result = (await (show ? show(open) : open()))?.result; }
  catch (error) {
    if (claim.question_items && error?.code === 'native_form_incomplete') {
      await settle($, context, id, lease, undefined, 'unrenderable',invocation); state?.suppressed.set(id, Infinity); return;
    }
  }
  const decision = result?.answers && (!show || await current()) ? (claim.question_items ? form.interpret(result) : form.interpret(result.answers)) : undefined;
  await settle($, context, id, lease, decision,undefined,invocation);

  if (!decision) { suppress(); state?.dismissed.add(id); }
}

async function settle($, context, id, lease, decision, reason,invocation) {
  try {
    if (decision) await call($, 'native-user-answer', { context, request_id: id, lease,invocation, ...decision });
    else await call($, 'native-user-release', { context, request_id: id, lease,invocation, ...(reason ? { reason } : {}) });
  } catch (error) { if (!QUIET.has(error?.code)) throw error; }
}



const intro = (claim, title) => [title, typeof claim.title === 'string' ? claim.title : '', typeof claim.message === 'string' ? claim.message : ''].filter(text => text.trim()).join('\n');
const header = text => [...String(text)].slice(0, 12).join('');
export function buildForm(claim, member) {
  if (!claim || typeof claim !== 'object') return undefined;
  if (claim.kind === 'form' && claim.question_items) return questionForm(claim.question_items, claim.question_intro);
  return claim.kind === 'permission' ? permissionForm(claim, member) : claim.kind === 'form' ? fieldsForm(claim, member) : undefined;
}

function permissionForm(claim, member) {
  const property = claim.requested_schema?.properties?.option;
  const options = Array.isArray(claim.options) && claim.options.length
    ? claim.options.filter(option => typeof option?.id === 'string' && typeof option.label === 'string').map(option => ({ id: option.id, label: option.label }))
    : Array.isArray(property?.enum) ? property.enum.map((id, index) => ({ id, label: typeof property.enumNames?.[index] === 'string' ? property.enumNames[index] : String(id) })) : [];
  if (!options.length || options.length > 4 || new Set(options.map(option => option.label)).size !== options.length) return undefined;
  const question = intro(claim, `${member} 请求你确认`);
  const choices = [...options.map(option => ({ label: option.label, description: '' })), ...(options.length < 4 ? [{ label: DECLINE_PERMISSION, description: `${member} 这一步不会执行` }] : [])];
  if (choices.length < 2) return undefined;
  return {
    questions: [{ header: '权限确认', question, options: choices, multiSelect: false }],
    interpret: answers => {
      const answer = answers[question], option = options.find(item => item.label === answer);
      return option ? { action: 'accept', content: { option: option.id } } : answer === DECLINE_PERMISSION ? { action: 'decline' } : undefined;
    },
  };
}

function fieldsForm(claim, member) {
  const schema = claim.requested_schema, properties = schema && typeof schema.properties === 'object' ? Object.entries(schema.properties) : [];
  if (properties.length > 3) return undefined;
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []), fields = [], used = new Set();
  for (const [index, [key, property]] of properties.entries()) {
    const field = fieldOf(key, property, required.has(key));
    if (!field) return undefined;
    let question = (index === 0 ? intro(claim, `${member} 需要你填写`) + '\n' : '') + field.text;
    while (used.has(question)) question += ' ';
    used.add(question); fields.push({ ...field, question });
  }
  let last = `提交给 ${member}？`;
  if (!fields.length) last = intro(claim, `${member} 需要你填写`) + '\n' + last;
  const questions = [...fields.map(field => ({ header: field.header, question: field.question, options: field.options, multiSelect: field.multiSelect === true })),
    { header: '提交', question: last, options: [{ label: SUBMIT, description: `把上面填写的内容交给 ${member}` }, { label: DECLINE_FORM, description: `不填写，${member} 会收到“已拒绝”` }], multiSelect: false }];
  return {
    questions,
    interpret: answers => {
      const final = answers[last];
      if (final === DECLINE_FORM) return { action: 'decline' };
      if (final !== SUBMIT) return undefined;
      const content = {};
      for (const field of fields) {
        const value = field.parse(answers[field.question]);
        if (value === undefined) { if (field.required) return undefined; continue; }
        content[field.key] = value;
      }
      return { action: 'accept', content };
    },
  };
}
const FREE = [{ label: EMPTY, description: '这一项不填' }, { label: TYPE, description: '选 Other 后输入内容' }];
function fieldOf(key, property, required) {
  if (!property || typeof property !== 'object') return undefined;
  const title = typeof property.title === 'string' && property.title ? property.title : key;
  const base = { key, required, header: header(title), text: `${title}${typeof property.description === 'string' && property.description ? '：' + property.description : ''}${required ? '（必填）' : ''}` };
  const typed = answer => typeof answer === 'string' && answer !== EMPTY && answer !== TYPE && answer.trim() ? answer : undefined;
  if (property.type === 'boolean') return { ...base, options: [{ label: '是', description: '' }, { label: '否', description: '' }], parse: answer => answer === '是' ? true : answer === '否' ? false : undefined };
  if (property.type === 'string' && Array.isArray(property.enum) && property.enum.every(value => typeof value === 'string')) {
    const labels = property.enum.map((value, index) => typeof property.enumNames?.[index] === 'string' ? property.enumNames[index] : value);
    if (labels.length <= 4 && labels.length >= 1) {
      const options = [...labels.map(label => ({ label, description: '' })), ...(labels.length < 2 ? [{ label: EMPTY, description: '这一项不填' }] : [])];
      return { ...base, options, parse: answer => { const index = labels.indexOf(answer); return index >= 0 ? property.enum[index] : property.enum.includes(answer) ? answer : undefined; } };
    }
    return { ...base, options: FREE, parse: answer => property.enum.includes(typed(answer)) ? typed(answer) : undefined };
  }
  if (property.type === 'array' && property.items?.type === 'string' && Array.isArray(property.items.enum) && property.items.enum.length >= 2 && property.items.enum.length <= 4) {
    const values = property.items.enum, labels = values.map((value, index) => typeof property.items.enumNames?.[index] === 'string' ? property.items.enumNames[index] : value);
    return { ...base, multiSelect: true, options: labels.map(label => ({ label, description: '' })), parse: answer => {
      if (typeof answer !== 'string' || !answer) return undefined;
      const picked = answer.split(', ').map(label => values[labels.indexOf(label)]);
      return picked.every(value => value !== undefined) ? picked : undefined;
    } };
  }
  if (property.type === 'number' || property.type === 'integer') return { ...base, options: FREE, parse: answer => {
    const text = typed(answer), value = text === undefined ? NaN : Number(text.trim());
    return Number.isFinite(value) && (property.type === 'number' || Number.isInteger(value)) ? value : undefined;
  } };
  if (property.type === 'string') return { ...base, options: FREE, parse: typed };
  return undefined;
}
