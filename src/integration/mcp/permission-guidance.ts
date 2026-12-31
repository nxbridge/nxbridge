import type { Endpoint, NativeInbound, Peer, PermissionClass } from '../../types.js';

export interface PermissionGuidance {
  state:'class_mismatch'|'sender_unknown'|'held'|'refused';
  sender_class:PermissionClass;receiver_class:PermissionClass;receiver_host:'claude';
  sender_member_id:string;sender_session_id:string|null;sender_host:Peer['host'];
  policy_source?:NativeInbound['source'];
  receiver_member_id:string;receiver_session_id:string|null;message:string;
}

const launchReasons={
  unverified_at_reservation:'预约创建后台时，未能确认 Claude 发起窗口已全部放行。计划模式或单次 Bash 放行都不足以授予完全访问。',
  unverified_at_launch:'启动前未能再次确认 Claude 发起窗口在原会话中仍为全部放行。',
  permission_changed:'Claude 发起窗口在预约创建后台和实际启动时的权限不一致。',
};


export function permissionFacts(peer:Peer,endpoint?:Endpoint){
  if(peer.host==='codex'){
    const observation=endpoint?.codexPermissionObservation,reason=peer.sessionId&&peer.codexLaunchRestriction;
    return {class:peer.permission,...endpoint?.codexPermission,
      ...(observation?{source:observation.source,observed_at:observation.observedAt}:{}),
      ...(reason?{launch_restriction:{reason,message:launchReasons[reason]+' 本次创建采用工作区写入和自动审查。'}}:{})};
  }
  return {class:peer.permission,...(endpoint?.nativePermission?.mode?{mode:endpoint.nativePermission.mode}:{}),
    ...(endpoint?.nativeDecision?{bash_decision:endpoint.nativeDecision.bash,decision_rule:endpoint.nativeDecision.rule}:{}),
    ...(endpoint?.nativeInbound?{inbound_policy:endpoint.nativeInbound.policy,inbound_source:endpoint.nativeInbound.source}:{})};
}


export function permissionGuidance(sender:Peer,receiver:Peer,endpoint?:Endpoint):PermissionGuidance|undefined{
  if(receiver.host!=='claude')return;
  const policy=endpoint?.nativeInbound?.policy,receiverClass=endpoint?.nativePermission?.permission??endpoint?.nativeInbound?.permission??receiver.permission,senderClass=sender.permission;
  if(policy==='accept')return;
  const state=policy==='hold'?'held':policy==='refuse'?'refused':senderClass==='unknown'&&receiverClass==='bypass'?'sender_unknown':senderClass!=='unknown'&&receiverClass!=='unknown'&&senderClass!==receiverClass?'class_mismatch':undefined;
  if(!state)return;
  const target=`Claude ${receiver.name} (session ${receiver.sessionId??'not started'})`,source=endpoint?.nativeInbound?.source;
  const originator=`${sender.name} (${sender.host})`;
  const origin=source==='policy'?' Managed policy takes precedence over launch flags; only the user/admin may change it.':source==='project'||source==='local'?' Repository settings tighten launch/user policy; the user may remove that setting or choose native --setting-sources.':source==='invalid'?' An unrecognized native setting forces hold; fix that value.':'';
  const message=state==='held'?`${target} has crossSessionInbound=hold; incoming partner messages stay in native hold until the user changes that policy.`:
    state==='refused'?`${target} has crossSessionInbound=refuse; native rejects inbound messages. Saved is not delivered; user may change that setting in the original Claude window.`:
    state==='sender_unknown'?`Approval class for ${originator} is not yet verified; from-mode stays omitted. ${target} is bypass-class and may hold it. Check the sender's current native permission evidence; do not infer its class from a requested launch mode.`:
    `${originator} is ${senderClass}, ${target} is ${receiverClass}; native default inbound policy holds cross-class messages. User may handle the native inbound dialog there, change Claude mode with Shift+Tab, or deliberately adjust crossSessionInbound in /config. Permission rules for tools do not release inbound hold.`;
  return{state,sender_class:senderClass,receiver_class:receiverClass,sender_member_id:sender.id,sender_session_id:sender.sessionId,sender_host:sender.host,
    receiver_host:'claude',receiver_member_id:receiver.id,receiver_session_id:receiver.sessionId,...(source?{policy_source:source}:{}),message:message+origin+' Never auto-approve or replay an unconfirmed message.'};
}
