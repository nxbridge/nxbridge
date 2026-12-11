import path from 'node:path';
import { brokerCall } from '../../ipc/ipc.js';
import {delay,displayTimestamp} from '../../shared/time.js';
import {describeError} from '../../shared/errors.js';
import {providerStatusCause} from '../../hosts/codex/codex-model-request.js';
import {memberDisplayName} from '../../shared/host-metadata.js';
import {hostLabel,type DeliveryState,type Host,type Message,type Peer} from '../../types.js';
import type { PartnerQuestion } from './questions.js';
import {completionGuardText} from '../../broker/turn-end-text.js';
import {formatGlobalRoomRows,formatRoomStatus,launchFailureText,memberIsForeground,memberOpenCommand,memberRecoveryHostingLines,recoveryOwnsLaunchStep,roomMemberIds} from '../room-copy.js';
import {formationStatusProblem} from '../room-formation-view.js';
import {configHomeKey,configHookTrustMessage,hookRefreshIssueMessage,hookRefreshUnavailableMessage,hookRefreshUnavailableReason,mcpCleanupMessage,isStaleUserWindows,restartPauseText,staleUserWindowsMessage,userWindowReloadText} from '../../hosts/codex/codex-hook-text.js';
export {restartPauseText} from '../../hosts/codex/codex-hook-text.js';


function globalMemberTag(peers:readonly Peer[],peerId:string):string{
  const peer=peers.find(item=>item.id===peerId);
  if(!peer)return peerId;
  const label=peer.host?memberDisplayName(peer):peer.name;
  const dir=peer.cwd?path.basename(peer.cwd.replaceAll('\\','/').replace(/\/+$/,'')):undefined;
  const duplicate=peers.filter(item=>item.host===peer.host&&(item.host?memberDisplayName(item):item.name)===label).length>1;
  const suffix=[dir,peer.id.slice(0,8)].filter(Boolean).join(' · ');
  return dir||duplicate?`${label}（${suffix}）`:label;
}

function hookNotices(issues:any[]|undefined,name:(peerId:string)=>string|undefined):string[]{
  const seen=new Set<string>(),lines:string[]=[];
  for(const issue of issues??[]){
    if(issue?.code==='claude_mod_restart'&&issue.human_message){
      lines.push(issue.human_message);continue;
    }
    if(issue?.scope==='config'&&issue.code==='hooks_trust_required'&&issue.config_home){
      if(seen.has('config:'+configHomeKey(issue.config_home)))continue;seen.add('config:'+configHomeKey(issue.config_home));

      const grouped=(issues??[]).some(other=>isStaleUserWindows(other)&&configHomeKey(other.config_home)===configHomeKey(issue.config_home));
      lines.push([configHookTrustMessage(issue.config_home,true),grouped?undefined:userWindowReloadText(issue.user_windows??[])].filter(Boolean).join('\n'));
    }else if(isStaleUserWindows(issue)){
      if(seen.has('windows:'+configHomeKey(issue.config_home)))continue;seen.add('windows:'+configHomeKey(issue.config_home));
      lines.push(staleUserWindowsMessage(issue.config_home,issue.trust??'unknown',issue.user_windows,true));
    }else if(issue?.scope==='config'&&issue.code==='hooks_refresh_unavailable'&&issue.file){
      if(seen.has('unavailable:'+issue.file))continue;seen.add('unavailable:'+issue.file);
      lines.push(hookRefreshUnavailableMessage(hookRefreshUnavailableReason(issue.reason),issue.file,true,issue.archive_key));
    }else if(issue?.code==='mcp_cleanup_incomplete'&&issue.peerId&&Array.isArray(issue.processes)&&issue.processes.length){
      if(seen.has('mcp:'+issue.peerId))continue;seen.add('mcp:'+issue.peerId);
      const label=name(issue.peerId);
      lines.push((label?`后台 Codex「${label}」：`:'')+mcpCleanupMessage(issue.processes,true));
    }else if(issue?.code==='hooks_refresh_pending'&&issue.peerId){
      if(seen.has('refresh:'+issue.peerId))continue;seen.add('refresh:'+issue.peerId);
      const label=name(issue.peerId);
      lines.push((label?`后台 Codex「${label}」：`:'')+hookRefreshIssueMessage(issue,true));
    }
  }
  return lines.map(terminalText);
}

