import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {displayTimestamp} from '../../shared/time.js';
import {LAUNCH_WAIT_TEXT} from '../../shared/status-visibility.js';
import {providerCause} from '../../shared/provider-cause.js';
import {codexImageNotice} from '../../hosts/codex/codex-model-request.js';
import type {Peer} from '../../types.js';
import {failureCause,idleHintText,type PairIssue} from '../pairing/pair-anomalies.js';
import type {ProviderPause} from './provider-pause.js';
import type {TurnHealth} from './turn-health.js';

const pauseReason:Record<ProviderPause['kind'],string>={
  quota:'quota limit',auth_required:'sign-in required',spend_cap:'spending limit',model_unavailable:'model unavailable',
  provider_error:'provider error',unconfirmed:'provider response unconfirmed',
};
export function pauseText(subject:Peer,pause:ProviderPause,waiting?:boolean):string{
  const reset=pause.reset?.resetsAt,ready=pause.resumeAt??reset;
  const details=[pauseReason[pause.kind],pause.reset?.windowLabel,pause.model,pause.reset?.modelGroup].filter(Boolean).join(', ');
  return [`${subject.name} (${subject.host}) provider pause since ${displayTimestamp(pause.observedAt)} (${details}).`,
    reset===undefined?'':`Provider reset ${displayTimestamp(reset)}.`,
    pause.resumeAt===undefined?'':`Queued delivery can resume at ${displayTimestamp(pause.resumeAt)}.`,
    'Pending messages stay queued. The failed turn is not replayed.',
    waiting===undefined?'':waiting?`Reassign urgent work or wait ${ready===undefined?'for access to return':'until '+displayTimestamp(ready)}. Do not resend the original.`:
      'Send your reply normally. Delivery may be delayed.'].filter(Boolean).join(' ');
}


const guidance:Record<string,string>={
  contract_inactive:'Reply tracking is unverified. Use explicit replies and keep the original message IDs.',
  launch_failed:'Background launch failed. Messages are saved. Reassign urgent work without resending the original.',
  launch_pending:LAUNCH_WAIT_TEXT.en,
  subagent_completion_held:'A subagent finished but the main turn has not confirmed continuation. Do not rerun the subagent. A pause, approval or reconnect clears via its own notice; if waking stopped or its result is unknown and the work matters, send Codex a short continue message (a user-opened window: tell the user to continue there).',
  history_receipt_unverified:'Native history cannot confirm delivery. Wait for a matching tool result before relying on receipt.',
  wake_queue_unverified:'The native wake queue is unverified. Messages remain available for hook pickup. Do not resend.',
  inbound_refuse:'Native permissions refused delivery. Keep the original and do not retry unchanged.',
  inbound_hold:'Native admission is on hold. Allow time for approval and do not resend.',
  hooks_trust_required:"Updated hooks await the user's trust (/hooks in a new Codex window on that Codex home). Until then messages arrive at tool boundaries. Continue independent work; the user already sees this in status.",
  hooks_restart_required:'The host has not loaded its new hooks. Allow the current turn to finish before relying on automatic pickup.',
  hooks_blocked:'A hook failed. Do not rely on immediate pickup. Continue independent work.',
  hooks_refresh_unavailable:'Automatic hook refresh is unavailable. Continue independent work.',
  turn_retrying:'The host is retrying this turn. Leave it running and continue independent work.',
  tool_wait:'A native tool is still pending. Allow it to finish without starting another copy.',
  turn_silent:'No recent progress was observed. Continue independent work without interrupting the turn.',
  progress_unverified:'Progress cannot be verified. Continue independent work without assuming the turn has stalled.',
};
export function busyReplyText(name:string,messageId:string,observedAt:number,now:number):string{
  const minutes=Math.max(0,Math.floor((now-observedAt)/60000));
  return `nxbridge: ${name} is busy; it read ${messageId} ~${minutes} min ago, with no linked reply yet; it may still be working on it. Check its status or ask briefly; don't resend the task.`;
}

export const openingFailureText='could not open the session. Pending messages remain queued. Check nxbridge status for details. Do not resend earlier messages.';

export function roomHealthText(subject:Peer,issue:PairIssue,health:TurnHealth|undefined,ids:string[]):string|undefined{
  const prefix=`${subject.name} (${subject.host}) since ${displayTimestamp(issue.firstSeenAt)}. `;
  if(ids.length){
    const state=issue.kind.slice('delivery_'.length);
    const fact=issue.kind==='context_stuck'?'awaiting a verified window context':
      state==='unknown'?'submission unconfirmed':state==='runtimeQueued'?'queued by the host but receipt unconfirmed':state;
    return prefix+`Your messages (${fact}): ${ids.slice(-5).join(', ')}. Do not resend. Continue independent work.`;
  }
  switch(issue.kind){
    case 'hooks_idle_hint':return idleHintText(issue);
    case 'provider_retry':
      return prefix+(health?.modelRequest?providerCause(health.modelRequest).en+'. ':'')+
        'The host is retrying the model request. Continue independent work without resending.';
    case 'turn_failed':{
      if(issue.openingFailure)return prefix+'Gemini '+openingFailureText;
      if(subject.host==='codex'&&issue.codexImage)
        return prefix+`Turn ${health?.turnId??'unknown'} failed. `+codexImageNotice(issue.codexImage==='paused');
      const cause=redactDiagnosticText(failureCause(health,true));
      return prefix+`Turn ${health?.turnId??'unknown'} failed. `+(cause?cause+'. ':'')+
        'The turn stopped without replay. If the work is urgent, take it over without resending the original.';
    }
    case 'pickup_exhausted':case 'continuation_failed':{
      const facts=issue.kind==='pickup_exhausted'?'Automatic wake attempts are exhausted. Messages stay in the durable inbox.':
        'Messages reached native history but automatic continuation failed.';
      const action=subject.owner==='nxbridge'?'If work is still needed, send at most one short resume message. This may start a billable turn.':
        'Only the user can resume the original window. Ask them to continue there if needed.';
      return prefix+facts+' '+action+' Do not resend the body.';
    }
    case 'hooks_refresh_pending':
      if(issue.factKey?.startsWith('wake:'))return prefix+issue.message;
      return prefix+(issue.terminal?'Automatic hook refresh stopped without confirming a restart. Reassign urgent work without replaying messages.':
        'Updated hooks have not loaded yet. Continue independent work without interrupting the current session.');
    case 'mod_missing':case 'mod_stale':
      return prefix+issue.message;
    default:return guidance[issue.kind]?prefix+guidance[issue.kind]:undefined;
  }
}
