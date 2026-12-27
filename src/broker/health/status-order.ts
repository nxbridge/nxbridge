import {statusBarMore,statusNamesMember,type StatusBarLines,type StatusProblem} from '../../integration/room-copy.js';
import {statusAge,visibleStatusProblems} from '../../shared/status-visibility.js';
import {statusMemberName} from '../../shared/host-metadata.js';
import {hostLabel,type Peer} from '../../types.js';
import type {CarrierStatus} from './status-carrier.js';


const order=[
  'needs_human','inbound_held','login','denied','pair_paused','room_paused','waiting_native_input',
  'native_context_changed','daemon_offline','waiting_context','session_conflict','legacy_takeover_unverified',
  'restart_profile_unverified','restart_incomplete','codex_identity_conflict','hooks_trust_required','hooks_restart_required',
  'mod_action','claude_context_hold','class_mismatch','inbound_refused','permission_change','blocked_terminal_wake',
  'continuation','pair_lost','window_closed','disabled','mode_blocked','completion_limited','config_error','runtime_duplicates',
  'launch_failure','replacement_blocked','runtime_blocked','upgrade_blocked','detached_permission_hold',
  'takeover_wait','turn_failed','mod_failed','history_recovery','retirements',
  'expired','ai_recovery','network_retrying','provider_retry','waiting_tool','silent','progress_unobserved',
  'hooks_refresh_pending','mod_stale','mcp_cleanup','sender_unknown','claude_auto_mode','managed_recovery','hosting',
  'held_unsent','context_changing','waiting_native_interaction','runtime_incident','member_offline',
  'tier_notice','profile_warning','profile_warnings','profile_pending','profile_unknown','AGY_PROFILE_UNKNOWN',
  'replacement','startup','completion_pending','child_completion','broker_upgrade_pending','agy_plugin_sync_pending',
  'formation','launch_pending','agy_enrollment',
];
const rank=new Map(order.map((code,index)=>[code,index]));
const custody=['session_conflict','legacy_takeover_unverified','daemon_offline','window_closed','member_offline'];
const tiedToWindow=new Set([...custody,'needs_human','inbound_held','tier_notice','profile_pending',
  'profile_failed','profile_warning','profile_unknown','AGY_PROFILE_UNKNOWN','waiting_native_input']);
export interface StatusSubject {member_id:string;name:string;host:Peer['host'];enabled?:boolean;owner?:string;label?:string;carrier_exit?:CarrierStatus;takeover_wait?:{reason:string}}
export interface StatusGroup {id:string;kind?:'room'|'pair';paused:boolean}

export function statusReason(problem:StatusProblem){
  switch(problem.code){
    case 'background_login_required':return 'login';
    case 'claude_mod_reload_pending':case 'mod_missing':case 'claude_mod_restart':return 'mod_stale';
    case 'continuation_pair_conflict':case 'lineage_choice':return 'continuation';
    case 'mcp_cleanup_incomplete':return 'mcp_cleanup';
    default:return problem.code??'';
  }
}

function compare(a:StatusProblem,b:StatusProblem){
  const ranking=(problem:StatusProblem)=>{
    const reason=statusReason(problem);
    if(problem.owner==='user'&&reason==='mod_stale')return 'mod_action';

    return reason==='profile_failed'?'profile_warning':reason;
  };
  const left=ranking(a),right=ranking(b);
  return Number(!!a.quiet)-Number(!!b.quiet)||Number(b.owner==='user')-Number(a.owner==='user')||
    (rank.get(left)??order.length)-(rank.get(right)??order.length)||
    (left&&left===right?(a.member_id??'').localeCompare(b.member_id??''):0);
}