export const DELIVERY_LABELS:Record<DeliveryState,string>={accepted:'已持久化',sending:'正在提交',runtimeQueued:'运行时已接受',held:'等待人工放行',contextObserved:'已观察到上下文记录',responded:'已有明确关联回复',refused:'已拒收',expired:'已过期',unknown:'接受情况待核对'};

export const terminalText=(value:string)=>value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));

export function formatMessage(message:Message,peers:Peer[]):string{
  const name=(id:string)=>terminalText(peers.find(p=>p.id===id)?.name??id);
  return `[${displayTimestamp(message.createdAt)}] ${name(message.from)} → ${name(message.to)} · ${DELIVERY_LABELS[message.state]}\n消息 ${message.id}${message.inReplyTo?' · 回复 '+message.inReplyTo:''}${message.via?' · 经 '+terminalText(message.via):''}\n${terminalText(message.body)}\n${message.evidence?'证据：'+terminalText(message.evidence)+'\n':''}${message.error?'待处理：'+terminalText(message.error)+'\n':''}`;
}
export function formatQuestion(q:PartnerQuestion):string{
  return terminalText(`问题 ${q.id} · ${q.status}${q.status==='pending'?' · 等待搭档':''}\n截止 ${displayTimestamp(q.expiresAt)}\n${q.items.map(item=>`${item.id} ${item.header}：${item.question}${item.multiSelect?'（多选）':''}\n${(item.options??[]).map(option=>`- ${option.label}：${option.description}${option.preview?'\n'+option.preview:''}`).join('\n')}`).join('\n')}\n${q.status==='timed_out'?'搭档未答复。可自行决定改问用户或重新提问。\n':''}${q.answers?'答案：'+JSON.stringify(q.answers)+'\n来源：'+JSON.stringify(q.source)+'\n理由：'+q.rationale+'\n':''}`);
}


const lossReason=(reason:string)=>({broker_shutdown:'后台服务被关停',identity_mismatch:'会话身份与记录不符',window_exit:'对方窗口已退出',external_release:'后台进程被回收',session_deleted:'原搭档的会话记录已被删除'} as Record<string,string>)[reason]??'原因未知';
const lossTime=(at:number)=>new Date(at).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'});

const lossRestore=(loss:any)=>loss.reason==='session_deleted'?(loss.restore_state==='resumable'?'原会话的记录已经找回，可以恢复：'+loss.restore_command+'\n':'原会话的记录已不在，找回之前无法恢复。')+(loss.replacement?.state==='uncertain'?'自动新建搭档的结果不明（'+loss.replacement.error+'）：等新会话向 nxbridge 登记、确认身份后再继续，期间不会再自动新建第二个。':loss.replacement?.state==='failed'&&loss.replacement.terminal?'自动新建搭档多次没有成功（'+loss.replacement.error+'），已停止自动重试。':loss.replacement?.state==='failed'?'自动新建搭档没有成功（'+loss.replacement.error+'），'+lossTime(loss.replacement.next_at)+' 会再试一次。':loss.replacement_suppressed?'已按你的选择，不自动新建搭档。':'')+(loss.held_message_ids?.length?'原搭档留下 '+loss.held_message_ids.length+' 条还没送达的消息，已保留，可以让 AI 查看。':'')+'需要新搭档时，让 AI 打开搭档选择即可。':loss.restore_state==='gone'?'原会话已不存在，无法恢复。':(loss.restore_state==='resumable'?'可以恢复：':'可尝试恢复：')+loss.restore_command;

export function providerStatusText(health:any):string|undefined{
  const cause=providerStatusCause(health);
  if(!cause)return;
  if(cause.failed&&health.state==='failed')return `这一轮执行失败：${cause.zh}`;
  const r=health.modelRequest;
  const at=new Date(r.at).toLocaleTimeString('zh-CN',{hour12:false,hour:'2-digit',minute:'2-digit'}),next=r.kind==='auth'?'需要你检查 Codex 的登录或密钥':'等服务恢复，或到供应商那边查看';
  return cause.failed?`这一轮已停止：${cause.zh}，最近一次 ${at}；${next}`:`在等模型服务：${cause.zh}，正在自动重试，最近一次 ${at}；${next}`;
}

