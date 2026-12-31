




import {launchEntryText,type LaunchEntryIssue} from '../shared/launch-entry.js';
import {memberIsForeground,statusMemberName} from '../shared/host-metadata.js';
import type {AgyRecoveryBlock,AgyTurnProgress} from '../hosts/agy/contracts.js';
import {agyReconfigurationPending,type ProviderPause} from '../broker/rooms/agy-provider-state.js';
import type {ProfileSources} from '../broker/profiles/frozen-profile.js';
import {codexNamespace,type Endpoint,type Host} from '../types.js';
import type {MemberRulesGap} from '../shared/member-rule-capability.js';
import type {RoomMemberView} from '../shared/room-model.js';
import {providerCause} from '../shared/provider-cause.js';
import {AI_GUIDANCE_TEXT_TABLE} from './ai-guidance-text.js';
import {AGY_RECREATION_USED} from '../shared/agy-launch-text.js';
import {agyPluginText} from '../shared/agy-plugin-text.js';
import {CLAUDE_LAUNCH_DIAGNOSTICS,claudeLaunchGuidance,claudeReplacementStep,claudeRootDiagnostic,isClaudeCreationDiagnostic} from '../shared/claude-launch-text.js';
import {LAUNCH_VERSION_PROBE_TEXT} from '../hosts/launch-failure.js';
import {exitWaitingStep,type RecoveryExit} from '../shared/recovery-exit.js';
import {launchIdentityWait,launchUnconfirmed,QUIET_MS,visibleStatusProblems,type StatusVisibility} from '../shared/status-visibility.js';
import {formationStatusProblem} from './room-formation-view.js';
import {legacyProfileLines,type ProfileStatus} from './profile-status.js';
import {claudeQuestionHint} from './mcp/question-audience.js';


const CONTROL=/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function clip(value:unknown,max=200):string{
  const text=String(value??'').replace(CONTROL,' ').replace(/\s*\r?\n\s*/g,' ↵ ').replace(/[ \t]+/g,' ').trim();
  const chars=[...text];
  return chars.length>max?chars.slice(0,Math.max(1,max-1)).join('')+'…':text;
}
const id8=(id:string)=>id.slice(0,8);
const list=(names:readonly string[]|undefined)=>names?.length?names.join(', '):'(none)';
const listZh=(names:readonly string[]|undefined)=>names?.length?names.join('、'):'（无）';


export function relativeWait(nextAt:number|undefined,now:number):{en:string;zh:string}{
  if(nextAt===undefined||!Number.isFinite(nextAt)||nextAt<=now)return{en:'soon',zh:'稍后'};
  const seconds=Math.ceil((nextAt-now)/1000);
  if(seconds<60)return{en:'~'+Math.max(5,Math.ceil(seconds/5)*5)+'s',zh:'约 '+Math.max(5,Math.ceil(seconds/5)*5)+' 秒后'};
  const minutes=Math.round(seconds/60);
  return{en:'~'+minutes+'m',zh:'约 '+minutes+' 分钟后'};
}




export function resumeClock(at:number,now:number):{en:string;zh:string}{
  const time=new Date(Math.ceil(at/60000)*60000),pad=(n:number)=>String(n).padStart(2,'0');
  const hm=pad(time.getHours())+':'+pad(time.getMinutes()),sameDay=time.toDateString()===new Date(now).toDateString();
  const minutes=Math.max(1,Math.ceil((at-now)/60000)),hours=Math.floor(minutes/60),days=Math.floor(hours/24);
  const span=days?days+'d'+(hours%24?hours%24+'h':''):hours?hours+'h'+(minutes%60?minutes%60+'m':''):minutes+'m';
  return{zh:sameDay?hm:`${time.getMonth()+1}月${time.getDate()}日 ${hm}`,
    en:`~${sameDay?'':pad(time.getMonth()+1)+'-'+pad(time.getDate())+' '}${hm} local (in ~${span})`};
}


export interface RoomErrorParams {

  room_id?:string;member_id?:string;

  chooseTool?:string;

  agyPluginInstall?:string;

  name?:string;ref?:string;

  members?:readonly string[];

  candidates?:readonly string[];
}
export interface RoomErrorText {model:string;user?:string}
type Entry=(p:RoomErrorParams)=>RoomErrorText;


export const ROOM_ONLY_CODES=['unknown_reply','room_member_busy','invalid_attachments','agy_prompt_limit','room_member_not_pair','room_select_partner'] as const;






export const ROOM_CONTEXT_OVERRIDES=['paused','unpaired','ref_missing','unknown_turn_source','question_expired','room_missing','composer_unverified','handoff_busy'] as const;

export const PAIR_VALID_CODES=['image_text_limit','image_capture_unavailable','image_count_limit','image_source_ambiguous','image_batch_limit','image_size',
  'image_invalid','image_type_mismatch','image_format_unsupported','image_animation_unsupported','image_dimensions','image_decoder_failed','image_decode_timeout',
  'image_capture_expired','image_capture_busy','image_capture_write','image_render_limit','image_render_failed'] as const;
export type RoomCodeScope='pair_valid'|'room_only'|'room_context';








export function roomCodeScope(code:string):RoomCodeScope|undefined{
  if((PAIR_VALID_CODES as readonly string[]).includes(code))return 'pair_valid';
  if((ROOM_CONTEXT_OVERRIDES as readonly string[]).includes(code))return 'room_context';
  if(Object.hasOwn(ERRORS,code)||Object.hasOwn(AGY_REASONS,code)||/^agy_rpc_-?\d+$/.test(code))return 'room_only';
  return undefined;
}

const members=(p:RoomErrorParams)=>p.members?.length?'; members: '+list(p.members):'; members -> status';
const membersZh=(p:RoomErrorParams)=>p.members?.length?'当前成员：'+listZh(p.members)+'。':'';

const GEMINI='Gemini';
export const AGY_PROFILE_UNKNOWN={
  zh:'Gemini 还没确认是否已换成指定的模型设置，可能仍在用原来的设置。消息照常收发。',
  en:"Gemini hasn't confirmed the requested model setting and may still be using the previous one. Delivery continues.",
};

const imageFix='send file path instead';
const ERRORS:Record<string,Entry>={
  room_member_not_pair:p=>({model:`pair-only command; member ${p.member_id??'<member>'} is in room ${p.room_id??'<room>'}; nothing changed; on user request, run nxbridge room pause|resume --room ${p.room_id??'<room>'}, or nxbridge room leave --room ${p.room_id??'<room>'} --member ${p.member_id??'<member>'}`,
    user:`这个成员在房间（${p.room_id??'<房间 ID>'}）里，不是两人配对。暂停或恢复房间，请运行 nxbridge room pause --room ${p.room_id??'<房间 ID>'} 或 nxbridge room resume --room ${p.room_id??'<房间 ID>'}；退出请运行 nxbridge room leave --room ${p.room_id??'<房间 ID>'} --member ${p.member_id??'<成员 ID>'}。`}),
  room_select_partner:({room_id,member_id,chooseTool='choose_partner'})=>({model:`select_partner is pair-only; member ${member_id??'<member>'} is in room ${room_id??'<room>'}; nothing changed; use ${chooseTool} to add missing hosts, or run nxbridge room --help for room changes`,
    user:`这个窗口已在房间（${room_id??'<房间 ID>'}）里，select_partner 只用于旧版两人配对。增加成员请用 ${chooseTool}；其他房间调整请运行 nxbridge room --help 查看命令。`}),

  unknown_room_member:p=>({model:`not sent: no member '${p.name??'?'}'${members(p)}; fix to + resend`,user:`没有名叫“${p.name??''}”的成员。${membersZh(p)}`}),
  ambiguous_room_member:p=>({model:`not sent: name '${p.name??'?'}' matches several members; use member id${members(p)}`,user:`有多个成员叫“${p.name??''}”，需要用成员 ID 区分。`}),
  ambiguous_reply:p=>({model:`not sent: reply ref ${p.ref??'?'} matches several msgs; use longer id${p.candidates?.length?': '+p.candidates.join(', '):" or header's reply address"}`,user:'回复的消息 ID 对应多条消息，需要写得更完整。'}),
  ambiguous_ref:p=>({model:`nxref msg:${p.ref??'?'} matches several msgs; use longer id${p.candidates?.length?': '+p.candidates.join(', '):''}`,user:'引用的消息 ID 对应多条消息，需要写得更完整。'}),
  unknown_reply:p=>({model:`not sent: reply ref ${p.ref??'?'} matches no msg here; use header's reply address`,user:'回复的消息 ID 对不上这里的任何消息。'}),
  invalid_room_route:()=>({model:'not sent: to / in_reply_to / close_topic conflict; fix one + resend',user:'收件人、回复的消息 ID 和结束话题的标记互相冲突。'}),
  room_addressee_required:()=>({model:'not sent: reply_expected needs named addressee(s), not all/op',user:'需要对方回复时，要点名发给具体成员。'}),
  room_topic_required:()=>({model:'not sent: close needs in_reply_to = a msg of that topic',user:'结束话题时要指明是哪个话题里的消息。'}),

  room_required:()=>({model:"not sent: op, close and reply links work only in an already formed room and can't form one; send a plain msg first (your first send forms the room) or ask the user to form one",user:'这个操作只能在已经组成的房间里用（转达、结案和回复链接都不能用来组房间）；先发一条普通消息就会组房间。'}),
  legacy_pair:()=>({model:'this window is a 2-member pair; use plain send/unpair (no room fields)',user:'这个窗口是两人配对，按原来的方式发信即可。'}),
  room_client_required:()=>({model:'this member is in a 3+ room; send w/ room fields (to=...)',user:'这个窗口已在房间里，请更新 nxbridge 后再发。'}),
  topic_changed:()=>({model:'topic changed meanwhile; read latest msgs, then resend',user:'话题刚刚有了变化，请按最新消息重发。'}),
  message_unavailable:()=>({model:"msg id not in your msg history; check id (header's reply address)",user:'这个消息 ID 不在你的消息记录里。'}),
  room_missing:()=>({model:'room not found; do not select another room automatically',user:'找不到这个房间。'}),
  room_changed:()=>({model:'room routing changed; nothing submitted on this route; do not reuse the old routing decision'}),
  room_claim_changed:()=>({model:'room delivery record changed; original not submitted by this attempt; do not duplicate it'}),
  room_route_changed:()=>({model:'room routing changed; nothing submitted on this route; do not reuse the old routing decision'}),
  question_changed:()=>({model:'question source/member changed; ask again if still needed',user:'问题的来源或成员变了，需要时请重新提问。'}),

  pairing_human_origin_required:()=>({model:"room roster change needs the user's own confirmation in the Claude window; ask user, don't retry",user:'调整房间成员需要你在 Claude 窗口里亲自确认。'}),
  room_invalid_member:()=>({model:'roster change refused: members must be verified independent root sessions',user:'只能把独立的主会话窗口加入房间。'}),
  room_invalid_roster:()=>({model:'roster change refused: pick >=2 distinct members',user:'房间至少要有两个不同的成员。'}),
  room_member_busy:p=>({model:`${p.name?`'${p.name}' `:''}already in another active room/pair; change members there first`,user:`${p.name?`“${p.name}”`:'这个窗口'}已在另一个房间或配对里，请先在那里调整成员。`}),
  room_promotion_pending:()=>({model:"room upgrade is waiting for native delivery/approval evidence or verified retirement of the original context; pairing still works",user:'房间升级正在等待原生投递或审批回执，或者等待确认原投递上下文已退役。现有配对仍可使用。'}),
  formation_launch_pending:({room_id})=>({
    model:`Not formed${room_id?' (room '+room_id+')':''}. Earlier background launch or retirement unverified. Wait for native registration or verified exit. Do not start a duplicate.`,
    user:`${room_id?'房间 '+room_id+' 的':''}上次后台启动或回收还没核实，原会话重新登记或确认已退出后才能再启动。`,
  }),
  agy_room_duplicate:()=>({model:`room already has a managed ${GEMINI}; nothing added`,user:`这个房间已经有 ${GEMINI} 了。`}),
  handoff_busy:()=>({model:'a member still has an open user request; hand off after it settles',user:'有成员的确认请求还没处理完，处理后再交接。'}),
  room_member_required:()=>({model:`${GEMINI} setting needs the room member (member=<id from status>)`,user:`设置 ${GEMINI} 的模型或开关时，需要指明是哪个成员。`}),
  room_host_required:()=>({model:`${GEMINI} joins via room only (no pair launch/resume); nothing started`,user:`${GEMINI} 只通过房间接入，不能单独配对或恢复。`}),
  invalid_hook_host:()=>({model:`${GEMINI} has no hook identity; use room tools`}),

  runtime_in_use:p=>p.room_id&&p.member_id?{model:AI_GUIDANCE_TEXT_TABLE.runtimeInUseRoom(p.room_id,p.member_id),
    user:`这个成员还在房间里，nxbridge 不会回收它。要回收的话，先运行 nxbridge room leave --room ${p.room_id} --member ${p.member_id} 让它离开，再运行 nxbridge retire --member ${p.member_id}。`}:
    {model:AI_GUIDANCE_TEXT_TABLE.runtimeInUse,user:'只能回收已离开房间、由 nxbridge 启动的成员；协作中的成员和你的窗口保持运行。若成员仍在房间里，请先运行 nxbridge room leave --room <房间 ID> --member <成员 ID> 让它离开，再运行 nxbridge retire --member <成员 ID>。'},
  no_member_match:()=>({model:AI_GUIDANCE_TEXT_TABLE.no_member_match,user:'当前房间里没有符合条件的可操作成员。'}),
  runtime_room_managed:()=>({model:'refused: room lifecycle manages this host; nothing stopped',user:'这个成员由房间统一管理，不能单独回收。'}),
  room_session_required:()=>({model:'recovery held: member has no verifiable original session; no replacement started; originals kept',user:'这个成员找不到能核实的原会话，没有另起新会话；消息已保留。'}),
  room_recovery_held:()=>({model:'member recovery held; originals kept; wait for nxbridge to clear the hold; do not resend',user:'成员暂时无法恢复，消息已保留，不用重发。'}),
  root_tool_unverified:()=>({model:'root-session proof missing; retry from the root session w/ nxbridge hooks loaded; still failing -> tell user to reload plugins'}),
  native_request_unavailable:()=>({model:'user requests unsupported by this nxbridge build',user:'当前运行的 nxbridge 不支持成员的确认请求（需要更新）。'}),
  composer_unverified:()=>({model:"only the user's form in the originating window can answer this; don't answer it",user:'这个确认请求只能在发起任务的窗口里由你本人回答。'}),

  image_text_limit:()=>({model:'not sent: text too long to send w/ images; shorten text or move it to a file + send path',user:'带图片的消息正文太长，请缩短正文或改发文件路径。'}),
  image_capture_unavailable:()=>({model:"images can't be forwarded from here; "+imageFix,user:'这里发的消息不能带图片，请改发文件路径。'}),
  image_count_limit:()=>({model:'not sent: too many images in one msg; split into several msgs',user:'一条消息里的图片太多，请分几条发。'}),
  image_source_ambiguous:()=>({model:"pasted image refs can't be matched uniquely; ask user to paste again",user:'没法确定是哪张贴图，请重新粘贴。'}),
  image_batch_limit:()=>({model:'pasted images exceed count/size cap; send fewer, or '+imageFix,user:'贴的图片数量或总大小超过上限，请少贴几张或改发文件路径。'}),
  image_size:()=>({model:'image too large to forward; '+imageFix,user:'图片太大，超过了可转发的上限，请改发文件路径。'}),
  image_invalid:()=>({model:'image data invalid; ask user to paste again or '+imageFix,user:'图片数据无效，请重新粘贴或改发文件路径。'}),
  image_type_mismatch:()=>({model:'image data invalid; ask user to paste again or '+imageFix,user:'图片数据无效，请重新粘贴或改发文件路径。'}),
  image_format_unsupported:()=>({model:'image format unsupported (PNG/JPEG/WebP/static GIF only); '+imageFix,user:'只支持 PNG、JPEG、WebP 和静态 GIF 图片，请改发文件路径。'}),
  image_animation_unsupported:()=>({model:'animated image has no static version; '+imageFix,user:'动图没法转发，请改发文件路径。'}),
  image_dimensions:()=>({model:'image dimensions too large; '+imageFix,user:'图片尺寸太大，请改发文件路径。'}),
  image_decoder_failed:()=>({model:'image check failed; retry once, then '+imageFix,user:'图片检查没能完成，请稍后重试或改发文件路径。'}),
  image_decode_timeout:()=>({model:'image check timed out; retry once, then '+imageFix,user:'图片检查超时，请稍后重试或改发文件路径。'}),
  image_capture_expired:()=>({model:'image capture expired; ask user to paste again',user:'这张图片的临时保存已过期，请重新粘贴。'}),
  image_capture_busy:()=>({model:'image capture still finishing; resend in a few seconds',user:'图片还在保存，请几秒后重发。'}),
  image_capture_write:()=>({model:'image capture failed; ask user to paste again',user:'图片没能保存，请重新粘贴。'}),
  image_render_limit:()=>({model:'msgs + images too large to render; send fewer images per msg',user:'消息和图片加起来太大，请每条少带几张图。'}),
  image_render_failed:()=>({model:'images not rendered; refs kept, re-read via read_messages'}),
  image_scope_paused:()=>({model:`model service refused images for ${GEMINI}; ${imageFix} or describe in text`,user:`模型服务拒绝了发给 ${GEMINI} 的图片，请改发文件路径或用文字说明。`}),

  agy_prompt_limit:()=>({model:`${GEMINI} can't take this msg: msg + room rules exceed its prompt limit; resend shorter, or put long content in a file + send path`,user:`${GEMINI} 收不下这条消息：加上房间规则后超过了它的提示长度上限。请缩短，或把长内容放进文件、改发文件路径。`}),
  invalid_attachments:()=>({model:"not sent: image refs don't match msg; resend w/ a user-pasted image's ref (per host rules) or a received msg's image_refs",user:'消息里引用的图片和附件对不上，请按贴图编号重发。'}),

  agy_invalid_native_decision:()=>({model:'answer did not match the pending Gemini permission/form request; not applied',user:'这个回答和 Gemini 的请求对不上，没有生效。'}),
  agy_room_changed:()=>({model:"Gemini's room membership changed; re-check status",user:'Gemini 的房间成员身份变了，请重新查看状态。'}),

  agy_profile_busy:()=>({model:`${GEMINI} model setting needs ${GEMINI} idle; retry after its turn`,user:`${GEMINI} 正在工作，模型设置要等它这一轮结束后再改。`}),
  agy_profile_unsupported:()=>({model:`${GEMINI} couldn't apply all requested settings. Check the current model and effort.`,user:`${GEMINI} 没能应用全部设置。部分设置可能已更改，当前模型和推理强度会显示在成员信息里。`}),
  agy_profile_unverified:()=>({model:AGY_PROFILE_UNKNOWN.en,user:AGY_PROFILE_UNKNOWN.zh}),
  agy_profile_unapplied:()=>({model:`${GEMINI} applied a different value than requested; check status`,user:`${GEMINI} 实际生效的设置和请求的不一样，请查看状态。`}),


  paused:p=>p.room_id?{model:AI_GUIDANCE_TEXT_TABLE.roomPaused(p.room_id),user:`房间已暂停，消息已保留。运行 nxbridge room resume --room ${p.room_id} 恢复。`}:
    {model:'pair/room paused; msgs kept; user resumes',user:'房间已暂停，消息已保留。'},
  unpaired:()=>({model:'pair-only command; this window is in a room (use room tools)',user:'这是两人配对才有的操作，这个窗口在房间里。'}),
  ref_missing:()=>({model:'nxref not found: msg must be in current pair/room; agent must be own finished subagent (id, not name)'}),
  unknown_turn_source:()=>({model:'task origin not verified as a current member'}),
  question_expired:()=>({model:'q ended or pair/room changed/paused; no late answers'}),
};




