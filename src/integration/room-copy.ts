




import type {AgyRecoveryBlock,AgyTurnProgress} from '../hosts/agy/contracts.js';
import type {ProviderPause} from '../broker/rooms/agy-provider-state.js';
import type {ProfileSources} from '../broker/profiles/frozen-profile.js';
import type {Host} from '../types.js';
import type {MemberRulesGap} from '../shared/member-rule-capability.js';
import type {RoomMemberView} from '../shared/room-model.js';
import {providerCause} from '../shared/provider-cause.js';
import {AI_GUIDANCE_TEXT_TABLE} from './ai-guidance-text.js';
import {CLAUDE_LAUNCH_DIAGNOSTICS} from '../shared/claude-launch-text.js';
import {LAUNCH_VERSION_PROBE_TEXT} from '../hosts/launch-failure.js';
import {exitWaitingStep,type RecoveryExit} from '../shared/recovery-exit.js';
import {visibleStatusProblems,type StatusVisibility} from '../shared/status-visibility.js';
import {formationStatusProblem} from './room-formation-view.js';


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

const imageFix='send file path instead';
const ERRORS:Record<string,Entry>={
  room_member_not_pair:p=>({model:`pair-only command; member ${p.member_id??'<member>'} is in room ${p.room_id??'<room>'}; nothing changed; tell the user to run nxbridge room pause|resume --room ${p.room_id??'<room>'}, or nxbridge room leave --room ${p.room_id??'<room>'} --member ${p.member_id??'<member>'} in an independent terminal`,
    user:`这个成员在房间（${p.room_id??'<房间 ID>'}）里，不是两人配对。暂停或恢复房间，请在独立终端运行 nxbridge room pause --room ${p.room_id??'<房间 ID>'} 或 nxbridge room resume --room ${p.room_id??'<房间 ID>'}；退出请运行 nxbridge room leave --room ${p.room_id??'<房间 ID>'} --member ${p.member_id??'<成员 ID>'}。`}),
  room_select_partner:p=>({model:`select_partner is pair-only; member ${p.member_id??'<member>'} is in room ${p.room_id??'<room>'}; nothing changed; use choose_partner to add missing hosts, or tell the user to run nxbridge room --help in an independent terminal for room changes`,
    user:`这个窗口已在房间（${p.room_id??'<房间 ID>'}）里，select_partner 只用于旧版两人配对。增加成员请用 choose_partner；其他房间调整请在独立终端运行 nxbridge room --help 查看命令。`}),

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
  room_missing:()=>({model:'room not found; check status',user:'找不到这个房间。'}),
  room_changed:()=>({model:'room routing changed; nothing submitted; check status before resending'}),
  room_claim_changed:()=>({model:'room delivery record changed; nothing submitted; check status before resending'}),
  room_route_changed:()=>({model:'room routing changed; nothing submitted; check status before resending'}),
  question_changed:()=>({model:'question source/member changed; ask again if still needed',user:'问题的来源或成员变了，需要时请重新提问。'}),

  pairing_human_origin_required:()=>({model:"room roster change needs the user's own confirmation in the Claude window; ask user, don't retry",user:'调整房间成员需要你在 Claude 窗口里亲自确认。'}),
  room_invalid_member:()=>({model:'roster change refused: members must be verified independent root sessions',user:'只能把独立的主会话窗口加入房间。'}),
  room_invalid_roster:()=>({model:'roster change refused: pick >=2 distinct members',user:'房间至少要有两个不同的成员。'}),
  room_member_busy:p=>({model:`${p.name?`'${p.name}' `:''}already in another active room/pair; change members there first`,user:`${p.name?`“${p.name}”`:'这个窗口'}已在另一个房间或配对里，请先在那里调整成员。`}),
  room_promotion_pending:()=>({model:"room upgrade is waiting for native delivery/approval evidence or verified retirement of the original context; pairing still works",user:'房间升级正在等待原生投递或审批回执，或者等待确认原投递上下文已退役。现有配对仍可使用。'}),

  formation_launch_pending:({room_id})=>({
    model:`not formed: an earlier background start or retirement is unverified. nxbridge waits for the original session or verified exit before starting another.${room_id?' If the member is still in this room, the user can recheck with `nxbridge room resume --room '+room_id+'`.':''} See member status.`,
    user:`之前一次后台启动或回收还没核实，原会话重新出现或确认已退出后才能再启动。${room_id?'原成员还在这个房间时，可以在独立终端运行 nxbridge room resume --room '+room_id+' 重新核对。':''}成员状态见 nxbridge status。`,
  }),
  agy_room_duplicate:()=>({model:`room already has a managed ${GEMINI}; nothing added`,user:`这个房间已经有 ${GEMINI} 了。`}),
  handoff_busy:()=>({model:'a member still has an open user request; hand off after it settles',user:'有成员的确认请求还没处理完，处理后再交接。'}),
  room_member_required:()=>({model:`${GEMINI} setting needs the room member (member=<id from status>)`,user:`设置 ${GEMINI} 的模型或开关时，需要指明是哪个成员。`}),
  room_host_required:()=>({model:`${GEMINI} joins via room only (no pair launch/resume); nothing started`,user:`${GEMINI} 只通过房间接入，不能单独配对或恢复。`}),
  invalid_hook_host:()=>({model:`${GEMINI} has no hook identity; use room tools`}),

  runtime_in_use:p=>p.room_id&&p.member_id?{model:AI_GUIDANCE_TEXT_TABLE.runtimeInUseRoom(p.room_id,p.member_id),
    user:`这个成员还在房间里，nxbridge 不会回收它。要回收的话，先在独立终端运行 nxbridge room leave --room ${p.room_id} --member ${p.member_id} 让它离开，再运行 nxbridge retire --member ${p.member_id}。`}:
    {model:AI_GUIDANCE_TEXT_TABLE.runtimeInUse,user:'只能回收已离开房间、由 nxbridge 启动的成员；协作中的成员和你的窗口保持运行。若成员仍在房间里，请先在独立终端运行 nxbridge room leave --room <房间 ID> --member <成员 ID> 让它离开，再运行 nxbridge retire --member <成员 ID>。'},
  no_member_match:()=>({model:AI_GUIDANCE_TEXT_TABLE.no_member_match,user:'当前房间里没有符合条件的可操作成员。'}),
  runtime_room_managed:()=>({model:'refused: room lifecycle manages this host; nothing stopped',user:'这个成员由房间统一管理，不能单独回收。'}),
  room_session_required:()=>({model:'recovery held: member has no verifiable original session; no replacement started; originals kept',user:'这个成员找不到能核实的原会话，没有另起新会话；消息已保留。'}),
  room_recovery_held:()=>({model:'member recovery paused; originals kept; check status',user:'成员的恢复暂停了，消息已保留。'}),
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
  agy_profile_unsupported:()=>({model:`${GEMINI} doesn't offer this model/tier setting; nothing changed`,user:`${GEMINI} 不支持这个模型或档位设置，没有改动。`}),
  agy_profile_unverified:()=>({model:`${GEMINI} did not confirm the model setting; check status`,user:`${GEMINI} 没有确认模型设置，请查看状态。`}),
  agy_profile_unapplied:()=>({model:`${GEMINI} applied a different value than requested; check status`,user:`${GEMINI} 实际生效的设置和请求的不一样，请查看状态。`}),


  paused:p=>p.room_id?{model:AI_GUIDANCE_TEXT_TABLE.roomPaused(p.room_id),user:`房间已暂停，消息已保留。在独立终端运行 nxbridge room resume --room ${p.room_id} 恢复。`}:
    {model:'pair/room paused; msgs kept; user resumes',user:'房间已暂停，消息已保留。'},
  unpaired:()=>({model:'pair-only command; this window is in a room (use room tools)',user:'这是两人配对才有的操作，这个窗口在房间里。'}),
  ref_missing:()=>({model:'nxref not found: msg must be in current pair/room; agent must be own finished subagent (id, not name)'}),
  unknown_turn_source:()=>({model:'task origin not verified as a current member'}),
  question_expired:()=>({model:'q ended or pair/room changed/paused; no late answers'}),
};