export const PROFILE_SOURCE_LABELS:Record<string,string>={recommended:'nxbridge 推荐',config:'nxbridge 配置',explicit:'此搭档单独指定',host:'宿主自己定的',frozen:'冻结'};
const profileText=(p:{model?:string;effort?:string|number;serviceTier?:string|null}|undefined)=>[p?.model!==undefined?'模型 '+p.model:'',p?.effort!==undefined?'推理强度 '+p.effort:'',p?.serviceTier!==undefined?'服务档位 '+(p.serviceTier??'未指定'):''].filter(Boolean).join('，');
const profileSourceText=(p:any)=>{const view=p.partner_profile;if(view?.delivery_held||!['applied','host'].includes(view?.status))return'';const tags=PROFILE_SOURCE_LABELS;const labels=[['model','模型'],['effort','强度'],['serviceTier','档位']].flatMap(([key,label])=>(key!=='serviceTier'||!view.tier_notice)&&view.effective?.[key!]!==undefined&&tags[view.sources?.[key!]]?[label+'来自'+tags[view.sources[key!]]]:[]);return labels.length?'（'+labels.join('，')+'）':'';};


function completionGuardNotices(members:any[]):string[]{
  const seen=new Set<string>(),lines:string[]=[];
  for(const member of members){
    const view=member?.completion_guard;if(!view||typeof view!=='object')continue;
    const key=view.background_id+'>'+view.foreground_id;if(seen.has(key))continue;seen.add(key);
    if(view.state==='completed'&&view.reason==='reported')continue;
    const host=view.background_host??members.find(m=>m?.id===view.background_id)?.host;
    const text=typeof view.user_text==='string'&&view.user_text.trim()?view.user_text.trim():completionGuardText({...view,...(host==='claude'||host==='codex'?{background_host:host}:{})});
    if(text)lines.push(text);
  }
  return lines;
}
function restartPauseNotice(member:any):string[]{
  return member?.state==='paused'&&(member.pause_reason??member.pauseReason)==='restart_incomplete'?[restartPauseText(member.pause_detail)]:[];
}

function profileNotice(member:any):string[]{
  const view=member?.partner_profile,wanted=profileText(view?.requested),who='后台 '+hostLabel(member?.host);
  if(view?.tier_notice&&!view.delivery_held)return[view.tier_notice.message];
  if(!view||!wanted||!view.delivery_held&&view.status!=='failed'||!['pending','failed','applied'].includes(view.status))return[];
  const reason=String(view.error?.message??'原因未知').trim().replace(/[。.]+$/,'');
  if(view.status==='pending')return[`${who}正在换成并核对${wanted}，完成之前新消息先不发给它；一直停在这里时：nxbridge partner-profile ${member.host} --reset`];
  if(view.status==='applied')return[`${who}正在重新核对${wanted}是否仍然生效，核对完之前新消息先不发给它；一直停在这里时：nxbridge partner-profile ${member.host} --reset`];
  return[view.delivery_held?`${who}换成${wanted}的结果不明，或者实际设置和指定的不一致：${reason}。新消息先不发给它；放弃这次修改：nxbridge partner-profile ${member.host} --reset`:`${who}没能换成${wanted}：${reason}。它继续用原来的设置。`];
}

const UNRETRYABLE_LAUNCH=new Set(['claude_release_unresolved']);