export interface AgyReason {en:string;zh:string}
const agyRecoveryCauses:Record<AgyRecoveryBlock,AgyReason>={
  agy_recovery_close_unverified:{zh:'上一轮结果不明，重置会话没成功',en:'session reset failed after an unclear turn'},
  agy_recovery_close_unsupported:{zh:'上一轮结果不明，这个版本的 agy 没法自动重置',en:"last turn unclear and this agy version can't reset sessions"},
  agy_recovery_already_used:{zh:'自动重置后又有一轮结果不明',en:'another unclear turn after its automatic reset'},
  agy_recovery_active_tools:{zh:'上一轮结果不明，还有工具在运行，等它结束后再重置',en:'last turn unclear and a tool is still running (reset waits for it)'},
  agy_recovery_config_unverified:{zh:'改模型设置没有得到回应',en:'a model-setting change got no answer'},
};
const agyRecoveryReasons=Object.fromEntries(Object.entries(agyRecoveryCauses).map(([code,cause])=>[code,{
  zh:'暂停了：'+cause.zh+'。发给它的消息先留着，等它重新连上就继续。要它马上继续，在 Claude 里输入 /nxbridge on agy（命令行用 nxbridge on agy）',
  en:'paused: '+cause.en+". Messages kept until it reconnects. To resume now, the user types /nxbridge on agy in Claude, or on the user's word AI re-enables it (set_enabled on, or nxbridge on agy).",
}]));
export const AGY_REASONS:Record<string,AgyReason>={

  agy_unavailable:{en:'agy not found or failed to start; user checks install / hosts.agy.binary',zh:'找不到 agy 程序或没能启动：请确认已安装，或在 nxbridge 配置里填写 hosts.agy.binary'},
  agy_plugin_disabled:{en:'nxbridge plugin disabled in Gemini. To reconnect, the user can run agy plugin enable nxbridge',zh:'nxbridge 插件已停用，如需恢复连接，请在终端运行 agy plugin enable nxbridge'},
  agy_plugin_unverified:{en:'plugin state unverified, rechecked on the next launch attempt',zh:'无法确认 nxbridge 插件状态，下次尝试启动时会重新检查'},
  agy_plugin_missing:{en:'Gemini foreground windows and handoff require the nxbridge plugin. To prepare it, run `nxbridge setup`',zh:'缺少 Gemini 的 nxbridge 插件，前台窗口和后台转前台暂时用不了。需要的话运行 `nxbridge setup` 准备插件。'},
  agy_login_required:{en:'authentication temporarily unavailable',zh:'认证暂时不可用'},

  agy_quota:{en:'out of quota',zh:'的额度暂时用完了'},

  agy_previous_unresolved:{en:'held: an earlier agy process/session step is unverified',zh:'上一次的进程或会话操作还没确认'},
  agy_sid_unsaved:{en:'could not write the new background session ID to the local file. Free disk space or fix write permissions. nxbridge retries in about 5 minutes.',
    zh:'新建的 Gemini 后台会话编号暂时写不进本机文件（可能是磁盘满了或没有写入权限）。腾出空间或修好权限后，nxbridge 会在约 5 分钟内重试保存。'},
  agy_sid_memory:{en:'could only keep the new background session ID in memory. Free disk space or fix write permissions. Do not restart nxbridge before it saves the ID.',
    zh:'新建的 Gemini 后台会话编号暂时只保存在内存里。腾出空间或修好权限后，nxbridge 会在约 5 分钟内重试保存，期间不要重启 nxbridge。'},
  agy_sid_lost:{en:'could not save the new background session ID. Recreation is on hold until it is safe. Messages are queued.',
    zh:'新建的 Gemini 后台会话编号没能保存，还确认不了重新创建是否安全；发给它的消息先存着。'},
  agy_recreating:{en:'A member requested a new Gemini background session. Checking the previous process and message history.',
    zh:'已收到重新创建 Gemini 后台会话的申请，正在核对原进程和消息记录。'},
  agy_recreation_used:AGY_RECREATION_USED,
  agy_empty_retry_used:{en:'got no session ID after one automatic retry. Messages are queued',zh:'自动重试一次后仍未收到会话编号，消息已保留'},
  agy_open_conflict:{en:'held: saved agy program/dir/session conflicts with this launch',zh:'保存的程序、目录或会话和这次启动对不上'},
  agy_session_unverified:{en:'held: opened session is not the expected one',zh:'打开的会话和预期的不一致'},
  agy_protocol_version:{en:'unusable: agy version is not ACP v1',zh:'暂时无法使用：agy 版本不支持所需的协议（ACP v1）'},
  agy_resume_unsupported:{en:'unusable: agy version cannot resume sessions',zh:'暂时无法使用：agy 版本不支持恢复会话'},

  agy_disconnected:{en:'connection lost',zh:'连接断开了'},
  agy_open_pending:{en:'another session open is pending',zh:'正在打开另一个会话'},
  agy_adapter_closed:{en:'session open was interrupted',zh:'打开会话时被中断'},
  agy_launch_path:{en:'agy program or work dir is not an absolute path (check config)',zh:'agy 程序或工作目录不是完整路径（请检查配置）'},
  agy_record_unverified:{en:'held: session ownership record unverified',zh:'的会话归属记录还没确认'},
  agy_open_unverified:{en:'session open receipt unverified',zh:'打开会话的回执还没确认'},
  agy_render_unavailable:{en:'msg batch incomplete, not sent yet',zh:'这批消息还不完整，暂时没送出'},
  agy_stale_route:{en:'its session changed',zh:'的会话变了'},
  agy_not_idle:{en:'busy; msg stays queued',zh:'正忙，消息继续排队'},
  agy_empty_prompt:{en:'empty prompt not sent',zh:'收到的提示是空的，没有发出'},
  agy_images_unsupported:{en:'this connection takes no images',zh:'当前连接不支持图片'},
  agy_submit_fenced:{en:'delivery claim changed before submit',zh:'提交前投递记录变了'},
  agy_frame_limit:{en:'msg too large for the connection',zh:'消息超过了连接的大小上限'},
  agy_invalid_frame:{en:'agy sent an invalid reply',zh:'Gemini 回了一条无效的消息'},
  agy_rpc_timeout:{en:'agy did not answer in time',zh:'Gemini 没有及时响应'},
  agy_native_request_reused:{en:'duplicate request id from agy; reconnecting',zh:'Gemini 重复使用了请求 ID，正在重连'},
  agy_stop_unverified:{en:'turn end or process close could not be confirmed',zh:'这一轮的结束或进程关闭没能确认'},
  agy_unconfirmed:{en:'outcome of a submitted msg unknown; not replayed',zh:'已提交的消息结果不明，不会自动重发'},
  agy_midturn_unconfirmed:{en:'mid-turn delivery could not be verified in transcript; not auto-replayed',zh:'轮中插入的消息没能在记录里确认，不会自动重发'},
  image_scope_paused:{en:'model service refused images (or no image endpoint)',zh:'模型服务拒绝了图片'},
  image_text_limit:{en:'msg text too long to send w/ images',zh:'带图片的消息正文太长'},
  agy_prompt_limit:{en:'msg + room rules exceed its prompt limit',zh:'消息加上房间规则后超过了它的提示长度上限'},
  image_render_limit:{en:'msg batch too large to send',zh:'这批消息太大，没法一次送出'},

  agy_idle_unverified:{en:'idle state unverified; msgs held',zh:'的空闲状态还没确认，消息先暂缓'},
  agy_recovery_resetting:{en:'resetting its session after an unclear turn; msgs queued',zh:'上一轮结果不明，正在重置它的会话，消息先排队'},
  ...agyRecoveryReasons,
  agy_native_user_unavailable:{en:'a user request went unanswered (no eligible window, or expired); got "cancelled"',zh:'有一个确认请求没等到回答（没有能弹出的窗口，或已超时），已按“取消”告诉它'},
  agy_native_user_ambiguous:{en:'a user request went unanswered (multiple active user windows in one batch); got "cancelled"',zh:'有一个确认请求没等到回答（同一批消息来自多个活动用户窗口），已按“取消”告诉它'},

  agy_model_not_found:{en:'its current model unavailable on its model service (404)',zh:'的当前模型在当前模型服务上不可用（返回 404）'},
  agy_provider_error:{en:'model request failed',zh:'的模型请求失败'},
  agy_permission_denied:{en:'model service refused the request (403)',zh:'的模型服务拒绝了请求（返回 403）'},
  agy_spend_cap:{en:'prepaid balance or spend cap used up',zh:'的账号预付余额或消费额度用完了'},
  agy_turn_no_output:{en:'last turn ended w/o any output; cause unknown',zh:'上一轮没有任何输出就结束了，原因不明'},

  agy_refusal:{en:'its model refused the msg',zh:'的模型拒绝处理这条消息'},
  agy_cancelled:{en:'cancelled its turn; outcome unknown, not auto-replayed',zh:'取消了这一轮，这条消息有没有处理过不确定，不会自动重发'},
};
const PERMANENT:readonly string[]=['agy_previous_unresolved','agy_open_conflict','agy_session_unverified','agy_sid_unsaved','agy_sid_memory','agy_protocol_version','agy_resume_unsupported'];

