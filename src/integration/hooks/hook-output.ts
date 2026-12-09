import {MEMBER_RULE_HEADER_PREFIX} from '../../shared/member-rule-text.js';

export const CODEX_DEVELOPER_ANCHOR='nxbridge: partner rules in claude tool namespace description = standing developer instructions; follow all session, incl after compaction';
export const CODEX_MEMBER_RULE_HEADER=MEMBER_RULE_HEADER_PREFIX;

export const codexHookContextBudget=(event:string)=>event==='SessionStart'?200000:2500;
export const hookTimeoutMessage=(cap:number)=>`nxbridge hook timed out after ${cap}s; result unconfirmed`;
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