function permissionChangeNotice(member:any):string[]{
  const change=member?.permission_change,text=change?.status_text;
  if(!text)return[];
  if(change.state==='restoring'&&member?.hosting?.held_unsent&&member.hosting.delivery_hold?.code==='permission_restore_unverified')return[];
  return[text];
}
export function formatStatus(status:any,options:{showTarget?:boolean;perspective?:'window'|'global'}={}):string{

  if(status?.room?.kind==='room'&&Array.isArray(status.members))return terminalText(formatRoomStatus(status));
  const enrollment=status.agy_enrollment??status.self?.agy_enrollment;
  const formation=formationStatusProblem(status.formation_plan??status.self?.formation_plan,enrollment);
  const formationLine=formation&&!formation.quiet?formation.zh:undefined;
  const global=options.perspective==='global';
  const labels:Record<string,string>={ready:'就绪',busy:'工作中',needsHuman:'等待用户',offline:'离线',unknown:'未知',paused:'已暂停',starting:'启动中'};
  const health=(p:any)=>providerStatusText(p.health)?` · ${providerStatusText(p.health)}`:p.health?.state==='networkRetrying'?` · 网络重连中${p.health.retry?.attempt!==undefined?`，第 ${p.health.retry.attempt}/${p.health.retry.max} 次`:''}，从 ${new Date(p.health.retry.since).toLocaleString('zh-CN',{hour12:false})} 开始`:p.health?.state==='silent'?(p.health.progressEvidence===false?' · 进度暂时无法观测（读不到最新一步，不代表卡住）':` · 已 ${Math.floor((Date.now()-p.health.lastProgressAt)/60000)} 分钟未见进展，原因未知`):p.health?.state==='waitingTool'?' · 正在等待工具或命令执行完成':p.health?.state==='failed'?` · 这一轮执行失败：${p.health.error??'原因未知'}`:'';

  const historyRecovery=(p:any)=>{const r=p?.hosting?.history_recovery;return Number.isSafeInteger(r?.fragments)&&r.fragments>0
    ?[`后台 ${hostLabel(p.host)} 的会话记录里${r.fragments>1?`有 ${r.fragments} 段`:'有一段'}是以前意外中断（比如机器重启或进程被结束）时没写完的内容，恢复时和 Codex 自己一样跳过了；会话按最后一份完整的记录接着跑，当时还没保存好的进度可能已经丢了。`]:[];};
  const openCommand=(p:any)=>options.showTarget&&p.backgroundMode!=='child'?memberOpenCommand(p,{paused:Boolean(status.paused),allowUnretryableLaunch:true}):undefined;
  const childSuffix=(p:any)=>{
    if(p.backgroundMode==='child'){
      const open=memberOpenCommand(p,{paused:Boolean(status.paused),allowUnretryableLaunch:true});
      return ' · 托管子进程'+(open&&p.takeoverCommand?'；转前台：'+p.takeoverCommand:'');
    }
    const open=openCommand(p);
    return open?` · 转前台：${open}`:'';
  };
  const globalTitle=(p:any)=>`${hostLabel(p.host)}（${memberIsForeground(p)||p.owner!=='nxbridge'?'窗口':'后台'}）`;
  const launchNotice=(p:any)=>{
    if(!p.launchFailure||recoveryOwnsLaunchStep(p.recovery))return'';
    if(UNRETRYABLE_LAUNCH.has(p.launchFailure.code))return' · 没法自动恢复：'+
      launchFailureText(p.launchFailure.code,undefined,{member_id:p.id,host:p.host,exit:{kind:'pair',command:'nxbridge unpair --member '+p.id}})!.zh;
    return' · 启动失败：'+p.launchFailure.message+'；消息已保留。修复后重试：nxbridge open '+p.host+' --member '+p.id;
  };
  const line=(title:string,p:any)=>`${title}：${p.name} · ${labels[p.state]??p.state}${options.showTarget&&p.id?' · ID '+p.id:''}${launchNotice(p)}${p.context?.transitioning?' · 正在切换对话，消息等新对话开始后送达':''}${p.model?' · '+p.model:''}${p.effort!==undefined?' / '+p.effort:''}${p.serviceTier!==undefined?' / 服务档位 '+(p.serviceTier??'未指定'):''}${profileSourceText(p)}${health(p)}${childSuffix(p)}`;
  const summary=!status.paired?(status.pair_lost?'原配对 '+status.pair_lost.pair_id+' 被意外解除；原搭档「'+status.pair_lost.partner_name+'」。原因：'+lossReason(status.pair_lost.reason)+(status.pair_lost.actor?'（'+status.pair_lost.actor+'）':'')+'。\n'+lossRestore(status.pair_lost)+'\n不再需要时清除提示：nxbridge unpair --member '+status.self.id:'待配对。首次发信按需配对。'):[
    `${status.paused?'配对已暂停（nxbridge resume'+(status.self?.id?' --member '+status.self.id:'')+' 恢复）':'已配对'}`,
    line(global?globalTitle(status.self):'本窗口',status.self),line(global?globalTitle(status.partner):'搭档',status.partner),
    ...[status.self,status.partner].flatMap(p=>p.delivery_wait?[p.delivery_wait.message]:[]),
    ...[status.self,status.partner].flatMap(p=>p?.claude_context_hold?.zh?[p.claude_context_hold.zh]:[]),

    ...[status.self,status.partner].flatMap(p=>p?.hosting?.held_unsent&&p.hosting.delivery_hold?.status&&!(p.hosting.delivery_hold.code==='hosting_blocked'&&(p.hosting.reason||p.hosting.user_step))?[`消息暂缓：${p.hosting.delivery_hold.status}`]:[]),
    ...[status.self,status.partner].flatMap(historyRecovery),
    ...(status.self.enabled===false?[global?`${hostLabel(status.self.host)}「${memberDisplayName(status.self)}」的 nxbridge 已关闭；窗口和配对保留。`:'本窗口的 nxbridge 已关闭；窗口和配对保留。']:[]),
    ...(status.partner.enabled===false?[global?`${hostLabel(status.partner.host)}「${memberDisplayName(status.partner)}」的 nxbridge 已关闭；发信已停用，不会自动启动替代窗口。`:'搭档的 nxbridge 已关闭；发信已停用，不会自动启动替代窗口。']:[]),
    ...(status.partner.retryBudget?.warning?[status.partner.retryBudget.warning]:[]),
    ...[status.self,status.partner].flatMap(p=>memberRecoveryHostingLines(p)),
    ...[status.self,status.partner].flatMap(profileNotice),
    ...[status.self,status.partner].flatMap(permissionChangeNotice),
    ...[status.self,status.partner].flatMap(restartPauseNotice),


    ...[status.self,status.partner].flatMap(p=>{const hold=p?.childCompletions?.hold;if(!hold?.reason)return[];return hold.observing?[`Codex 的子代理已做完，正在核对主线程有没有接着处理（${hold.reason}），不用操作`]:[`Codex 的子代理已做完，尚未确认主线程接着处理：${hold.reason}。没动的话到原 Codex 窗口说一句继续，不用重跑子代理`];}),

    ...completionGuardNotices([status.self,status.partner]),
    ...(enrollment&&formationLine?[formationLine]:[]),
    `待处理消息：${status.pending}；待处理问题：${status.questions?.length??0}`,
    ...(status.identityIssues??[]).map((issue:{message:string})=>'Codex 客户端身份：'+issue.message),
    ...(status.communicationTips?[`发送提示：长报告 ${status.communicationTips.firings.report} 次，引用复用 ${status.communicationTips.firings.reuse} 次；最近 ${status.communicationTips.window.samples} 条字符中位数 ${status.communicationTips.window.median}，P90 ${status.communicationTips.window.p90}`]:[]),
  ].join('\n');return terminalText(summary+continuationLines(status).map(line=>'\n'+line).join('')+(formationLine&&(!enrollment||!status.paired)?'\n'+formationLine:'')+hookNotices(status.integrationIssues,id=>[status.self,status.partner].find((p:any)=>p?.id===id)?.name).map(line=>'\n'+line).join('')+(status.profile_warnings??[]).map((warning:string)=>'\n搭档默认设置：'+warning).join('')+(status.resources?.summary?'\n'+status.resources.summary:'')+(status.claudeBackground?.available===false?'\n'+status.claudeBackground.notice:''));
}

