export class BridgeError extends Error {
  constructor(public code: string, message: string) { super(message); this.name = 'BridgeError'; }
}

const repairFields=['repair_command','previous_member','current_member','original_partner'] as const;
export type RepairFields=Partial<Record<typeof repairFields[number],string>>;
export function continuationRepairFields(error:unknown):RepairFields{
  const detail=(error??{}) as Record<string,unknown>;
  return Object.fromEntries(repairFields.flatMap(key=>typeof detail[key]==='string'?[[key,detail[key]]]:[]));
}

export class DeliveryError extends BridgeError {
  constructor(code: string, message: string, public uncertain = false) { super(code, message); }
}


export class RuntimeRecoveryHold extends DeliveryError {
  readonly phase = 'prepare';
}

const pendingSessionObservations=new Set(['history_read_unverified','restart_profile_pending_tail','claude_session_unverified']);

export function sessionObservationPending(code:string|undefined):boolean{return pendingSessionObservations.has(code??'');}

type ZodIssueLike={code?:unknown;path?:readonly unknown[];message?:unknown;values?:readonly unknown[];keys?:readonly unknown[];origin?:unknown;minimum?:unknown;maximum?:unknown};

function zodIssueZh(issue:ZodIssueLike):string{
  const message=typeof issue.message==='string'?issue.message.replace(/\s+/g,' ').trim():'';
  if(/[\u4e00-\u9fff]/.test(message))return message.replace(/[。.]+$/,'');
  const limit=(value:unknown)=>typeof value==='number'||typeof value==='bigint'?String(value):undefined;
  switch(issue.code){
    case 'invalid_type':return /received undefined/.test(message)?'必须填写':'类型不对';
    case 'too_small':{const min=limit(issue.minimum);return issue.origin==='string'?(min==='1'?'不能为空':`至少 ${min??''} 个字符`):issue.origin==='array'||issue.origin==='set'?`至少 ${min??''} 项`:min?`不能小于 ${min}`:'太小';}
    case 'too_big':{const max=limit(issue.maximum);return issue.origin==='string'?`最多 ${max??''} 个字符`:issue.origin==='array'||issue.origin==='set'?`最多 ${max??''} 项`:max?`不能大于 ${max}`:'太大';}
    case 'invalid_format':case 'invalid_string':return '格式不对';
    case 'unrecognized_keys':return `不认识的参数 ${(issue.keys??[]).map(String).join('、')}`.trim();
    default:return '值无效';
  }
}
function formatZodIssues(issues:readonly ZodIssueLike[]):string{
  const first=issues[0];
  if(!first)return '参数无效。';
  const field=Array.isArray(first.path)&&first.path.length?`${first.path.join('.')} `:'';
  if(Array.isArray(first.values)&&first.values.length){
    const allowed=first.values.map(value=>String(value)).join(' / ');
    return `参数无效：${field}只能是 ${allowed}。`;
  }
  return `参数无效：${field}${zodIssueZh(first)}。`;
}

export function describeError(error: unknown): string {
  const issues=(error as {issues?:unknown}|null)?.issues;
  if(Array.isArray(issues))return formatZodIssues(issues);
  return error instanceof Error ? error.message : String(error);
}
