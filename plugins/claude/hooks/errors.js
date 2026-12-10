
export const MODEL_ERROR_FALLBACK = 'call failed (unmapped nxbridge error); tell user (originating window)';
const refusalOrigins=new WeakMap(),modelRefusals=new WeakSet();

export function bindContextError(error,context){
  if(error?.code==='stale_context'&&error.recoverable===true&&error.uncertain===false)refusalOrigins.set(error,context);
  return error;
}
export function modelMessage(error){
  const context=refusalOrigins.get(error);
  if(context)modelRefusals.add(context);
  return error?.model_message||MODEL_ERROR_FALLBACK;
}
export const hadModelRefusal=context=>modelRefusals.has(context);
export const userMessage=error=>error?.user_text??error?.message??String(error);
export const referenceDeny = reason => `nxref not expanded: ${reason}; fix ref or inline text`;

export function processError(stderr, fallback) {
  let detail;
  for (const line of String(stderr ?? '').trim().split('\n').reverse()) { try { detail = JSON.parse(line); break; } catch {} }
  if (!detail || typeof detail !== 'object') detail = undefined;
  const error=Object.assign(new Error(detail?.message || stderr || fallback), { code: detail?.code, model_message: detail?.model_message, uncertain: detail ? detail.uncertain === true : true, ...(typeof detail?.phase === 'string' ? { phase: detail.phase } : {}), ...(typeof detail?.user_text === 'string' ? { user_text: detail.user_text } : {}), ...(typeof detail?.host === 'string' ? { host: detail.host } : {}) });
  if(error.code==='stale_context'&&detail?.recoverable===true){
    error.recoverable=true;

    error.uncertain=detail.uncertain!==false;
  }
  return error;
}

export function debugLog($, where, error) {
  try { $.ui.log(`nxbridge ${where}: ${error?.code ? error.code + ' ' : ''}${error?.message ?? String(error)}`, { to: 'debug' }); } catch {}
}