function continuationLines(status:{problems?:{code?:string;zh:string;quiet?:boolean}[]}):string[]{
  return (status.problems??[]).filter(problem=>(problem.code==='continuation_pair_conflict'||problem.code==='lineage_choice')&&!problem.quiet).map(problem=>terminalText(problem.zh));
}


function retirementNotices(status:any):string[]{
  return (status.capabilities?.retirements??[]).filter((value:any)=>value?.exhausted&&value.peerId).map((value:any)=>{
    const peer=status.peers.find((p:Peer)=>p.id===value.peerId),label=globalMemberTag(status.peers,value.peerId),host=peer?hostLabel(peer.host):undefined;

    const who=host&&!label.startsWith(host)?`已不在协作里的后台 ${host}「${label}」`:`已不在协作里的后台成员「${label}」`;
    const pids=(value.processes??[]).map((process:any)=>process?.pid).filter(Number.isSafeInteger);
    const retry=value.action?`运行 ${value.action} 可以让 nxbridge 重新核验后回收，核验不通过仍会保留，不会强行结束`:'';

    const tail=retry?'':'它缺少能核验的启动证据，nxbridge 不会强行处理；原会话重新出现或确认已经退出后，这条记录会自动清掉。';
    return terminalText(pids.length
      ?`${who}还在运行（进程 ${pids.join('、')}），nxbridge 没能确认可以安全结束它，所以保留着没动。${retry?`不再需要它的话，${retry}。`:''}${tail}`
      :`${who}的回收还没核实完，nxbridge 保留着记录、没有结束任何进程。${retry?`${retry}。`:''}${tail}`);
  });
}