export interface AgyReason {en:string;zh:string}
export const AGY_REASONS:Record<string,AgyReason>={

  agy_unavailable:{en:'agy not found or failed to start; user checks install / hosts.agy.binary',zh:'找不到 agy 程序或没能启动：请确认已安装，或在 nxbridge 配置里填写 hosts.agy.binary'},
  agy_login_required:{en:"no usable sign-in or credentials; user runs `agy acp --login` once in a terminal, or sets up agy's API key / Google Cloud credentials",zh:'需要登录或可用的凭据：在终端运行 agy acp --login 登录一次，或给 agy 配好 API key 或 Google Cloud 凭据'},

  agy_quota:{en:'out of quota',zh:'的额度暂时用完了'},

  agy_previous_unresolved:{en:'held: an earlier agy process/session step is unverified',zh:'上一次的进程或会话操作还没确认'},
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

  agy_recovery_close_unverified:{en:"held: session reset after an unclear turn failed; msgs kept until agy reconnects or the user types /nxbridge on agy in Claude (or nxbridge on agy in a terminal); AI can't re-enable",
    zh:'上一轮结果不明，重置会话也没成功：消息先保留，等 Gemini 重新连上，或者在 Claude 输入框输入 /nxbridge on agy 让它继续（独立终端里是 nxbridge on agy）'},
  agy_recovery_close_unsupported:{en:"held: unclear turn, and this agy can't close sessions, so no auto reset; msgs kept until agy reconnects or the user types /nxbridge on agy in Claude (or nxbridge on agy in a terminal); AI can't re-enable",
    zh:'上一轮结果不明，而这个 agy 版本不支持关闭会话，没法自动重置：消息先保留，等 Gemini 重新连上，或者在 Claude 输入框输入 /nxbridge on agy 让它继续（独立终端里是 nxbridge on agy）'},
  agy_recovery_already_used:{en:"held: turn unclear again after its auto reset (no verified turn since), no 2nd reset; msgs kept until agy reconnects or the user types /nxbridge on agy in Claude (or nxbridge on agy in a terminal); AI can't re-enable",
    zh:'自动重置后又有一轮结果不明（中间没有确认正常的一轮），不再自动重置：消息先保留，等 Gemini 重新连上，或者在 Claude 输入框输入 /nxbridge on agy 让它继续（独立终端里是 nxbridge on agy）'},
  agy_recovery_active_tools:{en:"held: turn unclear and a tool still shows running; no reset until it finishes; msgs kept until the tool ends, agy reconnects, or the user types /nxbridge on agy in Claude (or nxbridge on agy in a terminal; applies once the tool ends); AI can't re-enable",
    zh:'上一轮结果不明，而且还有工具显示在运行，等它结束前不会重置：消息先保留，等工具结束、Gemini 重新连上，或者在 Claude 输入框输入 /nxbridge on agy（独立终端里是 nxbridge on agy），会等工具结束后再重置'},
  agy_recovery_config_unverified:{en:"held: a model-setting change got no answer, so its state is unverified; msgs kept until agy reconnects or the user types /nxbridge on agy in Claude (or nxbridge on agy in a terminal); AI can't re-enable",
    zh:'模型设置的修改没有得到回应，现在的状态没法确认：消息先保留，等 Gemini 重新连上，或者在 Claude 输入框输入 /nxbridge on agy 让它继续（独立终端里是 nxbridge on agy）'},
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
const PERMANENT:readonly string[]=['agy_previous_unresolved','agy_open_conflict','agy_session_unverified','agy_protocol_version','agy_resume_unsupported'];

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
  const entry=ERRORS[code];
  if(entry)return entry(params);

  if(AGY_REASONS[code]||/^agy_rpc_-?\d+$/.test(code)){
    const reason=agyReason(code);
    return{model:`${GEMINI} ${reason.en}; check status before resending`,user:`${GEMINI} ${reason.zh}。`};
  }
  return undefined;
}