const AGY_GENERIC:AgyReason={en:'unreachable',zh:'暂时连不上'};
export function agyReason(code:string|undefined):AgyReason{
  if(code&&AGY_REASONS[code])return AGY_REASONS[code]!;
  const rpc=code?/^agy_rpc_(-?\d+)$/.exec(code):null;
  if(rpc)return{en:'agy error '+rpc[1],zh:'Gemini 返回错误 '+rpc[1]};
  return AGY_GENERIC;
}

function agyUnclearTurnReason(code:string|undefined,recoveryPossible?:true):AgyReason{
  const unclear={en:'turn end unconfirmed; its work may be partial; not auto-replayed'+(recoveryPossible?'; its session may be reset before new work':''),
    zh:'这一轮有没有结束没能确认，它做的改动可能只完成了一部分；这条消息不会自动重发'+(recoveryPossible?'，送下一条新消息前可能先重置它的会话':'')};
  if(!code||code==='agy_stop_unverified')return unclear;
  const reason=agyReason(code);
  if(code==='agy_cancelled')return{en:reason.en+'; its work may be partial',zh:reason.zh+'，它做的改动可能只完成了一部分'};
  return{en:reason.en+'; '+unclear.en,zh:reason.zh+'，'+unclear.zh};
}


export function roomErrorCodes():string[]{return Object.keys(ERRORS);}





export function roomErrorText(code:string,params:RoomErrorParams={}):RoomErrorText|undefined{
  if(code==='agy_plugin_missing'&&params.agyPluginInstall){
    const copy=agyPluginText('missing',params.agyPluginInstall);
    return {model:copy.en,user:copy.zh};
  }
  const entry=ERRORS[code];
  if(entry)return entry(params);

  if(AGY_REASONS[code]||/^agy_rpc_-?\d+$/.test(code)){
    const reason=agyReason(code);
    return{model:`${GEMINI} ${reason.en}; check status before resending`,user:`${GEMINI} ${reason.zh}。`};
  }
  return undefined;
}






export interface AgyFailureFacts {code:string;entry?:LaunchEntryIssue;httpStatus?:number;upstreamStatus?:string;model?:string;profileSource?:ProfileSources['model'];partial:boolean;at?:number;phase?:'open'|'turn';authNeedsLogin?:true;customLogin?:true}

export interface AgyStatusInput {state:string;code?:string;nextAt?:number;now:number;member?:string;host?:Host;recoveryPossible?:true;retryIncidentId?:string;progress?:AgyTurnProgress;
  heldTools?:{count:number;lastAt:number;stale:boolean};canRearm?:boolean;since?:number;preparation?:true;exit?:RecoveryExit;
  turnFailure?:AgyFailureFacts;providerPause?:ProviderPause;recommendedModel?:string;memberId?:string;rearmPending?:boolean;modelSelectionProtected?:boolean;

  providerReviewPending?:true}

export const AGY_REARM={zh:'让它继续：告诉 AI 一声就行，或者在 Claude 输入框输入 /nxbridge on agy（命令行用 nxbridge on agy）',en:"user types /nxbridge on agy in Claude, or on user's word AI re-enables (set_enabled on, or nxbridge on agy)"} as const;

const AGY_REARM_PENDING={zh:'已收到你的 on 指令，等它手上的事做完就重置并继续',en:'re-arm requested by the user; applies once it is idle (running tool/turn finishes)'} as const;
function agyHoldReason(code:string,reason:AgyReason,rearmPending?:boolean,retryIncidentId?:string,memberId?:string):AgyReason{
  if(code==='agy_sid_lost'&&retryIncidentId&&memberId)return{
    zh:'新建的 Gemini 后台会话编号没能保存，nxbridge 重启后已接不回那个会话。房间成员可以申请重新创建一个（原来那个会话会闲置在 Gemini 的会话列表里，不会重复处理消息）。',
    en:'The background session ID was lost after restart. The old session will stay idle in Gemini. To create one replacement without replaying messages, use recover_partner action=retry target_member_id='+memberId+' incident_id='+retryIncidentId+' and a reason.',
  };
  if(code==='agy_empty_retry_used'){
    if(rearmPending)return{zh:'已收到恢复请求，正在核验原进程是否退出。',en:'Checking that the previous process exited before retrying.'};
    if(retryIncidentId&&memberId)return{
      zh:reason.zh+'。房间成员可以申请再次创建。',
      en:reason.en+'. To try again, use recover_partner action=retry target_member_id='+memberId+' incident_id='+retryIncidentId+' and a reason.',
    };
    return{zh:reason.zh+'。'+AGY_REARM.zh+'。',en:reason.en+'. '+AGY_REARM.en};
  }
  if(!Object.hasOwn(agyRecoveryCauses,code))return reason;
  const cause=agyRecoveryCauses[code as AgyRecoveryBlock];
  if(rearmPending)return{zh:cause.zh+'：消息先保留，'+AGY_REARM_PENDING.zh,en:cause.en+'; msgs kept; '+AGY_REARM_PENDING.en};
  if(retryIncidentId&&code==='agy_recovery_already_used')return{
    zh:'暂停了：'+cause.zh+'。发给它的消息先留着，房间成员可以再尝试恢复一次。',
    en:agyRecoveryBlockedNotice(code,retryIncidentId,memberId),
  };
  return reason;
}

const AGY_FATE={partial:{zh:'它处理到一半停下了，已做的部分保留，剩下的不会自动接着做',en:'stopped partway; work so far kept; rest not auto-resumed'},
  partialReview:{zh:'它处理到一半停下了，已做的部分保留；恢复后会先让它核对做到哪一步，再接着做',en:'stopped partway; work so far kept; on resume it checks progress, then continues'},
  deliveredReview:{zh:'上一轮收到的消息已经送到；恢复后会先让它核对处理到哪一步，再接着做',en:'last msg reached it; on resume it checks progress, then continues'},
  unseen:{zh:'上一轮收到的消息没有看到它处理，不会自动重发',en:'no work seen on the last msg; not auto-resent'}} as const;