export function formatGlobalStatus(status:any):string{
  const pairs=status.pairs??(status.pair?[status.pair]:[]);
  const sections=pairs.map((pair:any,index:number)=>{
    const claude=status.peers.find((p:Peer)=>p.id===pair.claude),codex=status.peers.find((p:Peer)=>p.id===pair.codex);
    return `配对 ${index+1} · ${terminalText(claude.cwd)}\n`+formatStatus({paired:true,paused:pair.paused,self:claude,partner:codex,agy_enrollment:pair.agy_enrollment,pending:pair.pending??status.messages.filter((m:Message)=>m.pairId===pair.id&&['accepted','sending','runtimeQueued','held','unknown'].includes(m.state)).length,questions:status.questions.filter((q:PartnerQuestion)=>q.pairId===pair.id&&['pending','awaiting_user','needs_user'].includes(q.status))},{showTarget:true,perspective:'global'});
  });

  sections.push(...formatGlobalRoomRows(status.rooms,status.peers).map(terminalText));
  sections.push(...continuationLines(status));
  const projectedRoomMembers=new Set(roomMemberIds(status.rooms?.filter((room:any)=>Array.isArray(room.problems))));
  sections.push(...status.peers.filter((peer:any)=>!projectedRoomMembers.has(peer.id)&&!pairs.some((pair:any)=>pair.claude===peer.id)).flatMap((peer:any)=>peer.claude_context_hold?.zh?[terminalText(peer.claude_context_hold.zh)]:[]));
  const shownPlanOwners=new Set(pairs.map((pair:any)=>pair.claude));
  sections.push(...status.peers.filter((peer:Peer)=>!shownPlanOwners.has(peer.id)).flatMap((peer:any)=>{
    if(peer.agy_enrollment&&projectedRoomMembers.has(peer.id))return[];
    const formation=formationStatusProblem(peer.formation_plan,peer.agy_enrollment);
    return formation&&!formation.quiet?[terminalText(`${globalMemberTag(status.peers,peer.id)} · ${formation.zh}`)]:[];
  }));
  sections.push(...(status.capabilities?.identityIssues??[]).map((issue:{message:string})=>terminalText('Codex 客户端身份：'+issue.message)));
  sections.push(...(status.capabilities?.startupRoutes??[]).map((route:{memberId:string;reason:string})=>
    terminalText('会话核对：「'+globalMemberTag(status.peers,route.memberId)+'」'+route.reason)));
  const lost=[...new Map((status.lostPairs??[]).map((loss:any)=>[loss.pair_id,loss])).values()] as any[];
  sections.push(...lost.map(loss=>terminalText('原配对 '+loss.pair_id+' 被意外解除：「'+loss.member_name+'」与「'+loss.partner_name+'」，原因：'+lossReason(loss.reason)+(loss.actor?'（'+loss.actor+'）':'')+'。\n'+lossRestore(loss))));
  sections.push(...Object.entries(status.capabilities?.frozen_profiles??{}).flatMap(([host,profile]:[string,any])=>profileText(profile)?[`新建的后台 ${hostLabel(host as Host)} 固定用：${profileText(profile)}（${new Date(profile.at).toLocaleString('zh-CN',{hour12:false})} 记下）`]:[]));
  sections.push(...(status.capabilities?.profile_warnings??[]).map((warning:string)=>terminalText('搭档默认设置：'+warning)));
  sections.push(...hookNotices(status.capabilities?.integrationIssues,id=>status.peers.some((peer:Peer)=>peer.id===id)?globalMemberTag(status.peers,id):undefined));
  sections.push(...retirementNotices(status));
  sections.push(...(status.capabilities?.runtime_duplicates??[]).map((value:{member_id:string;retained_runtime_id:string|null;others:{retirement_hold?:string}[]})=>
    terminalText(`托管 Codex「${globalMemberTag(status.peers,value.member_id)}」有 ${value.others.length} 个待核验的运行时代次。${value.retained_runtime_id?'账本已指明原端点。':''}${value.others.some(other=>other.retirement_hold==='runtime_duplicate_endpoint_unverified')?'部分代次的监听归属尚无法核验，已保留后台。':''}运行 nxbridge repair --member ${value.member_id} 查看。`)));
  const members=new Set([...pairs.flatMap((pair:any)=>[pair.claude,pair.codex]),...roomMemberIds(status.rooms)]),unpaired=status.peers.filter((p:Peer)=>!members.has(p.id)&&p.sessionId&&['root','fork'].includes(p.kind));
  return sections.join('\n\n')+(sections.length?'\n':'暂无配对。\n')+`未配对主窗口：${unpaired.length}；选择窗口：nxbridge pair；完整记录：nxbridge status --json\n`+(status.capabilities?.resources?.summary?status.capabilities.resources.summary+'\n':'')+(status.codexRegistration?.issues??[]).map((issue:{message:string})=>terminalText(issue.message)+'\n').join('');
}