function closedText(member:StatusSubject,exit:CarrierStatus,room:StatusGroup,now:number,actionable:boolean){
  const name=hostLabel(member.host)+'「'+member.name+'」',age=now-exit.at;
  const leave=room.kind==='pair'?'nxbridge unpair --member '+member.member_id:
    'nxbridge room leave --room '+room.id+' --member '+member.member_id;
  const pending=exit.pending?'还有 '+exit.pending+' 条消息没送到':'还有任务待处理';
  if(!actionable)return{zh:name+' 的窗口已经关闭，'+pending+'。重新连接后继续处理。',
    en:'Window closed. Work is kept until the session reconnects.'};
  const resume=exit.resume?'要继续用它，在项目目录运行 '+exit.resume+' 打开原对话，消息会自动送达。':'';
  return{zh:name+' 的窗口已经关了'+(age>=60000?' '+statusAge(age).zh:'')+'，'+pending+'。'+resume+
      '不再需要的话，运行 '+leave+(room.kind==='pair'?' 解除配对':' 让它退出房间')+'（没送到的消息作废，聊天记录保留）。',
    en:'Window closed with pending work. '+(exit.resume?'Resume with '+exit.resume+'. ':'')+'To discard unsent messages and keep history, run '+leave+'.'};
}


export type StatusSource=StatusProblem&{handoff?:boolean};
export function orderedProblems(rows:readonly StatusSource[],members:readonly StatusSubject[]=[],room?:StatusGroup|null,now=Date.now()){
  const selected=new Map<string,StatusSource>();
  const byId=new Map(members.map(member=>[member.member_id,member]));
  const causes=new Map<string,string>();
  const reason=(row:StatusSource)=>row.code==='takeover_wait'&&row.member_id&&byId.get(row.member_id)?.takeover_wait?.reason==='legacy'?
    'legacy_takeover_unverified':statusReason(row);
  for(const row of rows){
    const code=reason(row),id=row.member_id;
    if(id&&custody.includes(code)){
      const previous=causes.get(id);
      if(!previous||custody.indexOf(code)<custody.indexOf(previous))causes.set(id,code);
    }

    const key=JSON.stringify([id,code||row.zh,id?undefined:row.zh]);
    const current=selected.get(key);
    if(!current||current.handoff&&!row.handoff||!!current.handoff===!!row.handoff&&
      (code==='expired'||code==='sender_unknown'?(row.since??Infinity)<(current.since??Infinity):(row.since??-1)>(current.since??-1)))selected.set(key,row);
  }
  const emitted=new Set<string>();
  return [...selected.values()].sort(compare).flatMap(source=>{
    const {handoff,...facts}=source,row=handoff?facts:source;
    const id=row.member_id,code=reason(row);
    if(!id)return[row];
    const member=byId.get(id),exit=member?.carrier_exit;
    if((handoff||custody.includes(code))&&(exit&&!exit.work||causes.has(id)&&causes.get(id)!==code))return[];
    if(!row.quiet&&(handoff||exit?.work&&tiedToWindow.has(code))){
      if(emitted.has(id))return[];
      emitted.add(id);
      if(room&&member&&exit?.work&&tiedToWindow.has(code)&&code!=='session_conflict')return[{...row,...closedText(member,exit,room,now,row.owner==='user')}];
    }
    return[row];
  });
}

export function statusBar(problems:readonly StatusProblem[],members:readonly StatusSubject[],selfId?:string):StatusBarLines{

  const shown=visibleStatusProblems(problems).filter(row=>row.code!=='takeover_wait'||
    !members.some(m=>m.member_id===row.member_id&&m.enabled===false&&m.takeover_wait?.reason!=='asserted'));
  const lines:StatusBarLines={};
  for(const owner of ['user','auto'] as const){
    const group=shown.filter(problem=>problem.owner===owner||owner==='auto'&&problem.owner==='ai'),p=group[0];
    if(!p)continue;
    const member=p.member_id&&members.find(value=>value.member_id===p.member_id);
    const text=member&&member.member_id!==selfId&&!statusNamesMember(p.zh,member)?statusMemberName(member)+'：'+p.zh:p.zh;
    const more=owner==='user'?shown.length-1:group.length-1;
    lines[owner==='user'?'user':'info']=text+(more?statusBarMore(more):'');
  }
  return lines;
}