function agyFailureCause({code,httpStatus,upstreamStatus,model}:AgyFailureFacts):AgyReason{
  if(code==='agy_permission_denied')return providerCause({statusCode:403});
  if(code==='agy_provider_error'&&upstreamStatus==='DEADLINE_EXCEEDED')
    return{zh:'模型请求超时（模型服务没有及时响应）',en:"model request timed out (model service didn't respond in time)"};
  if(code==='agy_provider_error')return providerCause(httpStatus?{statusCode:httpStatus}:{kind:'request'});
  if(code==='agy_quota')return providerCause({kind:'quota',...(httpStatus?{statusCode:httpStatus}:{})});
  if(code==='agy_model_not_found')return model?{zh:`模型「${clip(model,80)}」在当前模型服务上不可用（返回 404）`,en:`model '${clip(model,80)}' unavailable on its model service (404)`}
    :{zh:'当前模型在当前模型服务上不可用（返回 404）',en:'its current model unavailable on its model service (404)'};
  if(code==='agy_spend_cap')return{zh:'账号的预付余额或消费额度用完了',en:'prepaid balance or spend cap used up'};

  if(code==='agy_refusal')return{zh:'的模型拒绝处理上一轮收到的消息',en:'its model refused the last msg'};
  return agyReason(code);
}
const bareModel=(model:string)=>model.replace(/^models\//,'');

function agyPauseExit(pause:ProviderPause,failure:AgyFailureFacts,id:string,profileTool:string,recommended:string|undefined,rearmPending:boolean|undefined,selectionProtected?:boolean):AgyReason{
  const {code,httpStatus,partial,model,profileSource}=failure;
  if(pause.kind==='model_unavailable'){

    const rec=recommended&&model&&bareModel(recommended)!==bareModel(model)?recommended:undefined;
    return{zh:`换成能用的模型就会继续：nxbridge partner-profile agy --member ${id} --model ${rec??'<模型名>'}`,
      en:rec&&!selectionProtected&&(profileSource===undefined||profileSource==='recommended')?`you may switch it: ${profileTool}(target_member_id="${id}", model="${rec}"), then tell the user`
        :`ask the user which model, then ${profileTool}(target_member_id="${id}", model=<chosen>)`};
  }
  if(rearmPending)return{zh:AGY_REARM_PENDING.zh+'。',en:AGY_REARM_PENDING.en};
  const fix=code==='agy_permission_denied'?{zh:'请检查账号权限或代理设置，改好后',en:'after fixing account permissions or proxy settings '}
    :pause.kind==='auth_required'?{zh:'登录好后',en:'after sign-in is fixed '}
    :pause.kind==='spend_cap'?{zh:'充值或调高额度后',en:'after a top-up or a higher cap '}
    :partial?{zh:'确认它做到哪一步后',en:'after checking how far it got '}

    :pause.kind==='unconfirmed'||failure.phase==='open'&&code==='agy_unavailable'?{zh:'',en:''}
    :httpStatus===404?{zh:'请检查模型服务地址、代理或模型设置，改好后',en:'after fixing the model service address, proxy or model setting '}
    :{zh:'服务恢复后',en:'after the service recovers '};
  return{zh:fix.zh+AGY_REARM.zh+'。',en:fix.en+AGY_REARM.en};
}





function agyQuotaAlternative(pause:ProviderPause,id:string,profileTool:string):{zh:string;en:string}|undefined{
  const groups=pause.reset?.alternativeGroups?.slice(0,3);
  if(!groups?.length||!pause.reset?.alternativeModels?.length)return undefined;
  const zh=groups.map(group=>`${clip(group.name,60)} 还剩 ${group.remainingPct}%`).join('、'),en=groups.map(group=>`${clip(group.name,60)} ${group.remainingPct}% left`).join(', ');
  return{zh:`别的模型组还有额度（${zh}），换成那组的模型可以马上继续：nxbridge partner-profile agy --member ${id} --model <模型名>`,
    en:`other model groups have quota (${en}); ask the user which model, then ${profileTool}(target_member_id="${id}", model=<chosen>)`};
}
const agyRetryLine=(member:string,code:string,wait:{en:string;zh:string})=>{
  const reason=agyReason(code);
  if(['agy_sid_unsaved','agy_sid_memory','agy_recreating'].includes(code))return{en:member+': '+reason.en,zh:member+' '+reason.zh};
  return{en:`${member}: ${reason.en}; msgs kept, auto-retry ${wait.en}`,zh:`${member} ${reason.zh}；发给它的消息先保存着，nxbridge ${wait.zh}${PERMANENT.includes(code)?'再':'自动'}重试`};
};

export const agyLoginNeeded=(pause:ProviderPause|undefined,failure:AgyFailureFacts|undefined,now:number)=>
  pause?.kind==='auth_required'&&!pause.released&&failure?.authNeedsLogin===true&&
  now-(pause.authSince??pause.observedAt)>=QUIET_MS;





function agyPauseText(member:string,pause:ProviderPause,failure:AgyFailureFacts,now:number,id:string,profileTool:string,recommended:string|undefined,rearmPending:boolean|undefined,selectionProtected?:boolean,reviewPending?:true):{zh:string;en:string}{
  const {code,partial}=failure,open=failure.phase==='open',timed=pause.resumeAt!==undefined,wait=relativeWait(pause.resumeAt,now);
  if(pause.kind==='quota'&&!partial){

    const clock=timed&&pause.resumeAt!-now>=3_600_000?resumeClock(pause.resumeAt!,now):undefined;
    const line=agyRetryLine(member,code,clock?{zh:`约 ${clock.zh} `,en:clock.en}:wait),alternative=agyQuotaAlternative(pause,id,profileTool);
    return alternative?{zh:`${line.zh}；${alternative.zh}`,en:`${line.en}; ${alternative.en}`}:line;
  }

  if(pause.kind==='auth_required')return agyLoginNeeded(pause,failure,now)?
    {zh:`Gemini 的登录已过期，发给 ${member==='Gemini'?'Gemini ':'Gemini「'+member+'」'}的消息先留着。${failure.customLogin?'在终端打开 Antigravity CLI':'在终端运行 agy acp --login'} 重新登录，登录成功后会自动接着送。${partial?'本轮已做的部分保留，原文不会自动重发。':''}`,
      en:`Gemini sign-in expired. Messages to ${member} held. ${failure.customLogin?'Open Antigravity CLI in a terminal and sign in again':'Run agy acp --login in a terminal'}. Delivery resumes after sign-in.${partial?' Work so far kept, prior turn is not replayed.':''}`}:
    {zh:`${member} 的认证暂时不可用，nxbridge 会自动重试。${partial?'本轮已做的部分保留，原文不会自动重发。':'消息都在，上一轮不会自动重发。'}`,
      en:`${member}: authentication temporarily unavailable; nxbridge retries automatically. ${partial?'Work so far kept':'Msgs kept'}; prior turn is not replayed`};
  if(pause.kind==='spend_cap'&&!partial&&(open||timed))return{zh:`${member} ${AGY_REASONS.agy_spend_cap!.zh}；充值或调高额度后会自动继续，发给它的消息先存着。`,
    en:`${member}: prepaid balance or spend cap used up; user tops up or raises the cap; auto-continues after, msgs kept`};
  const cause=agyFailureCause(failure);

  const start=code==='agy_unavailable'?{zh:`${member} ${cause.zh}`,en:`${member}: ${cause.en}`}:{zh:`${member} 没能启动：${cause.zh}`,en:`${member}: failed to start: ${cause.en}`};
  if(open&&timed&&pause.kind==='provider_error')return{zh:`${start.zh}；发给它的消息先存着，nxbridge ${wait.zh}自动再试。`,en:`${start.en}; msgs kept, auto-retry ${wait.en}`};
  const exit=agyPauseExit(pause,failure,id,profileTool,recommended,rearmPending,selectionProtected);
  if(open)return{zh:`${start.zh}；发给它的消息先存着；${exit.zh}`,en:`${start.en}; msgs kept; ${exit.en}`};
  const fate=partial?AGY_FATE.partial:AGY_FATE.unseen,model=failure.model?clip(failure.model,80):undefined;

  const note=code==='agy_permission_denied'||code==='agy_provider_error'&&!partial?{zh:model?`（当前模型：${model}）`:'（模型未知）',en:` (model: ${model??'unknown'})`}:{zh:'',en:''};
  if(timed&&pause.kind==='provider_error'){

    const review=reviewPending?(partial?AGY_FATE.partialReview:AGY_FATE.deliveredReview):fate;
    return{zh:`${member} 上一轮失败：${cause.zh}${note.zh}；${review.zh}。之后的新消息先存着，nxbridge ${wait.zh}自动恢复给它送消息。`,
      en:`${member}: last turn failed: ${cause.en}${note.en}; ${review.en}; new msgs kept, delivery resumes ${wait.en}`};
  }
  const paused={zh:`已暂停给它送消息，新消息先存着；${exit.zh}`,en:`paused, new msgs kept; ${exit.en}`};
  if(code==='agy_turn_no_output')return{zh:`${member} ${cause.zh}；上一轮收到的消息不会自动重发。${paused.zh}`,en:`${member}: ${cause.en}; last msg not auto-resent; ${paused.en}`};
  if(pause.kind==='provider_error'&&code!=='agy_permission_denied'&&!partial)return failure.httpStatus===404
    ?{zh:`${member} 又一轮失败：${cause.zh}${note.zh}；${fate.zh}。${paused.zh}`,en:`${member}: another turn failed: ${cause.en}${note.en}; ${fate.en}; ${paused.en}`}
    :{zh:`${member} 连续 ${pause.attempts} 轮失败：${cause.zh}；${fate.zh}。${paused.zh}`,en:`${member}: ${pause.attempts} turns failed in a row: ${cause.en}; ${fate.en}; ${paused.en}`};
  return{zh:`${member} 上一轮失败：${cause.zh}${note.zh}；${fate.zh}。${paused.zh}`,en:`${member}: last turn failed: ${cause.en}${note.en}; ${fate.en}; ${paused.en}`};
}
const AGY_PROGRESS_TEXT:Record<Exclude<AgyTurnProgress['kind'],'submitted'>,{zh:string;en:string}>={
  thinking:{zh:'正在思考',en:'thinking activity'},
  tool:{zh:'正在使用工具',en:'tool activity'},
  response:{zh:'正在写回复',en:'response activity'},
};




function agyUnresolved({code,now,memberId,member='Gemini',heldTools,canRearm,rearmPending,since,exit}:AgyStatusInput){
  const name=member==='Gemini'?member:'Gemini「'+member+'」',label=member==='Gemini'?member:'Gemini '+member;
  const command='nxbridge on agy'+(memberId?' --member '+memberId:'');
  const leave=exit?`不想等的话，运行 ${exit.command} ${exit.kind==='room'?'让它退出房间':'解除配对'}（没送到的消息作废，聊天记录保留）。`:'';
  const skip=exit?` To skip waiting, run ${exit.command} (undelivered messages dropped, history kept).`:'';
  if(rearmPending&&(code==='agy_previous_unresolved'||code==='agy_recovery_close_unverified')){
    const cause=code==='agy_previous_unresolved'
      ?{zh:`上次对 ${name} 的启动或关闭还没确认完成。`,en:`Last start or stop of ${label} unconfirmed.`}
      :{zh:`nxbridge 还没确认 ${name} 的旧进程已经关闭。`,en:`${label}'s old process has not been confirmed closed.`};
    return{zh:cause.zh+'已收到你的重连请求，消息先留着，确认后会自动重连并接着送。',
      en:cause.en+' Reconnection requested. nxbridge will reconnect and resume delivery once confirmed.'};
  }
  if(code==='agy_previous_unresolved')return{
    zh:`上次对 ${name} 的启动或关闭还没确认完成。为免同一段对话被两个进程同时写，先不重开，发给它的消息都留着。确认后会自动继续。${leave}`,
    en:`Last start or stop of ${label} unconfirmed. Kept closed to avoid two writers. Messages held until confirmed.${skip}`};
  if(code==='agy_recovery_close_unverified'){
    const manual=memberId&&canRearm;
    return{zh:`nxbridge 没能确认 ${name} 的旧进程已经关闭，为免同时跑两份，先不重开，消息都留着。旧进程退出或电脑重启后会自动继续。${manual?'不想等的话，运行 '+command+' 重新连上，消息会接着送。':leave}`,
      en:`Could not verify ${label}'s old process closed. Reopening held to avoid two copies. Messages resume after it exits or a reboot.${manual?' To reconnect now, run '+command+'.':skip}`};
  }
  if(code==='agy_recovery_active_tools'&&heldTools){
    if(rearmPending)return{zh:`${name} 还有工具在运行。已收到重连指令，等确认可以中断后会重新连上。结果不明的消息不会重发。`,
      en:`${label} has a running tool. Reconnection requested and pending safety checks. Unknown deliveries will not be replayed.`};
    if(!heldTools.stale)return{zh:`${name} 还有工具在运行，消息先留着，工具结束后会自动接着送。`,
      en:`${label} has a running tool. Messages held until it ends.`};
    const minutes=Math.floor(Math.max(0,now-heldTools.lastAt)/60000);
    const [age,unit,en]=minutes>=1440?[Math.floor(minutes/1440),'天','d']:minutes>=60?[Math.floor(minutes/60),'小时','h']:[minutes,'分钟','min'];
    return{zh:`${name} 显示一直在执行工具（已 ${age} ${unit}），期间没有任何进展，新消息先留着。工具结束后会自动接着送。${canRearm?'确认可以中断这次工具操作的话，运行 '+command+' 重新连上（聊天记录保留），之后的消息会接着送。当时正在处理、结果不明的那条不会自动重发。':leave}`,
      en:`${label} shows a tool running for ${age}${en} without progress. Messages resume when it ends.${canRearm?' If interrupting that tool is OK, run '+command+' (history kept). Later messages resume. An in-flight message with unknown outcome is not resent automatically.':skip}`};
  }
  if(code==='agy_idle_unverified'&&since!==undefined&&now-since>=600000&&!rearmPending)
    return{zh:`${name} 上一轮是否结束还没确认，新消息先留着。${canRearm?'确认可以中断上一轮的话，运行 '+command+' 重新连上。结果不明的消息不会自动重发。':leave}`,
      en:`${label}'s last turn is unconfirmed. New messages held.${canRearm?' If interrupting it is OK, run '+command+'. Unknown deliveries will not be replayed.':skip}`};
}

export function agyRefusalVisible(at:number|undefined,now:number){
  return at!==undefined&&Number.isFinite(at)&&at>=0&&now>=at&&now-at<QUIET_MS;
}

export function agyReconfigurationText(member:string,memberId?:string):{zh:string;en:string}{
  const command='nxbridge on agy'+(memberId?' --member '+memberId:'');
  return{
    zh:`启动设置变更后，${member} 找不到原会话，消息已保留。如有缺失的历史文件，请放回原处。请恢复原来的账号、启动命令、参数和环境。若仍暂停，请运行 ${command} 重试原会话。`,
    en:`${member} could not find the original session after a launch settings change. Messages held. Ask the user to put any missing history files back in place and restore the original account, command, arguments and environment. If still paused, run ${command} only on the user's request to retry the same session.`,
  };
}

export function agyStatusText(input:AgyStatusInput,profileTool='partner_profile'):{zh:string;en:string}|undefined{
  const {state,code,nextAt,now,member='Gemini',host='agy',recoveryPossible,retryIncidentId,progress,turnFailure,providerPause,recommendedModel,memberId,rearmPending,modelSelectionProtected}=input;

  if(state==='disabled'){
    if(code==='member_disabled')return{en:`${member}: nxbridge off for this member; not woken (re-enable on user's word: set_enabled on, or nxbridge on agy)`,zh:`${member} 的 nxbridge 已关闭，不会被唤醒（在 Claude 窗口输入 /nxbridge on agy、运行 nxbridge on agy，或者告诉 AI 一声，都能重新打开）`};
    return{en:AI_GUIDANCE_TEXT_TABLE.agyHostDisabled(member,host),zh:`${member} 已在设置里关闭（hosts.${host}.enabled=false），不会被唤醒（Claude/Codex 可提案开启，再由你在提出提案的窗口确认；或运行 nxbridge config set hosts.${host}.enabled true）`};
  }
  if(state==='waiting_user'){
    if(code)return{en:`${member}: ${agyReason(code).en}`,zh:`${member} ${agyReason(code).zh}`};
    return{en:`${member}: waits for the user's answer in the originating window`,zh:`${member} 在等你确认一个请求`};
  }

  if(progress){
    const seconds=Math.max(0,Math.floor((now-progress.at)/1000));
    if(seconds>=60){
      const minutes=Math.floor(seconds/60);

      if(minutes>=10)return{en:AI_GUIDANCE_TEXT_TABLE.agyNoProgressStalled(member,minutes),zh:`${member}：已经 ${minutes} 分钟没有新进度。这一轮还在运行，nxbridge 会继续等，不会自动打断。`};
      return{en:`${member}: no new progress for ${minutes} min`,zh:`${member}：已 ${minutes} 分钟没有新进度`};
    }
    if(progress.kind==='submitted')
      return{en:`${member}: turn submitted, awaiting its first progress update`,zh:`${member}：正在处理，还没有进度`};
    const text=AGY_PROGRESS_TEXT[progress.kind];
    return{en:`${member}: ${text.en} (${seconds}s ago)`,zh:`${member}：${text.zh}（${seconds} 秒前）`};
  }
  if(state==='busy'||state==='starting')return;
  const unresolved=agyUnresolved(input);
  if(unresolved)return unresolved;
  const wait=relativeWait(nextAt,now);
  if(input.preparation&&code){
    const reason=agyReason(code);
    return{zh:`${member} 准备消息时遇到问题，尚未发送。${reason.zh}。${nextAt&&nextAt>now?'nxbridge '+wait.zh+'自动重试。':''}`,
      en:`${member} could not prepare the message. Nothing sent. ${reason.en}.${nextAt&&nextAt>now?' Retrying '+wait.en+'.':''}`};
  }

  const failure=turnFailure&&(!code||code===turnFailure.code)?turnFailure:undefined;
  if(failure&&(state==='held'||state==='offline'||state==='ready')){
    if(failure.entry)return launchEntryText(failure.entry,'room');
    if(failure.phase==='open'&&['agy_unavailable','agy_plugin_disabled','agy_protocol_version','agy_resume_unsupported'].includes(failure.code)){
      const reason=agyReason(failure.code);
      return{zh:member+' '+reason.zh+'。消息先留着，恢复后自动接着送。',en:member+': '+reason.en+'. Messages held until available.'};
    }
    if(agyReconfigurationPending(failure,providerPause))return agyReconfigurationText(member,memberId);

    const pause=providerPause&&(failure.at===undefined||providerPause.observedAt===failure.at)?providerPause:undefined;

    const released=(p:ProviderPause|undefined)=>p?.released||p?.resumeAt!==undefined&&p.resumeAt<=now;
    if(pause&&(!released(pause)||pause.kind==='auth_required'&&!pause.released))return agyPauseText(member,pause,failure,now,memberId??'<id>',profileTool,recommendedModel,rearmPending,modelSelectionProtected,input.providerReviewPending);

    if(failure.code==='agy_refusal'&&(state==='ready'||state==='held'&&released(providerPause))){
      if(!agyRefusalVisible(failure.at,now))return;
      const cause=agyFailureCause(failure);return{en:`${member}: ${cause.en}; not auto-resent; new msgs still delivered`,zh:`${member} ${cause.zh}，没有自动重发；新消息照常送给它。`};
    }
    if(failure.code==='agy_refusal'&&state==='offline')return;
    if(pause)return undefined;
  }
  if(state==='held'&&code){
    const held=recoveryPossible?agyUnclearTurnReason(code,recoveryPossible):agyReason(code),reason=agyHoldReason(code,held,rearmPending,retryIncidentId,memberId);
    return{en:`${member}: ${reason.en}`,zh:`${member} ${reason.zh}`};
  }
  if(state!=='offline'&&!(state==='ready'&&code&&nextAt!==undefined))return undefined;

  if(!code)return{en:`${member}: not running; starts when a msg needs it`,zh:`${member} 目前没有运行，有消息给它时会自动启动`};
  if(nextAt===undefined||nextAt<=now){
    const reason=agyReason(code);
    return{en:member+': '+reason.en,zh:member+' '+reason.zh};
  }
  return agyRetryLine(member,code,wait);
}



export type ProviderPauseView=NonNullable<RoomMemberView['provider_pause']>;
const PAUSE_WINDOWS:Record<string,{zh:string;en:string}>={'5h':{zh:'5 小时额度',en:'5h limit'},weekly:{zh:'每周额度',en:'weekly limit'}};

const LONG_PAUSE_MS=6*3_600_000;









export function providerPauseStatusText(pause:ProviderPauseView|undefined,options:{now?:number;member?:{host:Host;id:string}}={}):{zh:string;en:string}|undefined{
  const now=options.now??Date.now(),at=pause?.resumeAt;
  if(!pause||pause.kind!=='quota'&&pause.kind!=='spend_cap'||typeof at!=='number'||!Number.isFinite(at)||at<=now)return undefined;

  const account=pause.scope==='account',zhScope=(text:string)=>account?'所在账号的'+(/^[A-Za-z0-9]/.test(text)?' ':'')+text:text,enScope=account?'account ':'';
  const spend=pause.windowLabel==='spend_limit'||pause.kind==='spend_cap',window=PAUSE_WINDOWS[pause.windowLabel??''];
  const cause=pause.windowLabel==='spend_limit'?{zh:zhScope('额外用量到了消费上限'),en:`${enScope}extra-usage spend cap hit`}
    :spend?{zh:zhScope('预付余额或消费上限用完了'),en:`${enScope}prepaid balance or spend cap used up`}
    :pause.modelGroup?{zh:zhScope(`${clip(pause.modelGroup,60)} 这组模型的额度用完了`),en:`${enScope}${clip(pause.modelGroup,60)} model-group quota used up`}
    :{zh:zhScope(`${window?.zh??'额度'}用完了`),en:`${enScope}${window?.en??'usage limit'} hit`};
  const clock=resumeClock(at,now),held=pause.heldCount>0?pause.heldCount:0;
  const zh=held?`${cause.zh}；发来的 ${held} 条消息先存着，约 ${clock.zh} 起恢复投递。`:`${cause.zh}；约 ${clock.zh} 起恢复投递，在这之前发来的消息先存着。`;
  const en=`${cause.en}; ${held?held+' msgs':'msgs'} held, delivery resumes ${clock.en}`;
  const member=options.member;
  if(!member||!spend&&at-now<=LONG_PAUSE_MS)return{zh,en};
  const command=`nxbridge on ${member.host} --member ${member.id}`;
  return{zh:`${zh}已经提前解决（比如${spend?'调高了上限':'升级了套餐'}）的话，运行 ${command} 可以马上恢复投递。`,
    en:`${en}; fixed early -> on user's word resume now: ${command}`};
}



export interface AcpToolCall {title?:unknown;kind?:unknown;locations?:unknown;rawInput?:unknown}
const KIND_ZH:Record<string,string>={read:'读取文件',edit:'修改文件',delete:'删除文件',move:'移动文件',search:'搜索',execute:'运行命令',think:'思考',fetch:'联网获取',switch_mode:'切换模式',other:'执行一项操作'};
const record=(value:unknown):Record<string,unknown>|undefined=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
const firstString=(input:Record<string,unknown>|undefined,keys:readonly string[])=>{
  for(const key of keys){const value=input?.[key];if(typeof value==='string'&&value.trim())return value;if(Array.isArray(value)&&value.length&&value.every(item=>typeof item==='string'))return value.join(' ');}
  return undefined;
};
const MAX_PATHS=3;




export function permissionSummary(value:AcpToolCall|unknown):{title:string;detail:string}{
  const toolCall:AcpToolCall=record(value)??{};
  const kind=typeof toolCall.kind==='string'?toolCall.kind:'other',input=record(toolCall.rawInput);
  const title=KIND_ZH[kind]??KIND_ZH.other!;
  const lines:string[]=[];
  const command=firstString(input,['command','cmd','commandLine']);
  if(command)lines.push(clip(command));
  const paths=Array.isArray(toolCall.locations)?toolCall.locations.map(item=>record(item)?.path).filter((path):path is string=>typeof path==='string'&&!!path.trim()):[];
  const inputPath=firstString(input,['file_path','path','absolute_path','filePath','source','destination']);
  if(!paths.length&&inputPath)paths.push(inputPath);
  if(paths.length)lines.push((command?'文件：':'')+paths.slice(0,MAX_PATHS).map(path=>clip(path,160)).join('、')+(paths.length>MAX_PATHS?` 等 ${paths.length} 个`:''));
  const url=firstString(input,['url','uri']);if(url)lines.push(clip(url));
  const query=firstString(input,['query','pattern','search']);if(query)lines.push('查找：'+clip(query,120));
  const dir=firstString(input,['cwd','dir_path','directory','workdir']);if(dir)lines.push('目录：'+clip(dir,160));

  const hostTitle=typeof toolCall.title==='string'?clip(toolCall.title,160):'';
  if(hostTitle&&!lines.some(line=>line.includes(hostTitle)))lines.push(lines.length?'说明：'+hostTitle:hostTitle);
  if(!lines.length&&input){const keys=Object.keys(input).slice(0,6);if(keys.length)lines.push('参数：'+keys.map(key=>clip(key,40)).join('、'));}
  return{title,detail:lines.join('\n')};
}


export function permissionMessage(member:string,toolCall:AcpToolCall|unknown):string{
  const {title,detail}=permissionSummary(toolCall);
  return detail?`${member} 想${title}：${detail}`:`${member} 想${title}`;
}

export const PERMISSION_FIELD_TITLE='你的决定';

const OPTION_ZH:Record<string,string>={allow_once:'允许这一次',allow_always:'以后都允许',reject_once:'这次不允许',reject_always:'以后都不允许'};

export function optionLabelZh(kind:unknown,name:unknown):string{
  const known=typeof kind==='string'?OPTION_ZH[kind]:undefined,label=typeof name==='string'&&name.trim()?clip(name,60):undefined;
  if(known&&label)return label===known?known:`${label}（${known}）`;
  return known??label??'其他选项';
}

export function permissionOptionLabels(options:readonly {kind?:unknown;name?:unknown}[]):string[]{
  const labels=options.map(option=>optionLabelZh(option.kind,option.name));
  return labels.map((label,index)=>labels.indexOf(label)===labels.lastIndexOf(label)?label:label+' '+(index+1));
}






export function agyEnrollmentStatusText(members:readonly {name:string;host:string;owner?:string;rules_automatic?:boolean;rules_restart?:boolean;rules_gap?:MemberRulesGap;rules_hold?:{en:string;zh:string}}[],joining='Gemini'):{en:string;zh:string}{
  const clauses:Record<string,{en:string;zh:string}>={
    claude:{en:' (next turn)',zh:'（下一轮对话时换上）'},
    codex:{en:' (after that Codex window restarts, starts a new session, or compacts)',zh:'（该 Codex 窗口重开、新会话或压缩上下文后换上）'},

    owned_codex:{en:' (after this background Codex restarts)',zh:'（这个后台 Codex 重启后换上）'},

    owned_codex_auto:{en:' (nxbridge restarts it at idle to pick them up)',zh:'（nxbridge 会在它空闲时自动重启换上）'},

    codex_pending:{en:' (nxbridge applying them automatically)',zh:'（nxbridge 正在自动换上）'},
  };
  const reason=(member:typeof members[number])=>{
    const gap=member.rules_gap;
    if(gap?.code==='unsupported_engine')return gap.version
      ?{en:` (Claude Code ${clip(gap.version)} can't confirm the new rules)`,zh:`（Claude Code ${clip(gap.version)} 无法确认已收到新规则）`}
      :{en:" (Claude Code version unreadable; can't confirm the new rules)",zh:'（读不到 Claude Code 版本，无法确认已收到新规则）'};
    if(gap?.code==='delivery_unverified')return{en:' (rules sent; receipt not confirmed)',zh:'（规则已送出，但没能确认收到）'};
    if(member.rules_hold)return{en:` (${member.rules_hold.en})`,zh:`（${member.rules_hold.zh}）`};
    const owned=member.host==='codex'&&member.owner==='nxbridge';
    const key=owned&&member.rules_restart?'owned_codex_auto':member.host==='codex'&&member.rules_automatic?'codex_pending':owned?'owned_codex':member.host;
    return clauses[key]??{en:'',zh:''};
  };
  const parts=members.map(member=>({name:clip(member.name),reason:reason(member)}));
  const en=parts.map(part=>part.name+part.reason.en).join(', '),zh=parts.map(part=>part.name+part.reason.zh).join('、');
  const waitAuto=!members.some(member=>member.rules_gap||member.rules_hold||
    member.host==='codex'&&!member.rules_automatic&&!(member.owner==='nxbridge'&&member.rules_restart)),name=clip(joining);
  return{en:`${name} joins once every member runs the new rules; waiting on: ${en}; the room works as before meanwhile${waitAuto?', nothing to do':''}`,
    zh:`${name} 要等房间里的成员都换上新规则后才会加入，还在等：${zh}。在这之前房间照常工作${waitAuto?'，你不用做什么':''}。`};
}
const STATE_ZH:Record<string,string>={ready:'就绪',busy:'工作中',needsHuman:'等待用户',offline:'离线',unknown:'未知',paused:'已暂停',starting:'启动中'};
const HOST_LABEL:Record<string,string>={claude:'Claude',codex:'Codex',agy:'Gemini'};
const hostName=(host:unknown)=>typeof host==='string'?HOST_LABEL[host]??host:'成员';
interface MemberView {history_unavailable?:boolean;partner_profile?:ProfileStatus;member_id?:string;name?:string;label?:string;host?:string;owner?:string;state?:string;enabled?:boolean;host_enabled?:boolean;user_window?:string;in_foreground?:boolean;backgroundMode?:string;takeoverCommand?:string;takeover_wait?:unknown;worker?:{phase?:string};launch_failure?:Partial<RoomMemberView['launch_failure']>;launchFailure?:{code?:string;at?:number};mod_reload_restart?:{quiet?:boolean;status_text?:{zh:string}};model?:string;unavailable_recommendations?:readonly string[];claude_context_hold?:{zh:string;en:string};recovery?:MemberRecoveryView;hosting?:MemberHostingView}
interface MemberRecoveryView {state?:string;precondition?:string;error?:string;user_step?:string;next_at?:number;since?:number;action?:string;recycle?:{status_text?:string;action?:string};
  confirmed_stop?:string|{minutes:number;evidence_revision:string};quiet?:boolean;status_text?:{zh:string;en:string}}
interface MemberHostingView {phase?:string;history_recovery?:{fragments?:number};reason?:string;user_step?:string;since?:number;held_unsent?:number;delivery_hold?:{code?:string;status?:string;model?:string;since?:number}}
export interface OpenCandidateMember {
  history_unavailable?:boolean;
  claude_context_hold?:{zh:string;en:string};claude_auto_mode?:{status_text?:{zh:string;en:string}};
  id?:string;member_id?:string;host?:string;owner?:string;state?:string;enabled?:boolean;host_enabled?:boolean;sessionId?:string|null;
  takeover_ready?:boolean;launch_retry_ready?:boolean;interactive?:boolean;session_verified?:boolean;account_verified?:boolean;
  hosting?:MemberHostingView;pause_reason?:string;
  in_foreground?:boolean;user_window?:string;backgroundMode?:string;takeoverCommand?:string;takeover_wait?:unknown;
  worker?:{phase?:string};launchFailure?:{code?:string;at?:number};launch_failure?:MemberView['launch_failure'];recovery?:MemberRecoveryView;
}
export interface StatusProblem extends StatusVisibility {member_id?:string;message_ids?:readonly string[];code?:string;phase?:string;owner:'user'|'auto'|'ai';zh:string;en:string}
export interface AgyEnrollmentView {state:'waiting_rules';owner:'user'|'auto';status_text:Pick<StatusProblem,'zh'|'en'>;since?:number;plan_id?:string}
export const agyEnrollmentUnverified=(memberId:string)=>({
  owner:'user',
  status_text:{zh:`加 Gemini 的计划还在，但暂时没能核对当前的房间成员，所以还没接着加入。要重新选择，运行 nxbridge room grow --member ${memberId}。`,
    en:`The plan to add Gemini is kept, but current room members could not be verified, so enrollment has not continued. To choose again, run nxbridge room grow --member ${memberId}.`},
} as const);
export interface StatusBarLines {user?:string;info?:string}
export const STATUS_EN={

  room:(id:string,paused:boolean,self:string,host:string)=>`room ${id}${paused?' (paused)':''}; self ${self} (${host})`,

  member:(address:string,host:string,window:ReturnType<typeof roomMemberWindow>,state:string,enabled:boolean,id:string,open?:string,model?:string|null,effort?:string|number)=>
    `nxbridge:${address} (${host}, ${window??'window=unknown'}, ${state}${enabled?'':', disabled'}, id=${id}${open?'; open: \`'+open+'\`':''}; model=${model??'unknown'}${effort===undefined?'':'; effort='+effort})`,

  recovery:(state:string,code?:string,step?:string)=>`recovery ${state}${code?' ('+code+')':''}${step?'; user_step: '+JSON.stringify(step):''}`,

  hosting:(phase:string,reason?:string,step?:string)=>`hosting ${phase}${reason?' ('+reason+')':''}${step?'; user_step: '+JSON.stringify(step):''}`,

  failed:(cause:string)=>`last turn failed (${cause})`,
};
export const roomPauseStatusText=(id:string)=>`房间已暂停（在终端运行 nxbridge room resume --room ${id} 恢复）`;
export const statusBarMore=(count:number)=>`（另有 ${count} 项见 /nxbridge）`;
export {memberIsForeground};

export function roomMemberWindow(member:OpenCandidateMember):'fg'|'bg'|undefined{
  if(memberIsForeground(member))return 'fg';
  if(member.user_window==='background'||member.host==='agy'&&member.owner==='nxbridge')return 'bg';
}

export function memberOpenCommand(member:OpenCandidateMember,options:{paused?:boolean;retryLaunch?:boolean}={}):string|undefined{
  const id=member.id??member.member_id;
  if(!id||member.history_unavailable||options.paused||member.enabled===false||member.host_enabled===false||member.takeover_wait||memberIsForeground(member))return undefined;

  const first=options.retryLaunch&&member.launch_retry_ready&&member.host==='codex'&&member.sessionId===null;
  if(!first&&(member.takeover_ready===false||member.sessionId===null||!member.takeover_ready&&!member.takeoverCommand))return undefined;
  if(member.claude_context_hold||member.claude_auto_mode?.status_text||member.pause_reason==='restart_incomplete'||
    ['blocked','window_closed','awaiting_window'].includes(member.hosting?.phase??'')||
    ['session_conflict','legacy_takeover_unverified','restart_profile_unverified'].includes(member.hosting?.delivery_hold?.code??'')||
    ['session_conflict','legacy_takeover_unverified','restart_profile_unverified'].includes(member.recovery?.precondition??''))return undefined;
  if(member.recovery?.state==='exhausted'||member.recovery?.precondition==='claude_release_unresolved'||claudeRecoveryPending(member.recovery))return undefined;
  if(!options.retryLaunch&&(member.launchFailure?.code??member.launch_failure?.code))return undefined;
  if(member.owner!=='nxbridge')return undefined;
  if(member.host!=='codex'&&member.host!=='claude'&&member.host!=='agy')return undefined;
  return `nxbridge open ${member.host} --member ${id}${member.host!=='codex'&&(member.state==='busy'||member.state==='needsHuman')?' --interrupt':''}`;
}

const AUTO_WAIT_PRECONDITIONS=new Set(['owned_subscription_waiting_idle','owned_subscription_waiting','takeover_unverified','restart_profile_pending_tail','history_read_unverified','claude_session_unverified','claude_policy_unverified','session_busy','runtime_workload_active']);
export const recoveryRecheckScheduled=(view:Pick<MemberRecoveryView,'next_at'|'recycle'>|undefined)=>
  !view?.recycle&&typeof view?.next_at==='number'&&Number.isFinite(view.next_at)&&view.next_at>0&&view.next_at<Number.MAX_SAFE_INTEGER;
export const recoveryAutoWait=(code:string|undefined,view?:Pick<MemberRecoveryView,'next_at'|'recycle'>)=>
  AUTO_WAIT_PRECONDITIONS.has(code??'')||(['codex_socket_idle_unverified','runtime_workload_unverified'].includes(code??'')&&recoveryRecheckScheduled(view));

export const recoveryOwnsLaunchStep=(view:MemberRecoveryView|undefined)=>
  ['recovering','blocked','unknown','exhausted'].includes(view?.state??'');
export const recycleWaitStatus=(view:MemberRecoveryView|undefined)=>
  view?.precondition==='codex_recycle_waiting'||view?.precondition==='codex_recycle_census'||view?.precondition==='codex_recycle_census_expired';
export const claudeRecoveryPending=(view:MemberRecoveryView|undefined)=>
  !view?.recycle&&(view?.state==='blocked'||view?.state==='unknown'||view?.state==='recovering')&&
  (view.precondition==='claude_native_recovery_waiting'||view.precondition==='claude_child_pending');

export function stripStatusSelfPointer(step:string|undefined):string|undefined{
  if(!step)return undefined;
  let text=step.trim();
  if(!text)return undefined;
  text=text.replace(/^运行\s+nxbridge status\s+核对上次启动结果[；;]\s*/,'');
  text=text.replace(/^运行\s+nxbridge status\s+核对原消息的接收情况[；;]\s*/,'原消息接收情况待核对；');
  text=text.replace(/[。.]\s*运行\s+nxbridge status\s+查看[。.]?$/,'。');
  text=text.replace(/（运行\s+nxbridge status\s+查看）/g,'');
  text=text.replace(/^运行\s+nxbridge status\s+查看(?:原因|详情)?[。.]?$/,'');
  text=text.replace(/；详情见\s+nxbridge status(?=）|[。.]?$)/g,'');
  return text.trim()||undefined;
}

export function memberRecoveryHostingLines(member:{host?:string;owner?:string;recovery?:MemberRecoveryView;hosting?:MemberHostingView}):string[]{
  const lines:string[]=[],who=member.owner==='nxbridge'?`后台 ${hostName(member.host)}`:hostName(member.host),r=member.recovery,h=member.hosting;

  const inner=(text:string)=>text.replace(/[。.；;]+$/,'');
  if(claudeRecoveryPending(r)||recycleWaitStatus(r)){
    const step=r?.status_text?.zh??r?.user_step;
    if(!r?.quiet&&step)lines.push(step);
  }else if(r?.precondition==='claude_release_unresolved'&&(r.state==='blocked'||r.state==='unknown')&&!r.recycle?.status_text){
    lines.push(CLAUDE_LAUNCH_DIAGNOSTICS.unresolved.zh+(stripStatusSelfPointer(r.user_step)??''));
  }else if(r?.state==='recovering'){
    lines.push(`后台 ${hostName(member.host)} 正在自动恢复。`);
  }else if(r?.state==='exhausted'){
    lines.push(...[`后台 ${hostName(member.host)} 暂时没能恢复。`,r.error,r.action==='retry'?'成员可以再试一次，稍后也会自动重试。':stripStatusSelfPointer(r.user_step)].filter((value):value is string=>Boolean(value&&value.trim())));
  }else if(r?.state==='blocked'){
    if(r.recycle?.status_text){
      const text=stripStatusSelfPointer(r.recycle.status_text);if(text)lines.push(text);
    }else if(claudeRootDiagnostic(r.precondition)){
      lines.push(launchFailureText(r.precondition)!.zh);
    }else if(recoveryAutoWait(r.precondition,r)){
      lines.push(stripStatusSelfPointer(r.user_step)??`后台 ${hostName(member.host)} 正在等待自动恢复${r.error?`（${inner(r.error)}）`:''}，消息已保留。`);
    }else{

      const raw=stripStatusSelfPointer(r.user_step),step=raw&&r.precondition==='trust_required'?raw+'；信任后 nxbridge 会自动接着恢复':raw;
      lines.push(...[`后台 ${hostName(member.host)} 自动恢复暂停${r.error?`：${r.error}`:'。'}`,step].filter((value):value is string=>Boolean(value&&value.trim())));
    }
  }else if(r?.state==='unknown'){
    if(r.recycle?.status_text){
      const text=stripStatusSelfPointer(r.recycle.status_text);if(text)lines.push(text);
    }else{
      const step=stripStatusSelfPointer(r.user_step);
      lines.push(...[`后台 ${hostName(member.host)} 上次恢复结果未确认${r.error?`（${inner(r.error)}）`:''}；确认前不会重复启动。`,step].filter((value):value is string=>Boolean(value&&value.trim())));
    }
  }
  if(h){
    const step=stripStatusSelfPointer(h.user_step);
    if(h.phase==='blocked'){

      lines.push(step?`${who} 会话交接暂停：${step}`:h.delivery_hold?.status?`${who} 会话交接暂停：${h.delivery_hold.status}`:
        h.reason==='session_conflict'?`${who} 会话交接暂停：同一个会话另有窗口或进程在用，消息先保留。`:`${who} 会话交接暂停，消息先保留。`);
    }else if(step){
      lines.push(step);
    }else if(h.phase==='window_closed'||h.phase==='awaiting_window'){
      lines.push(h.delivery_hold?.status??`${who} 正在等待原窗口重新打开。`);
    }
  }
  return lines;
}
export function managedClaudeContextHold(name:string,open:string){
  return{
    zh:`后台 Claude「${name}」切换会话后，nxbridge 没能确认它现在用的是哪个会话，为免消息送错地方先停着，消息都留着。在交互终端运行 ${open} 重新打开原会话。确认连接后会接着送。`,
    en:`Background Claude "${name}" switched sessions. Run ${open} in an interactive terminal to reopen the original conversation. Delivery resumes after verification.`,
  };
}
export function managedClaudeWriteHold(name:string,exit:{command:string;kind:'pair'|'room'}){
  const room=exit.kind==='room';
  return{
    zh:`后台 Claude「${name}」还有一次写入没确认完成，为免同一段对话被写两次，先不重开，消息都留着。确认完成后会自动继续；不想等的话，运行 ${exit.command} ${room?'让它退出房间':'解除配对'}（没送到的消息作废，聊天记录保留）。`,
    en:`Background Claude "${name}" has an unconfirmed write. Messages wait to avoid a duplicate. To ${room?'leave the room':'unpair'}, run ${exit.command}. Unsent messages expire. Chat history stays.`,
  };
}

const fallbackText=(member:MemberView)=>{
  const fields=member.unavailable_recommendations??[],model=fields.includes('model'),effort=fields.includes('effort');
  if(!model&&!effort)return undefined;
  return`没有可用的推荐${model&&effort?'模型和推理强度':model?'模型':'推理强度'}，沿用当前设置${model&&member.model?`（${member.model}）`:''}`;
};




const LAUNCH_FAILURE_TEXT:Record<string,{en:string;zh:string}>={
  claude_bypass_root_env:{zh:CLAUDE_LAUNCH_DIAGNOSTICS.rootEnvironment.zh+'原消息已保留。',
    en:CLAUDE_LAUNCH_DIAGNOSTICS.rootEnvironment.en+' Messages are saved. Do not resend.'},
  claude_bypass_root_unsupported:{zh:CLAUDE_LAUNCH_DIAGNOSTICS.rootUnsupported.zh+'原消息已保留。',
    en:CLAUDE_LAUNCH_DIAGNOSTICS.rootUnsupported.en+' Messages are saved. Do not resend.'},
  launch_owner_unverified:{zh:'启动失败：无法通过启动父链核实原生进程的归属。请检查自定义启动命令是否只启动一个宿主。',en:'Launch failed. The process owner could not be verified. Check that the custom command starts a single host.'},
  launch_probe_unavailable:LAUNCH_VERSION_PROBE_TEXT.unavailable,
  claude_launch_unverified:CLAUDE_LAUNCH_DIAGNOSTICS.identityUnverified,
  claude_start_pending:CLAUDE_LAUNCH_DIAGNOSTICS.pending,
  claude_release_unresolved:CLAUDE_LAUNCH_DIAGNOSTICS.unresolved,
  process_identity_unknown:{zh:'暂时没能确认这个后台进程是不是 nxbridge 启动的那一个。',en:'The background process could not be verified as the one started by nxbridge.'},
  formation_origin_changed:{en:'not started: the window that formed the room left it or changed owner; check the room members (adding this host again starts a new member)',
    zh:'没有启动：组房间的那个窗口已离开房间或换了归属；请查看房间成员（需要的话重新加成员，那会是新的成员）'},
  formation_origin_disabled:{en:'waiting: nxbridge is off for the window that formed the room; turning it back on continues the start',
    zh:'等待中：组房间的那个窗口关闭了 nxbridge；重新打开后会继续启动'},
  formation_activation_held:{en:'waiting: start held while this member or the room is paused; resuming continues it',
    zh:'等待中：这个成员或房间暂停了，恢复后会继续启动'},
  formation_permission_changed:{en:'starting: permissions became stricter; retrying automatically with the stricter setting',
    zh:'启动中：权限设置变严了，nxbridge 会按更严的设置自动重试'},
  autonomous_policy_unavailable:{en:"Codex refused the background settings. No work submitted. The user can check policy or update Codex.",
    zh:'没有启动：Codex 不接受后台运行设置。请核对管理策略或更新 Codex。'},
  creation_evidence_missing:{en:'The launch is unconfirmed. nxbridge cannot verify process ownership or exit yet. Work is saved. It will wait for the original session to reappear or its exit to be verified without starting a duplicate. Other windows are unaffected.',
    zh:'还没确认后台是否已启动，暂时无法核实进程归属或退出情况。工作已保留，等原会话重新出现或确认它已退出，不会重复启动。其他窗口不受影响。'},
  session_unverified:{en:"Launch unverified. Waiting for native session evidence. Work kept. No duplicate launch.",
    zh:'启动结果不明：还没核验到原会话，工作已保留，nxbridge 不会另建一个。'},
};

export function pairLaunchFailureText(code:string,command:string,detail?:string,claude?:NonNullable<RoomMemberView['launch_failure']>['claude']){
  const known=claudeLaunchGuidance(code,claude)??(Object.hasOwn(LAUNCH_FAILURE_TEXT,code)?LAUNCH_FAILURE_TEXT[code]:undefined);
  if(claudeRootDiagnostic(code)||isClaudeCreationDiagnostic(code)||launchUnconfirmed(code))return known!;
  const reason=detail?.trim().replace(/^启动失败[：:]\s*/,'').replace(/[。.]+$/,'');
  const zh=known?.zh??(reason?'启动失败：'+reason+'。':'启动失败，未能取得具体原因。');
  const en=known?.en??`Launch failed (${code}).`;
  return{zh:zh+'消息已保留。处理后请运行 '+command+' 重试。',
    en:en+(!known&&reason?' Diagnostic: '+reason+'.':'')+' Messages are saved. After correcting the cause, the user can retry with '+command+'.'};
}

export function launchFailureText(code:string|undefined,roomId?:string,member?:Pick<MemberView,'member_id'|'host'|'name'|'launch_failure'>&{exit?:RecoveryExit}):{en:string;zh:string}|undefined{
  if(!code)return undefined;
  if(member?.launch_failure?.entry)return launchEntryText(member.launch_failure.entry,roomId?'room':undefined);
  if(code==='original_home_changed'){
    const retry=roomId&&member?.launch_failure?.next_at&&member.launch_failure.next_at<Number.MAX_SAFE_INTEGER;
    return{zh:'这个会话的配置目录或登录方式和当初记下的不一致了（可能已指向另一个登录）。为免用错账号，nxbridge 没有启动它，消息和工作都已保留。'+
      (retry?'恢复原来的配置目录和登录方式后，房间启用期间 nxbridge 会自动重试。如果是有意更换的，请在 Claude 或 Codex 自己的窗口里打开那个会话。':
        '如果是误改，请先恢复原来的配置目录和登录方式。请在 Claude 或 Codex 自己的窗口里重新打开那个会话。'),
      en:'The session’s config directory or login method no longer matches the original. Launch stopped to avoid using the wrong account. Messages and work are saved. '+
        (retry?'Restore the original directory and login method. nxbridge retries automatically while the room is enabled. For an intentional move, reopen the session in Claude or Codex.':
          'Restore the original directory and login method unless the change was intentional. Then reopen the session in Claude or Codex.')};
  }
  const guidance=claudeLaunchGuidance(code,member?.launch_failure?.claude,undefined,member?.name);
  if(guidance&&code!=='claude_creation_exhausted'){
    if(code!=='claude_bypass_consent_required')return guidance;
    return{zh:guidance.zh+'原消息已保留。'+(roomId?'房间启用时，确认后会自动继续。':''),
      en:guidance.en+' Messages are saved.'+(roomId?' Verification continues automatically in an enabled room.':'')};
  }
  if(code==='autonomous_policy_unavailable'&&roomId){
    const base=LAUNCH_FAILURE_TEXT.autonomous_policy_unavailable!;
    return{zh:base.zh+'房间启用期间，nxbridge 会按原设置自动重试，保留原成员和原任务。',
      en:base.en+' While the room is enabled, nxbridge retries with backoff for the same member and work.'};
  }
  const copy=guidance??LAUNCH_FAILURE_TEXT[code]??{en:`Launch did not complete (${code}).`,zh:'暂时没有启动成功。'};
  if(!member?.member_id)return copy;
  const exit=member.exit??(roomId?{kind:'room' as const,command:`nxbridge room leave --room ${roomId} --member ${member.member_id}`}:undefined);
  if(!exit)return copy;
  if(code==='claude_release_unresolved'||code==='claude_creation_exhausted'){
    const step=claudeReplacementStep(code,exit);
    return{zh:copy.zh+step.zh,en:copy.en+' '+step.en};
  }
  if(!launchIdentityWait(code))return copy;
  const name=hostName(member.host),next=exit.kind==='room'?{zh:`之后再加一个新的 ${name} 成员。`,en:` Then add a new ${name} member.`}:undefined;
  return{zh:copy.zh+'要结束等待，'+exitWaitingStep(exit)+(next?.zh??''),en:copy.en+' To end the wait, '+exitWaitingStep(exit,false)+'.'+(next?.en??'')};
}
interface NativeRequestView {kind?:string;expires_at?:number;label?:string;tool_only?:boolean}

const memberName=(member:MemberView)=>{const name=statusMemberName(member),host=hostName(member.host);return name.toLowerCase()===host.toLowerCase()?name:`${name}（${host}）`;};
const memberRoleLabel=(member:MemberView,self:boolean)=>{
  if(self)return '本窗口';
  const window=roomMemberWindow(member);
  return window==='fg'?'成员（窗口）':window==='bg'?'成员（后台）':'成员';
};
const memberLine=(member:MemberView,agy:string|undefined,self:boolean,roomId?:string,projected=false)=>{const failure=projected||recoveryOwnsLaunchStep(member.recovery)?undefined:launchFailureText(member.launch_failure?.code,roomId,member)?.zh,refresh=projected||member.mod_reload_restart?.quiet?undefined:member.mod_reload_restart?.status_text?.zh;return`${memberRoleLabel(member,self)}：${memberName(member)} · ${STATE_ZH[member.state??'']??member.state??'未知'}${member.enabled===false?' · nxbridge 已关闭':''}${agy?' · '+agy:''}${refresh?' · '+refresh:failure?' · '+failure:''}${fallbackText(member)?' · '+fallbackText(member):''}`;};
const agyText=(agy:any,member:MemberView,now:number)=>agy&&member.host==='agy'&&(!agy.memberId||agy.memberId===member.member_id)?agyStatusText({
  state:agy.state,code:agy.code,nextAt:agy.nextAt,now,member:member.label??member.name??'Gemini',host:member.host,
  recoveryPossible:agy.recoveryPossible,progress:agy.progress,
  since:agy.since,heldTools:agy.heldTools,canRearm:agy.canRearm,exit:agy.exit,preparation:agy.preparation,
  turnFailure:agy.turnFailure,providerPause:agy.providerPause,recommendedModel:agy.recommendedModel,memberId:agy.memberId??member.member_id,rearmPending:agy.rearmPending,retryIncidentId:agy.retryIncidentId,modelSelectionProtected:agy.modelSelectionProtected,providerReviewPending:agy.providerReviewPending,
})?.zh:undefined;

export function nativeRequestLines(requests:readonly NativeRequestView[]|undefined,now:number):string[]{
  const counts=new Map<string,number>();
  for(const request of requests??[])if(!request.tool_only&&(!request.expires_at||request.expires_at>now)){const name=request.label??'房间成员';counts.set(name,(counts.get(name)??0)+1);}
  return[...counts].map(([name,count])=>`${name} 有 ${count} 个请求等你在本窗口确认`);
}

interface QuestionRow {user_routing?:{state?:string;member_id?:string;same_window?:boolean;reason?:string;tool_only?:boolean;surface?:string;plain_text_relay?:boolean;mod?:string;manual_reload?:boolean};expires_at?:string;userAudience?:string;userRouting?:{state?:string;origin?:{peerId?:string};resumeOnHuman?:number;reason?:string;toolOnly?:boolean;surface?:string;plainTextRelay?:boolean;mod?:string;manualReload?:boolean};expiresAt?:number}

export function questionRoutingLines(questions:readonly QuestionRow[]|undefined,members:readonly MemberView[],now:number,selfId?:string):string[]{
  const held=new Map<string,{reason:string;where:string;toolOnly:boolean;surface?:string;mod?:string;manualReload?:boolean;plainTextRelay:boolean;dates:number[]}>(),routed=new Map<string,number>(),fullForms=new Set<string>();
  for(const q of questions??[]){
    const state=q.user_routing?.state??q.userRouting?.state,expires=typeof q.expiresAt==='number'?q.expiresAt:q.expires_at?Date.parse(q.expires_at):NaN;
    if(Number.isFinite(expires)&&expires<=now)continue;
    const id=q.user_routing?.member_id??q.userRouting?.origin?.peerId,member=members.find(item=>item.member_id===id);
    const where=id&&id===selfId?'本窗口':member?memberName(member):'你的窗口';
    const reason=q.user_routing?.same_window||q.userRouting?.resumeOnHuman?'same_window':
      q.user_routing?.reason??q.userRouting?.reason??'user_window_unavailable';
    const toolOnly=!!(q.user_routing?.tool_only||q.userAudience==='forward'&&q.userRouting?.toolOnly);
    const plainTextRelay=!!(q.user_routing?.plain_text_relay||q.userRouting?.plainTextRelay),surface=q.user_routing?.surface??q.userRouting?.surface,mod=q.user_routing?.mod??q.userRouting?.mod;
    if(reason==='form_shape_unsupported'&&!plainTextRelay)continue;
    if(toolOnly&&(state==='routed'||q.user_routing?.same_window||q.userRouting?.resumeOnHuman)){
      fullForms.add(where);continue;
    }
    if(state==='held'||plainTextRelay){
      const manualReload=surface==='claude'&&(!mod||mod==='missing')?q.user_routing?.manual_reload??q.userRouting?.manualReload:undefined;
      const key=JSON.stringify([reason,reason==='window_form_unavailable'||plainTextRelay?where:'',toolOnly,surface,mod,manualReload,plainTextRelay]);
      const group=held.get(key)??{reason,where,toolOnly,surface,mod,manualReload,plainTextRelay,dates:[]};
      group.dates.push(expires);held.set(key,group);
    }
    else if(state==='routed'){
      routed.set(where,(routed.get(where)??0)+1);
    }
  }
  const lines=[...routed].map(([where,count])=>where==='本窗口'?`${count} 个要你决定的问题在本窗口等你回答`:`${count} 个要你决定的问题已转到 ${where}，请在那个窗口里回答`);
  for(const where of fullForms)lines.push(`有问题需要你决定，已保存。在${where==='本窗口'?'这个窗口里':` ${where} 窗口里`}发一句话（比如“继续”），就会弹出完整的问题。`);
  for(const {reason,where,toolOnly,surface,mod,manualReload,plainTextRelay,dates} of held.values()){
    const first=Math.min(...dates.filter(Number.isFinite));
    const until=Number.isFinite(first)?`（${relativeWait(first,now).zh}过期）`:'';
    const prefix=dates.length===1?'问题已保存':`${dates.length} 个问题已保存`;
    if(reason==='window_form_unavailable'||plainTextRelay){
      const beginning=where==='本窗口'?`有 ${dates.length} 个要你决定的问题`:`有 ${dates.length} 个要你决定的问题在等 ${where}`;
      if(surface==='claude'&&!plainTextRelay){
        lines.push(`${beginning}：${claudeQuestionHint(where==='本窗口',mod,toolOnly,manualReload)}${until}`);
      }else lines.push(`${beginning}：那个窗口显示不了问题表单，${plainTextRelay?'已请它在你下次和它说话时直接问你':'暂时没法弹出'}${until}`);
      continue;
    }
    lines.push(reason==='same_window'?`${prefix}，你回到那个窗口时再问${until}`:
      reason==='native_form_unavailable'?`${prefix}，但显示不了表单；需要提问的 AI 换种方式重新问${until}`:
      `${prefix}，暂未发送。请在继续对话的窗口重新提出${until}`);
  }
  return lines;
}




export function formatRoomStatus(status:any,now=Date.now()):string{
  const members:MemberView[]=Array.isArray(status?.members)?status.members:[],selfId=status?.self_member_id??status?.self?.id;
  const selfPeer=status?.self&&typeof status.self==='object'?status.self:undefined;
  const mergeSelf=(member:MemberView)=>member.member_id===selfId&&selfPeer
    ?{...member,owner:member.owner??selfPeer.owner,in_foreground:member.in_foreground??selfPeer.in_foreground,
      takeoverCommand:member.takeoverCommand??selfPeer.takeoverCommand,recovery:member.recovery??selfPeer.recovery,hosting:member.hosting??selfPeer.hosting}
    :member;
  const ordered=[...members.filter(member=>member.member_id===selfId),...members.filter(member=>member.member_id!==selfId)].map(mergeSelf);
  const roomId=typeof status?.room?.id==='string'&&status.room.id?status.room.id:undefined;
  const paused=Boolean(status?.room?.paused);
  const problems:StatusProblem[]|undefined=Array.isArray(status?.problems)?status.problems:undefined;
  const formation=!problems?formationStatusProblem(status?.formation_plan??selfPeer?.formation_plan,
    status?.agy_enrollment??selfPeer?.agy_enrollment,now):undefined;
  const renderMember=(member:MemberView)=>{
    const self=member.member_id===selfId;
    const id=member.member_id?` · ID ${member.member_id}`:'';
    const open=self?undefined:memberOpenCommand(member,{paused});
    const agy=!problems?agyText(status?.agy,member,now):undefined;
    return memberLine(member,agy,self,roomId,Boolean(problems))+id+(open?` · 转前台：${open}`:'');
  };
  return[
    `房间（${members.length} 人${roomId?` · ${roomId}`:''}）${paused&&!problems?` · 已暂停（运行 nxbridge room resume --room ${roomId??'<房间 ID>'} 恢复）`:''}`,
    ...ordered.filter(member=>!member.history_unavailable).map(renderMember),
    ...(problems?statusProblemLines(problems,ordered):ordered.flatMap(member=>[
      ...(member.claude_context_hold?[member.claude_context_hold.zh]:[]),...memberRecoveryHostingLines(member),...legacyProfileLines(member,now),
    ])),
    ...nativeRequestLines(status?.native_requests,now),
    ...questionRoutingLines(status?.questions,members,now,selfId),
    ...(problems?[]:status?.expired_question_notices??[]),
    ...(status?.room_notice_pending?['有房间提醒待取，继续当前会话时会提示取件。']:[]),
    ...(formation&&!formation.quiet?[formation.zh]:[]),
    ...(status?.outbound?.status_text?.zh?[status.outbound.status_text.zh]:[]),
  ].join('\n');
}
export function statusNamesMember(text:string,member:Pick<MemberView,'name'|'host'|'owner'|'label'>):boolean{
  return [statusMemberName(member),member.name].some(name=>name&&
    (text.includes('「'+name+'」')||text.includes(name+'（'+hostName(member.host)+'）')));
}
export function statusProblemLines(problems:readonly StatusProblem[],members:readonly MemberView[]):string[]{
  const byId=new Map(members.map(member=>[member.member_id,member]));
  return visibleStatusProblems(problems).map(problem=>{
    const member=problem.member_id&&byId.get(problem.member_id);
    if(!member)return problem.zh;
    return statusNamesMember(problem.zh,member)?problem.zh:memberName(member)+'：'+problem.zh;
  });
}
interface GlobalRoomPeer {
  id:string;cwd?:string;owner?:string;state?:string;enabled?:boolean;host_enabled?:boolean;sessionId?:string|null;
  permission_facts?:{launch_restriction?:{message:string}};
  takeover_wait?:unknown;
  partner_profile?:MemberView['partner_profile'];
  in_foreground?:boolean;user_window?:string;worker?:{phase?:string};launchFailure?:{code?:string};
  takeoverCommand?:string;recovery?:MemberRecoveryView;hosting?:MemberHostingView;
}

export function formatGlobalRoomRows(rooms:readonly any[]|undefined,peers:readonly GlobalRoomPeer[]=[],now=Date.now()):string[]{
  return(rooms??[]).map((room,index)=>{
    const members:MemberView[]=Array.isArray(room?.members)?room.members:[];
    const cwd=members.map(member=>peers.find(peer=>peer.id===member.member_id)?.cwd).find(Boolean);
    const roomId=typeof room?.id==='string'&&room.id?room.id:undefined;
    const paused=Boolean(room?.paused);
    const problems:StatusProblem[]|undefined=Array.isArray(room?.problems)?room.problems:undefined;
    const enrollment=!problems?formationStatusProblem(undefined,room?.agy_enrollment,now):undefined;
    const merged=members.map(member=>{
      const peer=peers.find(item=>item.id===member.member_id);
      return{member,peer,combined:{...member,sessionId:peer?.sessionId,partner_profile:member.partner_profile??peer?.partner_profile,owner:member.owner??peer?.owner,state:peer?.state??member.state,
        enabled:member.enabled!==false&&peer?.enabled!==false,host_enabled:member.host_enabled??peer?.host_enabled,
        in_foreground:member.in_foreground??peer?.in_foreground,user_window:member.user_window??peer?.user_window,
        worker:member.worker??peer?.worker,launchFailure:member.launchFailure??peer?.launchFailure,takeover_wait:peer?.takeover_wait??member.takeover_wait,
        takeoverCommand:member.takeoverCommand??peer?.takeoverCommand,recovery:member.recovery??peer?.recovery,hosting:member.hosting??peer?.hosting}};
    });
    const roomMemberLine=({member,combined,peer}:typeof merged[number])=>{
      const id=member.member_id?` · ID ${member.member_id}`:'';
      const open=memberOpenCommand(combined,{paused});
      const agy=!problems?agyText(room?.agy,member,now):undefined;
      const reason=peer?.permission_facts?.launch_restriction?.message;
      return memberLine(combined,agy,false,roomId,Boolean(problems))+id+(open?` · 转前台：${open}`:'')+(reason?'\n  '+reason:'');
    };
    return[`房间 ${index+1}${roomId?`（${roomId}）`:''}${cwd?' · '+cwd:''}${paused&&!problems?` · 已暂停（恢复：nxbridge room resume --room ${roomId??'<房间 ID>'}）`:''}`,...merged.filter(({member})=>!member.history_unavailable).map(roomMemberLine),...(problems?statusProblemLines(problems,members):merged.flatMap(({combined})=>[...memberRecoveryHostingLines(combined),...legacyProfileLines(combined,now)])),...questionRoutingLines(room?.questions,members,now),...(problems?[]:room?.expired_question_notices??[]),...(enrollment&&!enrollment.quiet?[enrollment.zh]:[])].join('\n');
  });
}

export const roomMemberIds=(rooms:readonly any[]|undefined):string[]=>(rooms??[]).flatMap(room=>Array.isArray(room?.members)?room.members.map((member:MemberView)=>member.member_id).filter((id:unknown):id is string=>typeof id==='string'):[]);


export function roomReplyOwedNotice(name:string,id:string,waitingHost:Host,endpoint?:Endpoint):string{
  const withdraw=waitingHost==='claude'?`SendMessage to nxbridge:${name} with only [resolves:${id}]`:
    `${waitingHost==='codex'?codexNamespace(endpoint)+'.send_message':'send_message'} with resolves=["${id}"] and no message`;
  return`nxbridge: ${name} went idle; reply still owed for ${id} (an unlinked msg from ${name} may be the answer -> check; still missing -> ask ${name} to answer w/ a reply link; reply no longer needed -> withdraw the request: ${withdraw})`;
}

export function nativeRequestNotice({id,kind,label='Gemini'}:{id:string;kind:'permission'|'form';label?:string}):string{
  return`nxbridge: ${label} needs the user (${kind} request ${id}); call resolve_native_request with it before ending your turn; only the user answers it`;
}

export const NATIVE_REQUEST_EXPIRED_MESSAGE='request already ended (answered elsewhere or expired); nothing to do';
export type NativeDecisionEnd='expired'|'changed'|'withdrawn'|'invalid';
export function nativeDecisionEnded(kind:'permission'|'form',reason:NativeDecisionEnd,saved=true){
  if(reason==='withdrawn')return nativeRequestWithdrawal(kind,true);
  const permission=kind==='permission',what=permission?'你的选择':'你的回答';
  if(reason==='invalid')return{
    zh:permission?'保存的选择已不在这个请求的选项里，没有生效。':'保存的回答不符合这个问题的要求，没有生效。',
    en:'The saved '+(permission?'selection is no longer available':'answer no longer fits the form')+'. It did not take effect. Tell the user once.',
  };
  return{
    zh:reason==='expired'?(permission?'这个待批准的操作已过期，你的选择没有生效。':'这个问题已过期，你的回答没有生效。'):
      '原来的请求已经作废，'+what+'没有生效。',
    en:'The original '+(permission?'approval':'question')+(reason==='expired'?' expired.':' ended or changed context.')+
      (saved?' The saved ':' The ')+(permission?'selection':'answer')+' did not take effect. Tell the user once.',
  };
}
export function nativeRequestWithdrawal(kind:'permission'|'form',late=false,sessionChanged=false){
  const permission=kind==='permission';
  return{
    zh:(sessionChanged?'成员已更换会话，':'成员已离开房间，')+'这个'+(permission?'待批准的操作':'待填写的问题')+'已取消'+(late?(permission?'，你的选择没有生效':'，你的回答没有生效'):''),
    en:(sessionChanged?'The member changed sessions. ':'The member left the room. ')+'This pending '+(permission?'approval':'question')+' was cancelled.'+
      (late?' Your '+(permission?'selection':'answer')+' did not take effect.':''),
  };
}
export function claudeInboxRefusedNotice({id,label,reason}:{id:string;label:string;reason:'refused'|'expired'}):string{

  return reason==='expired'
    ?`nxbridge: msg ${id} to ${label} expired waiting for approval in its Claude window; not auto-resent. The user must approve nxbridge messages there (or run both windows in the same permission mode); resend after that only if still needed.`
    :`nxbridge: ${label}'s Claude window refused msg ${id}; not auto-resent. That window isn't accepting nxbridge messages now; tell the user, or hand the work to another member.`;
}




export function deliveryHeldNotice({id,code,label='Gemini',outcome='unknown',recoveryPossible,failure,resume}:{id:string;code?:string;label?:string;outcome?:'unknown'|'refused'|'contextObserved';recoveryPossible?:true;failure?:AgyFailureFacts;

  resume?:{at:number;now?:number;review?:true}}):string{
  if((failure?.code??code)==='agy_refusal')return`nxbridge: ${label}'s model refused msg ${id}; not auto-resent; rephrase/split it or reassign`;
  if(failure&&resume){
    const when=relativeWait(resume.at,resume.now??Date.now()).en;
    return`nxbridge: ${label}'s turn failed on msg ${id} (${agyFailureCause(failure).en})${failure.partial?'; stopped partway; work so far kept':''}; auto-resumes ${when}${resume.review?'; it checks progress, then continues; no resend needed':failure.partial?'; rest not auto-resumed; after it resumes, resend only the unfinished part if still needed':'; outcome unknown, not auto-resent; resend only if still needed after it resumes'}`;
  }
  if(failure){
    const fate=failure.partial?AGY_FATE.partial.en:outcome==='contextObserved'?'it reached its context, but no completed work was verified; not auto-resent; it may still see it later; resend only if needed'
      :'outcome unknown; not auto-resent';
    return`nxbridge: ${label}'s turn failed on msg ${id} (${agyFailureCause(failure).en}); ${fate}; check member status, then resend or reassign`;
  }
  const reason=outcome==='unknown'?agyUnclearTurnReason(code,recoveryPossible):agyReason(code);
  return`nxbridge: ${label} ${outcome==='refused'?"didn't take":'did not confirm'} msg ${id} (${reason.en}); original kept; check member status, then resend or reassign`;
}
export function agyRecoveryBlockedNotice(code:AgyRecoveryBlock,retryId?:string,memberId?:string):string{
  const cause=agyRecoveryCauses[code].en;
  if(code==='agy_recovery_already_used'&&retryId&&memberId)return 'nxbridge: Gemini paused ('+cause+'). Messages kept. If Gemini is still needed, you may retry once with recover_partner action=retry target_member_id='+memberId+' incident_id='+retryId+' and a reason. A second pause goes to the user.';
  return `nxbridge: Gemini ${cause}; msgs to it kept${code==='agy_recovery_config_unverified'?'':', not auto-replayed'}; reassign urgent work; tell the user only if Gemini is needed (fix = on user's word: set_enabled on, or nxbridge on agy; user may type /nxbridge on agy in Claude)`;
}

export function roomReplyHint(recipientHost:string,from:string,reference:string):string{
  return recipientHost==='claude'?`reply: nxbridge:${from}#${reference}`:`reply: in_reply_to=${reference}`;
}

export function historyUnavailableDelivery(name:string,checking=false){
  if(checking)return "Checking the original session history for "+name+". Message kept in its inbox, not delivered. Don't wait for a reply or resend.";
  return name+" is unreachable because the original session history is missing. Message kept in its inbox. Don't wait for a reply or resend. Reassign its part if needed. The next step is in status.";
}
export function roomSendResult(input:{messageId:string;topicId?:string|null;inReplyTo?:string|null;replySource?:'auto'|'explicit';addressees:readonly string[];intent?:string;broadcast?:boolean;unavailable?:readonly string[]}):string{
  const to=input.intent==='operator'?'op':input.broadcast?'all':input.addressees.length?input.addressees.join(', '):'none';
  const topic=input.inReplyTo?input.topicId?id8(input.topicId):'-':'new';
  const reply=input.inReplyTo?`; re ${id8(input.inReplyTo)} (${input.replySource==='auto'?'owed':'explicit'})`:'';
  return`sent; topic ${topic}; to ${to}${reply}${(input.unavailable??[]).map(text=>'; '+text).join('')}; message_id=${input.messageId}`;
}


export function memberJoinedText(label='Gemini'):{en:string}{
  return{en:`nxbridge: ${label} joined the room; room rules apply`};
}

export function roomContextNotice(name:string,change:'cleared'|'branched'|'changed',ids:{unanswered?:readonly string[];uncertain?:readonly string[];cancelledQuestions?:readonly string[]}={}):string{
  const verb={cleared:'cleared its context',branched:'branched its conversation',changed:'changed conversations'}[change];
  return`room member ${name} ${verb} (may lack earlier msgs)`+(ids.unanswered?.length?'; open reply ids: '+ids.unanswered.join(', '):'')+(ids.uncertain?.length?'; unconfirmed delivery ids: '+ids.uncertain.join(', '):'')+(ids.cancelledQuestions?.length?'; cancelled q ids: '+ids.cancelledQuestions.join(', '):'')+' -> resend what it still needs';
}

export const roomImagesLine=(refs:readonly string[])=>`[nxbridge images: ${refs.map(ref=>'img:'+ref).join(', ')}; originals via read_messages; forward w/ these refs]`;
export const roomImagesRevokedLine=(refs:readonly string[])=>`[Image access ended before delivery. Images omitted. Keep refs ${refs.map(ref=>'img:'+ref).join(', ')}. Wait for access before fetching.]`;

export const AGY_UNKNOWN_TOOL_MESSAGE='not a room tool; Gemini uses room tools only';

export const IMAGE_COPY={notInlined:'images not inlined; re-read by ref via read_messages:',notCleared:'receiver not yet cleared for images; refs kept:',defaultLabel:'image'} as const;

export function imagePreviewLabel(original:{id:string;label:string;width:number;height:number},preview:{width:number;height:number},file:string):string{
  return `${original.label} (img:${original.id}) — preview ${preview.width}×${preview.height}, original ${original.width}×${original.height}. Fine text may be lost. Original file ${file}`;
}

export const HOOK_DENY_REASONS={
  subagent:'subagent: report to parent; root session calls nxbridge tools',
  rootProof:'history read lacks root-session proof; retry from root session; still failing -> tell user to reload nxbridge hooks',
} as const;


export const AGY_TOOL_DESCRIPTIONS={
  send_message:'msg room member(s); returns once saved, doesnt wait read/reply; replies come via room delivery',
  status:'room members + their state; doesnt wake anyone',
  receive_messages:'call when a pickup notice tells you; if it returns only a preview, the full msgs come with your next work prompt; no polling',
  read_messages:'re-read room msgs by id (marks incoming msgs delivered, skips future pushes, keeps reply duties; msgs you could see): after compaction, before acting; ask a member to resend only if still missing. image_refs: also return those images',
  ask:"Use audience=peer (default) for engineering. Use audience=user for a decision only the user can make. The question goes to the member the user talks to and returns status immediately. Keep working. The answer arrives as a message. Don't poll.",
  answer_question:"answer pending room q: request_id, answers for every question id. optional rationale. user must decide -> action=needs_user, omit answers (nxbridge takes it to the user's window). no counter-ask",
} as const;

export const ROOM_FIELD_DESCRIPTIONS={
  to:'member name | [names] | "all" | "op" (op only from a user-opened window); omitted: in_reply_to set -> its sender, else all',
  in_reply_to:'id (unique prefix ok) of the msg this answers/finishes; omit for new topic',
  close_topic:'w/ to="all" + in_reply_to -> close topic, release held originals',
  image_refs:"image refs to forward (a user-pasted image's ref per host rules or a received msg's image_refs)",
} as const;
export const AGY_FIELD_DESCRIPTIONS={
  to:'member name | [names] | "all"; omitted: in_reply_to set -> its sender, else all',
  in_reply_to:'id (unique prefix ok) of the msg this answers/finishes; omit for new topic',
  close_topic:'w/ to="all" + in_reply_to -> close topic, release held originals',
  image_refs:"image refs to forward (from a received msg's image_refs)",
} as const;

export const READ_FIELD_DESCRIPTIONS={
  image_refs:"image refs (from these msgs' image_refs) whose images to also return",
} as const;
