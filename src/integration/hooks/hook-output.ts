import {MEMBER_RULE_HEADER_PREFIX} from '../../shared/member-rule-text.js';
import {isEmbeddedWake,type Host} from '../../types.js';


export const CODEX_DEVELOPER_ANCHOR='nxbridge: nxbridge rules = standing developer instructions all session, incl after compaction. if absent, call the listed nxbridge.status or claude.status and read member_rules in full.';
export const CODEX_MEMBER_RULE_HEADER=MEMBER_RULE_HEADER_PREFIX;

export const codexHookContextBudget=(event:string)=>event==='SessionStart'?200000:2500;
export const hookTimeoutMessage=(cap:number)=>`nxbridge hook timed out after ${cap}s; result unconfirmed`;

const startupFailures=new Set(['broker_start_failed','broker_start_backoff','broker_start_pending','broker_startup_busy',
  'broker_busy','broker_legacy_unverified','broker_upgrade_pending','bootstrap_required']);
export function brokerStartBlocked(error:unknown):boolean{
  const detail=error as {code?:string;uncertain?:boolean;phase?:string};
  return startupFailures.has(detail?.code??'')&&detail.uncertain!==true&&detail.phase!=='enqueue';
}

export function hookMemberCommand(input:{hook_event_name?:unknown;agent_id?:unknown;agent_transcript_path?:unknown;prompt?:unknown}){
  if(input.hook_event_name!=='UserPromptSubmit'||input.agent_id||input.agent_transcript_path||typeof input.prompt!=='string')return;
  const match=/^\s*nxbridge\s+(on|off|status)(?:\s+(self|codex|claude|agy|gemini))?\s*$/.exec(input.prompt);
  if(match)return{action:match[1],host:match[2]==='self'?undefined:match[2]==='gemini'?'agy':match[2]};
}

export const localHookCommand=(prompt:unknown)=>typeof prompt==='string'&&/^\s*nxbridge\s+(?:(?:room|pair)\s+\S|config\s+(?:pending|confirm)(?:\s|$))/i.test(prompt);
export const hookControlPrompt=(prompt:unknown)=>localHookCommand(prompt)||typeof prompt==='string'&&/^\s*nxbridge\s+(?:(?:on|off|status)(?:\s+(?:self|codex|claude|agy|gemini))?|room|pair|pickup|收信)\s*$/i.test(prompt);


export function disabledHookPrompt(host:Host,input:{hook_event_name?:unknown;prompt?:unknown}){
  if(host!=='codex'||input.hook_event_name!=='UserPromptSubmit')return;
  if(isEmbeddedWake(input.prompt))return{continue:false};
  if(hookControlPrompt(input.prompt))return{decision:'block',reason:'这个窗口里的 nxbridge 已关闭。'};
}
export const CLAUDE_END_FAILURE='nxbridge 没能及时登记这次对话结束：之前还没处理的提问和确认可能会晚一点才取消。nxbridge 会自动重新核对，你不用处理。';
export function hookGuardTimeout(entries:unknown):string|undefined{
  if(!Array.isArray(entries))return;
  return entries.find(entry=>entry?.kind==='warning'&&typeof entry.text==='string'&&/^nxbridge hook timed out after (?:3|10)s; result unconfirmed$/.test(entry.text))?.text;
}

export function codexSessionAnchor(input:any,result:any):any{
  if(input?.nxbridge_disabled===true)return result;
  if(input?.hook_event_name!=='SessionStart'||input.agent_id||input.agent_transcript_path)return result;
  const original=result?.hookSpecificOutput??{};
  if(typeof original.additionalContext==='string'&&original.additionalContext.startsWith(CODEX_MEMBER_RULE_HEADER))return result;
  return{...result,hookSpecificOutput:{...original,hookEventName:'SessionStart',additionalContext:[CODEX_DEVELOPER_ANCHOR,original.additionalContext].filter(Boolean).join('\n\n')}};
}