export interface AgyFailureFacts {code:string;httpStatus?:number;model?:string;profileSource?:ProfileSources['model'];partial:boolean;at?:number;phase?:'open'|'turn'}

export interface AgyStatusInput {state:string;code?:string;nextAt?:number;now:number;member?:string;host?:Host;recoveryPossible?:true;progress?:AgyTurnProgress;
  turnFailure?:AgyFailureFacts;providerPause?:ProviderPause;recommendedModel?:string;memberId?:string;rearmPending?:boolean;modelSelectionProtected?:boolean}

export const AGY_REARM={zh:'在 Claude 输入框输入 /nxbridge on agy 让它继续（独立终端里是 nxbridge on agy）',en:"user types /nxbridge on agy in Claude (or nxbridge on agy in a terminal); AI can't re-enable"} as const;

const AGY_REARM_PENDING={zh:'已收到你的 on 指令，等它手上的事做完就重置并继续',en:'re-arm requested by the user; applies once it is idle (running tool/turn finishes)'} as const;

function agyHoldPendingReason(reason:AgyReason):AgyReason{
  const zh=reason.zh.indexOf('消息先保留'),en=reason.en.indexOf('msgs kept');
  if(!reason.zh.includes('/nxbridge on agy')||zh<0||en<0)return reason;
  return{zh:reason.zh.slice(0,zh+'消息先保留'.length)+'，'+AGY_REARM_PENDING.zh,en:reason.en.slice(0,en+'msgs kept'.length)+'; '+AGY_REARM_PENDING.en};
}

const AGY_FATE={partial:{zh:'它处理到一半停下了，已做的部分保留，剩下的不会自动接着做',en:'stopped partway; work so far kept; rest not auto-resumed'},
  unseen:{zh:'上一轮收到的消息没有看到它处理，不会自动重发',en:'no work seen on the last msg; not auto-resent'}} as const;