export async function watch(options:{once?:boolean;json?:boolean}={}):Promise<void>{
  const output=(value:unknown)=>process.stdout.write(JSON.stringify(value)+'\n');
  if(options.once){const status=await brokerCall('status');for(const m of status.messages)options.json?output(m):process.stdout.write(formatMessage(m,status.peers)+'\n');for(const q of status.questions??[])options.json?output({type:'question',question:q}):process.stdout.write(formatQuestion(q)+'\n');return;}
  let after=0,running=true,lastError='';
  const stop=()=>{running=false;};process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{while(running){
    try{
      const events=await brokerCall<any[]>('events',{after}),status=events.length?await brokerCall('status'):undefined;
      for(const event of events){
        const message:Message|undefined=event.data.messageId?await brokerCall('message',{message_id:event.data.messageId}):undefined;
        const question=event.type==='question.state'?status.questions?.find((q:PartnerQuestion)=>q.id===event.data.request_id):undefined;
        if(options.json)output({...event,...(message?{message}:{}),...(question?{question}:{})});
        else if(question)process.stdout.write(formatQuestion(question)+'\n');
        else if(event.type==='message.accepted'&&message)process.stdout.write(formatMessage({...message,state:'accepted'},status.peers)+'\n');
        else if(event.type==='message.state')process.stdout.write(`${event.data.messageId} · ${DELIVERY_LABELS[event.data.state as DeliveryState]}${event.data.evidence?' · '+terminalText(event.data.evidence):''}\n`);
        else process.stdout.write(`[${event.type}] ${terminalText(JSON.stringify(event.data))}\n`);
        after=Number(event.seq);
      }
      lastError='';
    }catch(error){const message=describeError(error);if(message!==lastError)process.stderr.write(`nxbridge：${message}；正在重新连接。\n`);lastError=message;}
    if(running)await delay(1000);
  }}finally{process.off('SIGINT',stop);process.off('SIGTERM',stop);}
}