function agyFailureCause({code,httpStatus,model}:AgyFailureFacts):AgyReason{
  if(code==='agy_permission_denied')return providerCause({statusCode:403});
  if(code==='agy_provider_error')return providerCause(httpStatus?{statusCode:httpStatus}:{kind:'request'});
  if(code==='agy_quota')return providerCause({kind:'quota',...(httpStatus?{statusCode:httpStatus}:{})});
  if(code==='agy_model_not_found')return model?{zh:`模型「${clip(model,80)}」在当前模型服务上不可用（返回 404）`,en:`model '${clip(model,80)}' unavailable on its model service (404)`}
    :{zh:'当前模型在当前模型服务上不可用（返回 404）',en:'its current model unavailable on its model service (404)'};
  if(code==='agy_spend_cap')return{zh:'账号的预付余额或消费额度用完了',en:'prepaid balance or spend cap used up'};

  if(code==='agy_login_required')return{zh:'需要登录或可用的凭据（在终端运行 agy acp --login 登录一次，或给 agy 配好 API key 或 Google Cloud 凭据）',en:AGY_REASONS.agy_login_required!.en};
  if(code==='agy_refusal')return{zh:'的模型拒绝处理上一轮收到的消息',en:'its model refused the last msg'};
  return agyReason(code);
}
const bareModel=(model:string)=>model.replace(/^models\//,'');

function agyPauseExit(pause:ProviderPause,failure:AgyFailureFacts,id:string,recommended:string|undefined,rearmPending:boolean|undefined,selectionProtected?:boolean):AgyReason{
  const {code,httpStatus,partial,model,profileSource}=failure;
  if(pause.kind==='model_unavailable'){

    const rec=recommended&&model&&bareModel(recommended)!==bareModel(model)?recommended:undefined;
    return{zh:`换成能用的模型就会继续：nxbridge partner-profile agy --member ${id} --model ${rec??'<模型名>'}`,
      en:rec&&!selectionProtected&&(profileSource===undefined||profileSource==='recommended')?`you may switch it: partner_profile(target_member_id="${id}", model="${rec}"), then tell the user`
        :`ask the user which model, then partner_profile(target_member_id="${id}", model=<chosen>)`};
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





function agyQuotaAlternative(pause:ProviderPause,id:string):{zh:string;en:string}|undefined{
  const groups=pause.reset?.alternativeGroups?.slice(0,3);
  if(!groups?.length||!pause.reset?.alternativeModels?.length)return undefined;
  const zh=groups.map(group=>`${clip(group.name,60)} 还剩 ${group.remainingPct}%`).join('、'),en=groups.map(group=>`${clip(group.name,60)} ${group.remainingPct}% left`).join(', ');
  return{zh:`别的模型组还有额度（${zh}），换成那组的模型可以马上继续：nxbridge partner-profile agy --member ${id} --model <模型名>`,
    en:`other model groups have quota (${en}); ask the user which model, then partner_profile(target_member_id="${id}", model=<chosen>)`};
}
const agyRetryLine=(member:string,code:string,wait:{en:string;zh:string})=>{
  const reason=agyReason(code);
  return{en:`${member}: ${reason.en}; msgs kept, auto-retry ${wait.en}`,zh:`${member} ${reason.zh}；发给它的消息先保存着，nxbridge ${wait.zh}${PERMANENT.includes(code)?'再':'自动'}重试`};
};




function agyPauseText(member:string,pause:ProviderPause,failure:AgyFailureFacts,now:number,id:string,recommended:string|undefined,rearmPending:boolean|undefined,selectionProtected?:boolean):{zh:string;en:string}{
  const {code,partial}=failure,open=failure.phase==='open',timed=pause.resumeAt!==undefined,wait=relativeWait(pause.resumeAt,now);
  if(pause.kind==='quota'&&!partial){

    const clock=timed&&pause.resumeAt!-now>=3_600_000?resumeClock(pause.resumeAt!,now):undefined;
    const line=agyRetryLine(member,code,clock?{zh:`约 ${clock.zh} `,en:clock.en}:wait),alternative=agyQuotaAlternative(pause,id);
    return alternative?{zh:`${line.zh}；${alternative.zh}`,en:`${line.en}; ${alternative.en}`}:line;
  }

  if(pause.kind==='auth_required'&&!partial)return{zh:`${member} ${AGY_REASONS.agy_login_required!.zh}；弄好后会自动继续，发给它的消息先存着。`,
    en:`${member}: needs sign-in/credentials; user runs agy acp --login once in a terminal (or sets up API key / Google Cloud creds); auto-continues after, msgs kept`};
  if(pause.kind==='spend_cap'&&!partial&&(open||timed))return{zh:`${member} ${AGY_REASONS.agy_spend_cap!.zh}；充值或调高额度后会自动继续，发给它的消息先存着。`,
    en:`${member}: prepaid balance or spend cap used up; user tops up or raises the cap; auto-continues after, msgs kept`};
  const cause=agyFailureCause(failure);

  const start=code==='agy_unavailable'?{zh:`${member} ${cause.zh}`,en:`${member}: ${cause.en}`}:{zh:`${member} 没能启动：${cause.zh}`,en:`${member}: failed to start: ${cause.en}`};
  if(open&&timed&&pause.kind==='provider_error')return{zh:`${start.zh}；发给它的消息先存着，nxbridge ${wait.zh}自动再试。`,en:`${start.en}; msgs kept, auto-retry ${wait.en}`};
  const exit=agyPauseExit(pause,failure,id,recommended,rearmPending,selectionProtected);
  if(open)return{zh:`${start.zh}；发给它的消息先存着；${exit.zh}`,en:`${start.en}; msgs kept; ${exit.en}`};
  const fate=partial?AGY_FATE.partial:AGY_FATE.unseen,model=failure.model?clip(failure.model,80):undefined;

  const note=code==='agy_permission_denied'||code==='agy_provider_error'&&!partial?{zh:model?`（当前模型：${model}）`:'（模型未知）',en:` (model: ${model??'unknown'})`}:{zh:'',en:''};
  if(timed&&pause.kind==='provider_error')return{zh:`${member} 上一轮失败：${cause.zh}${note.zh}；${fate.zh}。之后的新消息先存着，nxbridge ${wait.zh}自动恢复给它送消息。`,
    en:`${member}: last turn failed: ${cause.en}${note.en}; ${fate.en}; new msgs kept, delivery resumes ${wait.en}`};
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




export function agyStatusText({state,code,nextAt,now,member='Gemini',host='agy',recoveryPossible,progress,turnFailure,providerPause,recommendedModel,memberId,rearmPending,modelSelectionProtected}:AgyStatusInput):{zh:string;en:string}|undefined{

  if(state==='disabled'){
    if(code==='member_disabled')return{en:`${member}: nxbridge off for this member; not woken (user re-enables via /nxbridge on agy in Claude or nxbridge on agy in a terminal)`,zh:`${member} 的 nxbridge 已关闭，不会被唤醒（在 Claude 窗口输入 /nxbridge on agy，或在独立终端运行 nxbridge on agy 重新打开）`};
    return{en:AI_GUIDANCE_TEXT_TABLE.agyHostDisabled(member,host),zh:`${member} 已在设置里关闭（hosts.${host}.enabled=false），不会被唤醒（Claude/Codex 可提案开启，再由你在提出提案的窗口确认；或在独立终端运行 nxbridge config set hosts.${host}.enabled true）`};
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
  const wait=relativeWait(nextAt,now);

  const failure=turnFailure&&(!code||code===turnFailure.code)?turnFailure:undefined;
  if(failure&&(state==='held'||state==='offline'||state==='ready')){

    const pause=providerPause&&(failure.at===undefined||providerPause.observedAt===failure.at)?providerPause:undefined;

    const released=(p:ProviderPause|undefined)=>p?.resumeAt!==undefined&&p.resumeAt<=now;
    if(pause&&!released(pause))return agyPauseText(member,pause,failure,now,memberId??'<id>',recommendedModel,rearmPending,modelSelectionProtected);

    if(failure.code==='agy_refusal'&&(state==='ready'||released(providerPause))){const cause=agyFailureCause(failure);return{en:`${member}: ${cause.en}; not auto-resent; new msgs still delivered`,zh:`${member} ${cause.zh}，没有自动重发；新消息照常送给它。`};}
    if(pause)return undefined;
  }
  if(state==='held'&&code){
    const held=recoveryPossible?agyUnclearTurnReason(code,recoveryPossible):agyReason(code),reason=rearmPending?agyHoldPendingReason(held):held;
    return{en:`${member}: ${reason.en}`,zh:`${member} ${reason.zh}`};
  }
  if(state!=='offline'&&!(state==='ready'&&code&&nextAt!==undefined))return undefined;

  if(!code)return{en:`${member}: not running; starts when a msg needs it`,zh:`${member} 目前没有运行，有消息给它时会自动启动`};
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
  return{zh:`${zh}已经提前解决（比如${spend?'调高了上限':'升级了套餐'}）的话，在独立终端运行 ${command} 可以马上恢复投递。`,
    en:`${en}; fixed early -> user can resume now via ${command} in an independent terminal (AI can't)`};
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
interface MemberView {member_id?:string;name?:string;label?:string;host?:string;owner?:string;state?:string;enabled?:boolean;host_enabled?:boolean;user_window?:string;in_foreground?:boolean;backgroundMode?:string;takeoverCommand?:string;worker?:{phase?:string};launch_failure?:{code?:string;at?:number};launchFailure?:{code?:string;at?:number};mod_reload_restart?:{status_text?:{zh:string}};model?:string;unavailable_recommendations?:readonly string[];claude_context_hold?:{zh:string;en:string};recovery?:MemberRecoveryView;hosting?:MemberHostingView}
interface MemberRecoveryView {state?:string;precondition?:string;error?:string;user_step?:string;next_at?:number;since?:number;recycle?:{status_text?:string}}
interface MemberHostingView {phase?:string;reason?:string;user_step?:string;since?:number;held_unsent?:number;delivery_hold?:{code?:string;status?:string}}
export interface OpenCandidateMember {
  id?:string;member_id?:string;host?:string;owner?:string;state?:string;enabled?:boolean;host_enabled?:boolean;
  in_foreground?:boolean;user_window?:string;backgroundMode?:string;takeoverCommand?:string;
  worker?:{phase?:string};launchFailure?:{code?:string;at?:number};launch_failure?:{code?:string;at?:number};recovery?:{state?:string};
}
export interface StatusProblem extends StatusVisibility {member_id?:string;owner:'user'|'auto';zh:string;en:string}
export interface AgyEnrollmentView {state:'waiting_rules';owner:StatusProblem['owner'];status_text:Pick<StatusProblem,'zh'|'en'>;since?:number;plan_id?:string}
export const agyEnrollmentUnverified=(memberId:string)=>({
  owner:'user',
  status_text:{zh:`加 Gemini 的计划还在，但暂时没能核对当前的房间成员，所以还没接着加入。要重新选择，在独立终端运行 nxbridge room grow --member ${memberId}。`,
    en:`The plan to add Gemini is kept, but current room members could not be verified, so enrollment has not continued. To choose again, run nxbridge room grow --member ${memberId} in an independent terminal.`},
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
const UNRETRYABLE_LAUNCH_OPEN=new Set(['claude_release_unresolved']);

export function memberIsForeground(member:OpenCandidateMember):boolean{
  return Boolean(member.in_foreground||member.user_window==='here'||member.worker?.phase==='user'||member.worker?.phase==='handoff');
}

export function roomMemberWindow(member:OpenCandidateMember):'fg'|'bg'|undefined{
  if(memberIsForeground(member))return 'fg';
  if(member.user_window==='background'||member.host==='agy')return 'bg';
}

export function memberOpenCommand(member:OpenCandidateMember,options:{paused?:boolean;allowUnretryableLaunch?:boolean}={}):string|undefined{
  const id=member.id??member.member_id;
  if(!id||options.paused||member.enabled===false||member.host_enabled===false||memberIsForeground(member))return undefined;
  if(member.recovery?.state==='exhausted')return undefined;
  const failCode=member.launchFailure?.code??member.launch_failure?.code;
  if(failCode&&!(options.allowUnretryableLaunch&&UNRETRYABLE_LAUNCH_OPEN.has(failCode)))return undefined;
  if(member.owner!=='nxbridge')return undefined;
  if(member.host!=='codex'&&member.host!=='claude')return undefined;
  return member.takeoverCommand??`nxbridge open ${member.host} --member ${id}${member.host==='claude'&&member.state==='busy'?' --interrupt':''}`;
}

const AUTO_WAIT_PRECONDITIONS=new Set(['owned_subscription_waiting_idle','owned_subscription_waiting','takeover_unverified','restart_profile_pending_tail','history_read_unverified','claude_session_unverified','session_busy','runtime_workload_active']);
export const recoveryRecheckScheduled=(view:Pick<MemberRecoveryView,'next_at'|'recycle'>|undefined)=>
  !view?.recycle&&typeof view?.next_at==='number'&&Number.isFinite(view.next_at)&&view.next_at>0&&view.next_at<Number.MAX_SAFE_INTEGER;
export const recoveryAutoWait=(code:string|undefined,view?:Pick<MemberRecoveryView,'next_at'|'recycle'>)=>
  AUTO_WAIT_PRECONDITIONS.has(code??'')||(['codex_socket_idle_unverified','runtime_workload_unverified'].includes(code??'')&&recoveryRecheckScheduled(view));

export const recoveryOwnsLaunchStep=(view:MemberRecoveryView|undefined)=>
  ['recovering','blocked','unknown','exhausted'].includes(view?.state??'');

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
  if(r?.state==='recovering'){
    lines.push(`后台 ${hostName(member.host)} 正在自动恢复。`);
  }else if(r?.state==='exhausted'){
    lines.push(...[`后台 ${hostName(member.host)} 已停止自动恢复。`,r.error,stripStatusSelfPointer(r.user_step)].filter((value):value is string=>Boolean(value&&value.trim())));
  }else if(r?.state==='blocked'){
    if(r.recycle?.status_text){
      const text=stripStatusSelfPointer(r.recycle.status_text);if(text)lines.push(text);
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
export function managedClaudeContextHold(name:string,sessionId:string){
  return{
    zh:`nxbridge 无法确认后台 Claude「${name}」的会话切换，消息保留原状态（原会话 ID：${sessionId}）。目前无法自动恢复。`,
    en:`nxbridge could not verify the background Claude session transition for ${name}. Messages keep their recorded state. Original session: ${sessionId}. No automatic recovery available.`,
  };
}

const fallbackText=(member:MemberView)=>{
  const fields=member.unavailable_recommendations??[],model=fields.includes('model'),effort=fields.includes('effort');
  if(!model&&!effort)return undefined;
  return`没有可用的推荐${model&&effort?'模型和推理强度':model?'模型':'推理强度'}，沿用当前设置${model&&member.model?`（${member.model}）`:''}`;
};




const LAUNCH_FAILURE_TEXT:Record<string,{en:string;zh:string}>={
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
  autonomous_policy_unavailable:{en:"not started: Codex refused nxbridge's background run settings; fix or update Codex, then the user runs `nxbridge room resume --room <room ID>` in a terminal to retry this same member with its original work (room ID in nxbridge status); no second member is created",
    zh:'没有启动：Codex 不接受 nxbridge 的后台运行设置；请先检查或升级 Codex，再在独立终端运行 nxbridge room resume --room <房间 ID>（房间 ID 见 nxbridge status），会用同一个成员和原来的工作重试，不会另建一个'},
  creation_evidence_missing:{en:"start result can't be proven: the ownership or exit proof this start needs is missing or can't be verified (eg records from an older nxbridge); its work is kept and nxbridge won't create another; only the original session reappearing or its verified exit clears this (no forced clear); other windows are unaffected",
    zh:'启动结果无法证明：这次启动所需的归属或退出证据缺失或无法核实（比如旧版本 nxbridge 留下的记录）；它的工作保留着，nxbridge 不会另建一个；只有原来的会话重新出现或确认它已退出才能解除（不能强制解除）；其他窗口不受影响'},
  session_unverified:{en:"start result unknown: its session isn't verified yet; its work is kept and nxbridge won't create another; the user can run `nxbridge room resume --room <room ID>` to re-check it; other windows are unaffected",
    zh:'启动结果不明：还没核验到它的会话；它的工作保留着，nxbridge 不会另建一个；可以运行 nxbridge room resume --room <房间 ID> 让 nxbridge 重新核对；其他窗口不受影响'},
};

export function launchFailureText(code:string|undefined,roomId?:string,member?:Pick<MemberView,'member_id'|'host'>&{exit?:RecoveryExit}):{en:string;zh:string}|undefined{
  if(!code)return undefined;
  if(code==='autonomous_policy_unavailable'){
    const enId=roomId??'<room ID>',zhId=roomId??'<房间 ID>';
    return{
      en:`not started: Codex refused nxbridge's background run settings; fix or update Codex, then the user runs \`nxbridge room resume --room ${enId}\` in a terminal to retry this same member with its original work${roomId?'':' (room ID in nxbridge status)'}; no second member is created`,
      zh:`没有启动：Codex 不接受 nxbridge 的后台运行设置；请先检查或升级 Codex，再在独立终端运行 nxbridge room resume --room ${zhId}${roomId?'':'（房间 ID 见 nxbridge status）'}，会用同一个成员和原来的工作重试，不会另建一个`,
    };
  }
  if(code==='session_unverified'){
    const enId=roomId??'<room ID>',zhId=roomId??'<房间 ID>';
    return{
      en:`start result unknown: its session isn't verified yet; its work is kept and nxbridge won't create another; the user can run \`nxbridge room resume --room ${enId}\` to re-check it; other windows are unaffected`,
      zh:`启动结果不明：还没核验到它的会话；它的工作保留着，nxbridge 不会另建一个；可以运行 nxbridge room resume --room ${zhId} 让 nxbridge 重新核对；其他窗口不受影响`,
    };
  }
  const copy=LAUNCH_FAILURE_TEXT[code]??{en:`Launch did not complete (${code}).`,zh:'暂时没有启动成功。'};
  if(!member?.member_id||!['claude_start_pending','claude_launch_unverified','claude_release_unresolved','process_identity_unknown'].includes(code))return copy;
  const exit=member.exit??(roomId?{kind:'room' as const,command:`nxbridge room leave --room ${roomId} --member ${member.member_id}`}:undefined);
  if(!exit)return copy;
  const name=hostName(member.host),next=exit.kind==='room'?{zh:`之后再加一个新的 ${name} 成员。`,en:` Then add a new ${name} member.`}:undefined;
  const lead=code==='claude_release_unresolved'?{zh:'要继续协作，',en:'To continue collaboration, '}:{zh:'要结束等待，',en:'To end the wait, '};
  return{zh:copy.zh+lead.zh+exitWaitingStep(exit)+(next?.zh??''),en:copy.en+' '+lead.en+exitWaitingStep(exit,false)+'.'+(next?.en??'')};
}
interface NativeRequestView {kind?:string;expires_at?:number;label?:string;tool_only?:boolean}

const memberName=(member:MemberView)=>{const name=member.label??member.name??hostName(member.host),host=hostName(member.host);return name.toLowerCase()===host.toLowerCase()?name:`${name}（${host}）`;};
const memberRoleLabel=(member:MemberView,self:boolean)=>{
  if(self)return '本窗口';
  const window=roomMemberWindow(member);
  return window==='fg'?'成员（窗口）':window==='bg'?'成员（后台）':'成员';
};
const memberLine=(member:MemberView,agy:string|undefined,self:boolean,roomId?:string,projected=false)=>{const failure=projected||recoveryOwnsLaunchStep(member.recovery)?undefined:launchFailureText(member.launch_failure?.code,roomId,member)?.zh,refresh=projected?undefined:member.mod_reload_restart?.status_text?.zh;return`${memberRoleLabel(member,self)}：${memberName(member)} · ${STATE_ZH[member.state??'']??member.state??'未知'}${member.enabled===false?' · nxbridge 已关闭':''}${agy?' · '+agy:''}${refresh?' · '+refresh:failure?' · '+failure:''}${fallbackText(member)?' · '+fallbackText(member):''}`;};
const agyText=(agy:any,member:MemberView,now:number)=>agy&&member.host==='agy'&&(!agy.memberId||agy.memberId===member.member_id)?agyStatusText({
  state:agy.state,code:agy.code,nextAt:agy.nextAt,now,member:member.label??member.name??'Gemini',host:member.host,
  recoveryPossible:agy.recoveryPossible,progress:agy.progress,
  turnFailure:agy.turnFailure,providerPause:agy.providerPause,recommendedModel:agy.recommendedModel,memberId:agy.memberId??member.member_id,rearmPending:agy.rearmPending,modelSelectionProtected:agy.modelSelectionProtected,
})?.zh:undefined;

export function nativeRequestLines(requests:readonly NativeRequestView[]|undefined,now:number):string[]{
  const counts=new Map<string,number>();
  for(const request of requests??[])if(!request.tool_only&&(!request.expires_at||request.expires_at>now)){const name=request.label??'房间成员';counts.set(name,(counts.get(name)??0)+1);}
  return[...counts].map(([name,count])=>`${name} 有 ${count} 个请求等你在本窗口确认`);
}

interface QuestionRow {user_routing?:{state?:string;member_id?:string;same_window?:boolean;reason?:string;tool_only?:boolean;surface?:string;plain_text_relay?:boolean;mod?:string};expires_at?:string;userAudience?:string;userRouting?:{state?:string;origin?:{peerId?:string};resumeOnHuman?:number;reason?:string;toolOnly?:boolean;surface?:string;plainTextRelay?:boolean;mod?:string};expiresAt?:number}

export function questionRoutingLines(questions:readonly QuestionRow[]|undefined,members:readonly MemberView[],now:number,selfId?:string):string[]{
  const held=new Map<string,{reason:string;where:string;toolOnly:boolean;surface?:string;mod?:string;plainTextRelay:boolean;dates:number[]}>(),routed=new Map<string,number>(),fullForms=new Set<string>();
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
      const key=JSON.stringify([reason,reason==='window_form_unavailable'||plainTextRelay?where:'',toolOnly,surface,mod,plainTextRelay]);
      const group=held.get(key)??{reason,where,toolOnly,surface,mod,plainTextRelay,dates:[]};
      group.dates.push(expires);held.set(key,group);
    }
    else if(state==='routed'){
      routed.set(where,(routed.get(where)??0)+1);
    }
  }
  const lines=[...routed].map(([where,count])=>where==='本窗口'?`${count} 个要你决定的问题在本窗口等你回答`:`${count} 个要你决定的问题已转到 ${where}，请在那个窗口里回答`);
  for(const where of fullForms)lines.push(`有问题需要你决定，已保存。在${where==='本窗口'?'这个窗口里':` ${where} 窗口里`}发一句话（比如“继续”），就会弹出完整的问题。`);
  for(const {reason,where,toolOnly,surface,mod,plainTextRelay,dates} of held.values()){
    const first=Math.min(...dates.filter(Number.isFinite));
    const until=Number.isFinite(first)?`（${relativeWait(first,now).zh}过期）`:'';
    const prefix=dates.length===1?'问题已保存':`${dates.length} 个问题已保存`;
    if(reason==='window_form_unavailable'||plainTextRelay){
      const beginning=where==='本窗口'?`有 ${dates.length} 个要你决定的问题`:`有 ${dates.length} 个要你决定的问题在等 ${where}`;
      if(surface==='claude'&&!plainTextRelay){


        const self=where==='本窗口',window=self?'本窗口':'那个窗口';
        const typed=`${self?'再':'在那个窗口'}发一句话（比如“继续”），就会弹出完整的问题`;
        lines.push(mod==='stale'?`${beginning}：${window}的 nxbridge 插件版本旧了，表单弹不出来。插件会在${window}空闲时自动更新，之后${toolOnly?typed:'问题会自动弹出'}；更新不了时${self?'状态栏':'那个窗口'}会提示怎么做${until}`:
          mod==='loaded'?`${beginning}：${window}暂时弹不出问题表单，${toolOnly?'能弹出时会提示你':'能弹出时会自动弹出'}${until}`:
          `${beginning}：${window}的 nxbridge 插件没加载，表单弹不出来。${self?'输入':'在那个窗口输入'} /reload-plugins，${toolOnly?'再发一句话（比如“继续”），就会弹出完整的问题':'问题会自动弹出'}${until}`);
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
    const agy=!problems||status?.agy?.state==='busy'&&!problems.some(problem=>problem.member_id===member.member_id)?agyText(status?.agy,member,now):undefined;
    return memberLine(member,agy,self,roomId,Boolean(problems))+id+(open?` · 转前台：${open}`:'');
  };
  return[
    `房间（${members.length} 人${roomId?` · ${roomId}`:''}）${paused&&!problems?` · 已暂停（在独立终端运行 nxbridge room resume --room ${roomId??'<房间 ID>'} 恢复）`:''}`,
    ...ordered.map(renderMember),
    ...(problems?statusProblemLines(problems,ordered):ordered.flatMap(member=>[
      ...(member.claude_context_hold?[member.claude_context_hold.zh]:[]),...memberRecoveryHostingLines(member),
    ])),
    ...nativeRequestLines(status?.native_requests,now),
    ...questionRoutingLines(status?.questions,members,now,selfId),
    ...(status?.room_notice_pending?['有房间提醒待取，继续当前会话时会提示取件。']:[]),
    ...(formation&&!formation.quiet?[formation.zh]:[]),
    ...(status?.outbound?.status_text?.zh?[status.outbound.status_text.zh]:[]),
  ].join('\n');
}
export function statusProblemLines(problems:readonly StatusProblem[],members:readonly MemberView[]):string[]{
  const byId=new Map(members.map(member=>[member.member_id,member]));
  return visibleStatusProblems(problems).map(problem=>{
    const member=problem.member_id&&byId.get(problem.member_id);
    return member?`${memberName(member)}（ID ${problem.member_id}）：${problem.zh}`:problem.zh;
  });
}
interface GlobalRoomPeer {
  id:string;cwd?:string;owner?:string;state?:string;enabled?:boolean;host_enabled?:boolean;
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
      return{member,peer,combined:{...member,owner:member.owner??peer?.owner,state:peer?.state??member.state,
        enabled:member.enabled!==false&&peer?.enabled!==false,host_enabled:member.host_enabled??peer?.host_enabled,
        in_foreground:member.in_foreground??peer?.in_foreground,user_window:member.user_window??peer?.user_window,
        worker:member.worker??peer?.worker,launchFailure:member.launchFailure??peer?.launchFailure,
        takeoverCommand:member.takeoverCommand??peer?.takeoverCommand,recovery:member.recovery??peer?.recovery,hosting:member.hosting??peer?.hosting}};
    });
    const roomMemberLine=({member,combined}:typeof merged[number])=>{
      const id=member.member_id?` · ID ${member.member_id}`:'';
      const open=memberOpenCommand(combined,{paused});
      const agy=!problems||room?.agy?.state==='busy'&&!problems.some(problem=>problem.member_id===member.member_id)?agyText(room?.agy,member,now):undefined;
      return memberLine(combined,agy,false,roomId,Boolean(problems))+id+(open?` · 转前台：${open}`:'');
    };
    return[`房间 ${index+1}${roomId?`（${roomId}）`:''}${cwd?' · '+cwd:''}${paused&&!problems?` · 已暂停（恢复：nxbridge room resume --room ${roomId??'<房间 ID>'}）`:''}`,...merged.map(roomMemberLine),...(problems?statusProblemLines(problems,members):merged.flatMap(({combined})=>memberRecoveryHostingLines(combined))),...questionRoutingLines(room?.questions,members,now),...(enrollment&&!enrollment.quiet?[enrollment.zh]:[])].join('\n');
  });
}

export const roomMemberIds=(rooms:readonly any[]|undefined):string[]=>(rooms??[]).flatMap(room=>Array.isArray(room?.members)?room.members.map((member:MemberView)=>member.member_id).filter((id:unknown):id is string=>typeof id==='string'):[]);


export function roomReplyOwedNotice(name:string,id:string,waitingHost:Host):string{
  const withdraw=waitingHost==='claude'?`SendMessage to nxbridge:${name} with only [resolves:${id}]`:
    `${waitingHost==='codex'?'claude.send_message':'send_message'} with resolves=["${id}"] and no message`;
  return`nxbridge: ${name} went idle; reply still owed for ${id} (an unlinked msg from ${name} may be the answer -> check; still missing -> ask ${name} to answer w/ a reply link; reply no longer needed -> withdraw the request: ${withdraw})`;
}

export function nativeRequestNotice({id,kind,label='Gemini'}:{id:string;kind:'permission'|'form';label?:string}):string{
  return`nxbridge: ${label} needs the user (${kind} request ${id}); call resolve_native_request with it before ending your turn; only the user answers it`;
}

export const NATIVE_REQUEST_EXPIRED_MESSAGE='request already ended (answered elsewhere or expired); nothing to do';




export function deliveryHeldNotice({id,code,label='Gemini',outcome='unknown',recoveryPossible,failure}:{id:string;code?:string;label?:string;outcome?:'unknown'|'refused'|'contextObserved';recoveryPossible?:true;failure?:AgyFailureFacts}):string{
  if((failure?.code??code)==='agy_refusal')return`nxbridge: ${label}'s model refused msg ${id}; not auto-resent; rephrase/split it or reassign`;
  if(failure){
    const fate=failure.partial?AGY_FATE.partial.en:outcome==='contextObserved'?'it reached its context, but no completed work was verified; not auto-resent; it may still see it later; resend only if needed'
      :'outcome unknown; not auto-resent';
    return`nxbridge: ${label}'s turn failed on msg ${id} (${agyFailureCause(failure).en}); ${fate}; check member status, then resend or reassign`;
  }
  const reason=outcome==='unknown'?agyUnclearTurnReason(code,recoveryPossible):agyReason(code);
  return`nxbridge: ${label} ${outcome==='refused'?"didn't take":'did not confirm'} msg ${id} (${reason.en}); original kept; check member status, then resend or reassign`;
}
export function agyRecoveryBlockedNotice(code:AgyRecoveryBlock):string{
  const cause=code==='agy_recovery_close_unsupported'?"turn unclear; its agy can't close sessions, so no auto reset":
    code==='agy_recovery_already_used'?'turn unclear again after its auto reset (no verified turn since); no 2nd reset':
    code==='agy_recovery_active_tools'?'turn unclear and a tool still shows running; no reset until it finishes':
    code==='agy_recovery_config_unverified'?'model-setting change got no answer, so its state is unverified':'session reset failed after an unclear turn';
  return `nxbridge: Gemini ${cause}; msgs to it kept${code==='agy_recovery_config_unverified'?'':', not auto-replayed'}; reassign urgent work; tell the user only if Gemini is needed (fix = user types /nxbridge on agy in Claude or nxbridge on agy in a terminal; AI can't re-enable)`;
}

export function roomReplyHint(recipientHost:string,from:string,reference:string):string{
  return recipientHost==='claude'?`reply: nxbridge:${from}#${reference}`:`reply: in_reply_to=${reference}`;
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

export const AGY_UNKNOWN_TOOL_MESSAGE='not a room tool; Gemini uses room tools only';

export const IMAGE_COPY={notInlined:'images not inlined; re-read by ref via read_messages:',notCleared:'receiver not yet cleared for images; refs kept:',defaultLabel:'image'} as const;

export const HOOK_DENY_REASONS={
  subagent:'subagent: report to parent; root session calls nxbridge tools',
  rootProof:'history read lacks root-session proof; retry from root session; still failing -> tell user to reload nxbridge hooks',
} as const;


export const AGY_TOOL_DESCRIPTIONS={
  send_message:'msg room member(s); returns once saved, doesnt wait read/reply; replies come via room delivery',
  status:'room members + their state; doesnt wake anyone',
  receive_messages:'read-only view of msgs waiting for you (count + sender/topic preview); they arrive automatically w/ your next work prompt; no polling',
  read_messages:'re-read room msgs by id (read-only; msgs you could see): after compaction, before acting; ask a member to resend only if still missing. image_refs: also return those images',
  ask:"Use audience=peer (default) for engineering. Use audience=user for a decision only the user can make. The question goes to the member the user talks to and returns status immediately. Keep working. The answer arrives as a message. Don't poll.",
  answer_question:"answer pending room q: request_id, answers for every question id, rationale. user must decide -> action=needs_user + rationale, omit answers (nxbridge takes it to the user's window). no counter-ask",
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
