




import type {AgyRecoveryBlock,AgyTurnProgress} from '../hosts/agy/contracts.js';
import type {Host} from '../types.js';
import type {MemberRulesGap} from '../shared/member-rule-capability.js';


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


export interface RoomErrorParams {

  name?:string;ref?:string;

  members?:readonly string[];

  candidates?:readonly string[];
}
export interface RoomErrorText {model:string;user?:string}
type Entry=(p:RoomErrorParams)=>RoomErrorText;


export const ROOM_ONLY_CODES=['unknown_reply','room_member_busy','invalid_attachments','agy_prompt_limit'] as const;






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

  unknown_room_member:p=>({model:`not sent: no member '${p.name??'?'}'${members(p)}; fix to + resend`,user:`没有名叫“${p.name??''}”的成员。${membersZh(p)}`}),
  ambiguous_room_member:p=>({model:`not sent: name '${p.name??'?'}' matches several members; use member id${members(p)}`,user:`有多个成员叫“${p.name??''}”，需要用成员编号区分。`}),
  ambiguous_reply:p=>({model:`not sent: reply ref ${p.ref??'?'} matches several msgs; use longer id${p.candidates?.length?': '+p.candidates.join(', '):" or header's reply address"}`,user:'回复编号对应多条消息，需要写得更完整。'}),
  ambiguous_ref:p=>({model:`nxref msg:${p.ref??'?'} matches several msgs; use longer id${p.candidates?.length?': '+p.candidates.join(', '):''}`,user:'引用的消息编号对应多条消息，需要写得更完整。'}),
  unknown_reply:p=>({model:`not sent: reply ref ${p.ref??'?'} matches no msg here; use header's reply address`,user:'回复编号对不上这里的任何消息。'}),
  invalid_room_route:()=>({model:'not sent: to / in_reply_to / close_topic conflict; fix one + resend',user:'收件人、回复编号和结束话题的标记互相冲突。'}),
  room_addressee_required:()=>({model:'not sent: reply_expected needs named addressee(s), not all/op',user:'需要对方回复时，要点名发给具体成员。'}),
  room_topic_required:()=>({model:'not sent: close needs in_reply_to = a msg of that topic',user:'结束话题时要指明是哪个话题里的消息。'}),

  room_required:()=>({model:"not sent: op, close and reply links work only in an already formed room and can't form one; send a plain msg first (your first send forms the room) or ask the user to form one",user:'这个操作只能在已经组成的房间里用（转达、结案和回复链接都不能用来组房间）；先发一条普通消息就会组房间。'}),
  legacy_pair:()=>({model:'this window is a 2-member pair; use plain send/unpair (no room fields)',user:'这个窗口是两人配对，按原来的方式发信即可。'}),
  room_client_required:()=>({model:'this member is in a 3+ room; send w/ room fields (to=...)',user:'这个窗口已在房间里，请更新 nxbridge 后再发。'}),
  topic_changed:()=>({model:'topic changed meanwhile; read latest msgs, then resend',user:'话题刚刚有了变化，请按最新消息重发。'}),
  message_unavailable:()=>({model:"msg id not in your msg history; check id (header's reply address)",user:'这个消息编号不在你的消息记录里。'}),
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

  formation_launch_pending:()=>({model:"not formed: an earlier background start or retirement for this host is unverified; nxbridge won't create another until it is. member still in its room -> user can run `nxbridge room resume --room <room ID>` to re-check it; Claude/Codex member that left -> `nxbridge retire --member <member ID>` re-checks its cleanup; Gemini -> wait until its process exits, then send again. if the needed ownership or exit proof is missing (eg older records), nothing can force-clear it: only the original session reappearing or its verified exit does. ids + state in nxbridge status",
    user:'这个宿主之前一次后台启动或回收的结果还没核实，核实前 nxbridge 不会再建一个。原成员还在房间里，可以运行 nxbridge room resume --room <房间 ID> 让它重新核对；已经离开房间的 Claude 或 Codex，运行 nxbridge retire --member <成员 ID> 重新核对回收；Gemini 要等它原来的进程退出后再发一次。所需的归属或退出证据缺失时（比如旧版本留下的记录），没有办法强制解除，只有原来的会话重新出现或确认它已退出才行。编号和状态见 nxbridge status。'}),
  agy_room_duplicate:()=>({model:`room already has a managed ${GEMINI}; nothing added`,user:`这个房间已经有 ${GEMINI} 了。`}),
  handoff_busy:()=>({model:'a member still has an open user request; hand off after it settles',user:'有成员的确认请求还没处理完，处理后再交接。'}),
  room_member_required:()=>({model:`${GEMINI} setting needs the room member (member=<id from status>)`,user:`设置 ${GEMINI} 的模型或开关时，需要指明是哪个成员。`}),
  room_host_required:()=>({model:`${GEMINI} joins via room only (no pair launch/resume); nothing started`,user:`${GEMINI} 只通过房间接入，不能单独配对或恢复。`}),
  invalid_hook_host:()=>({model:`${GEMINI} has no hook identity; use room tools`}),
  runtime_in_use:()=>({model:'refused: only nxbridge-launched members that left the room can be reclaimed; nothing stopped',user:'只能回收已离开房间、由 nxbridge 启动的成员；协作中的成员和你的窗口保持运行。'}),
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

  paused:()=>({model:'pair/room paused; msgs kept; user resumes',user:'房间已暂停，消息已保留。'}),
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
  agy_invalid_frame:{en:'agy sent an invalid reply',zh:'agy 回了一条无效的消息'},
  agy_rpc_timeout:{en:'agy did not answer in time',zh:'agy 没有及时响应'},
  agy_native_request_reused:{en:'duplicate request id from agy; reconnecting',zh:'agy 重复使用了请求编号，正在重连'},
  agy_stop_unverified:{en:'turn end or process close could not be confirmed',zh:'这一轮的结束或进程关闭没能确认'},
  agy_unconfirmed:{en:'outcome of a submitted msg unknown; not replayed',zh:'已提交的消息结果不明，不会自动重发'},
  agy_midturn_unconfirmed:{en:'mid-turn delivery could not be verified in transcript; not auto-replayed',zh:'轮中插入的消息没能在记录里确认，不会自动重发'},
  image_scope_paused:{en:'model service refused images (or no image endpoint)',zh:'模型服务拒绝了图片'},
  image_text_limit:{en:'msg text too long to send w/ images',zh:'带图片的消息正文太长'},
  agy_prompt_limit:{en:'msg + room rules exceed its prompt limit',zh:'消息加上房间规则后超过了它的提示长度上限'},
  image_render_limit:{en:'msg batch too large to send',zh:'这批消息太大，没法一次送出'},

  agy_idle_unverified:{en:'idle state unverified; msgs held',zh:'的空闲状态还没确认，消息先暂缓'},
  agy_recovery_resetting:{en:'resetting its session after an unclear turn; msgs queued',zh:'上一轮结果不明，正在重置它的会话，消息先排队'},
  agy_recovery_close_unverified:{en:'held: session reset after an unclear turn failed; msgs kept until agy reconnects or the user has Gemini disabled + re-enabled',
    zh:'上一轮结果不明，重置会话也没成功：消息先保留，等 agy 重新连上，或者你让成员把 Gemini 停用再启用'},
  agy_recovery_close_unsupported:{en:"held: unclear turn, and this agy can't close sessions, so no auto reset; msgs kept until agy reconnects or the user has Gemini disabled + re-enabled",
    zh:'上一轮结果不明，而这个 agy 版本不支持关闭会话，没法自动重置：消息先保留，等 agy 重新连上，或者你让成员把 Gemini 停用再启用'},
  agy_recovery_already_used:{en:'held: turn unclear again after its auto reset (no verified turn since), no 2nd reset; msgs kept until agy reconnects or the user has Gemini disabled + re-enabled',
    zh:'自动重置后又有一轮结果不明（中间没有确认正常的一轮），不再自动重置：消息先保留，等 agy 重新连上，或者你让成员把 Gemini 停用再启用'},
  agy_recovery_active_tools:{en:'held: turn unclear and a tool still shows running; no reset until it finishes; msgs kept until it does, agy reconnects, or the user has Gemini disabled + re-enabled',
    zh:'上一轮结果不明，而且还有工具显示在运行，等它结束前不会重置：消息先保留，等工具结束、agy 重新连上，或者你让成员把 Gemini 停用再启用'},
  agy_recovery_config_unverified:{en:'held: a model-setting change got no answer, so its state is unverified; msgs kept until agy reconnects or the user has Gemini disabled + re-enabled',
    zh:'模型设置的修改没有得到回应，现在的状态没法确认：消息先保留，等 agy 重新连上，或者你让成员把 Gemini 停用再启用'},
  agy_native_user_unavailable:{en:'a user request went unanswered (no eligible window, or expired); got "cancelled"',zh:'有一个确认请求没等到回答（没有能弹出的窗口，或已超时），已按“取消”告诉它'},
  agy_native_user_ambiguous:{en:'a user request went unanswered (multiple active user windows in one batch); got "cancelled"',zh:'有一个确认请求没等到回答（同一批消息来自多个活动用户窗口），已按“取消”告诉它'},

  agy_refusal:{en:'refused the msg',zh:'拒收了这条消息'},
  agy_cancelled:{en:'cancelled its turn; outcome unknown, not auto-replayed',zh:'取消了这一轮，这条消息有没有处理过不确定，不会自动重发'},
};
const PERMANENT:readonly string[]=['agy_previous_unresolved','agy_open_conflict','agy_session_unverified','agy_protocol_version','agy_resume_unsupported'];

const AGY_GENERIC:AgyReason={en:'unreachable',zh:'暂时连不上'};
export function agyReason(code:string|undefined):AgyReason{
  if(code&&AGY_REASONS[code])return AGY_REASONS[code]!;
  const rpc=code?/^agy_rpc_(-?\d+)$/.exec(code):null;
  if(rpc)return{en:'agy error '+rpc[1],zh:'agy 返回错误 '+rpc[1]};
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


export interface AgyStatusInput {state:string;code?:string;nextAt?:number;now:number;member?:string;host?:Host;recoveryPossible?:true;progress?:AgyTurnProgress}
const AGY_PROGRESS_TEXT:Record<Exclude<AgyTurnProgress['kind'],'submitted'>,{zh:string;en:string}>={
  thinking:{zh:'正在思考',en:'thinking activity'},
  tool:{zh:'正在使用工具',en:'tool activity'},
  response:{zh:'正在写回复',en:'response activity'},
};




export function agyStatusText({state,code,nextAt,now,member='Gemini',host='agy',recoveryPossible,progress}:AgyStatusInput):{zh:string;en:string}|undefined{
  if(state==='busy'&&progress){
    const seconds=Math.max(0,Math.floor((now-progress.at)/1000));
    if(seconds>=60){
      const minutes=Math.floor(seconds/60);
      return{en:`${member}: no new progress for ${minutes} min`,zh:`${member}：已 ${minutes} 分钟没有新进度`};
    }
    if(progress.kind==='submitted')
      return{en:`${member}: turn submitted, awaiting its first progress update`,zh:`${member}：正在处理，还没有进度`};
    const text=AGY_PROGRESS_TEXT[progress.kind];
    return{en:`${member}: ${text.en} (${seconds}s ago)`,zh:`${member}：${text.zh}（${seconds} 秒前）`};
  }
  const wait=relativeWait(nextAt,now);

  if(state==='disabled')return{en:`${member}: off (hosts.${host}.enabled=false); not woken`,zh:`${member} 已在设置里关闭（hosts.${host}.enabled=false），不会被唤醒`};
  if(state==='waiting_user'){
    if(code)return{en:`${member}: ${agyReason(code).en}`,zh:`${member} ${agyReason(code).zh}`};
    return{en:`${member}: waits for the user's answer in the originating window`,zh:`${member} 在等你确认一个请求`};
  }
  if(state==='held'&&code){
    const reason=recoveryPossible?agyUnclearTurnReason(code,recoveryPossible):agyReason(code);
    return{en:`${member}: ${reason.en}`,zh:`${member} ${reason.zh}`};
  }
  if(state!=='offline'&&!(state==='ready'&&code&&nextAt!==undefined))return undefined;

  if(!code)return{en:`${member}: not running; starts when a msg needs it`,zh:`${member} 目前没有运行，有消息给它时会自动启动`};
  const reason=agyReason(code);
  return{en:`${member}: ${reason.en}; msgs kept, auto-retry ${wait.en}`,zh:`${member} ${reason.zh}；发给它的消息先保存着，nxbridge ${wait.zh}${PERMANENT.includes(code)?'再':'自动'}重试`};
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


export function agyEnrollmentStatusText(members:readonly {name:string;host:string;rules_gap?:MemberRulesGap}[],joining='Gemini'):{en:string;zh:string}{
  const clauses:Record<string,{en:string;zh:string}>={
    claude:{en:' (next turn)',zh:'（下一轮对话时换上）'},
    codex:{en:' (next session start or compaction)',zh:'（下次新会话或压缩上下文时换上）'},
  };
  const reason=(member:typeof members[number])=>{
    const gap=member.rules_gap;
    if(gap?.code==='unsupported_engine')return gap.version
      ?{en:` (Claude Code ${clip(gap.version)} can't confirm the new rules)`,zh:`（Claude Code ${clip(gap.version)} 无法确认已收到新规则）`}
      :{en:" (Claude Code version unreadable; can't confirm the new rules)",zh:'（读不到 Claude Code 版本，无法确认已收到新规则）'};
    if(gap?.code==='delivery_unverified')return{en:' (rules sent; receipt not confirmed)',zh:'（规则已送出，但没能确认收到）'};
    return clauses[member.host]??{en:'',zh:''};
  };
  const parts=members.map(member=>({name:clip(member.name),reason:reason(member)}));
  const en=parts.map(part=>part.name+part.reason.en).join(', '),zh=parts.map(part=>part.name+part.reason.zh).join('、');
  const gap=members.some(member=>member.rules_gap),name=clip(joining);
  return{en:`${name} joins once every member runs the new rules; waiting on: ${en}; the room works as before meanwhile${gap?'':', nothing to do'}`,
    zh:`${name} 要等房间里的成员都换上新规则后才会加入，还在等：${zh}。在这之前房间照常工作${gap?'':'，你不用做什么'}。`};
}
const STATE_ZH:Record<string,string>={ready:'就绪',busy:'工作中',needsHuman:'等待用户',offline:'离线',unknown:'未知',paused:'已暂停',starting:'启动中'};
const HOST_LABEL:Record<string,string>={claude:'Claude',codex:'Codex',agy:'Gemini'};
const hostName=(host:unknown)=>typeof host==='string'?HOST_LABEL[host]??host:'成员';
interface MemberView {member_id?:string;name?:string;label?:string;host?:string;state?:string;enabled?:boolean;user_window?:string;launch_failure?:{code?:string};mod_reload_restart?:{status_text?:{zh:string}};model?:string;unavailable_recommendations?:readonly string[];claude_context_hold?:{zh:string;en:string}}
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
  formation_origin_changed:{en:'not started: the window that formed the room left it or changed owner; check the room members (adding this host again starts a new member)',
    zh:'没有启动：组房间的那个窗口已离开房间或换了归属；请查看房间成员（需要的话重新加成员，那会是新的成员）'},
  formation_origin_disabled:{en:'waiting: nxbridge is off for the window that formed the room; turning it back on continues the start',
    zh:'等待中：组房间的那个窗口关闭了 nxbridge；重新打开后会继续启动'},
  formation_activation_held:{en:'waiting: start held while this member or the room is paused; resuming continues it',
    zh:'等待中：这个成员或房间暂停了，恢复后会继续启动'},
  formation_permission_changed:{en:'starting: permissions became stricter; retrying automatically with the stricter setting',
    zh:'启动中：权限设置变严了，nxbridge 会按更严的设置自动重试'},
  autonomous_policy_unavailable:{en:"not started: Codex refused nxbridge's background run settings; fix or update Codex (nxbridge doctor shows details), then the user runs `nxbridge room resume --room <room ID>` in a terminal to retry this same member with its original work (room ID in nxbridge status); no second member is created",
    zh:'没有启动：Codex 不接受 nxbridge 的后台运行设置；请先检查或升级 Codex（可运行 nxbridge doctor 查看），再在终端运行 nxbridge room resume --room <房间 ID>（房间 ID 见 nxbridge status），会用同一个成员和原来的工作重试，不会另建一个'},
  creation_evidence_missing:{en:"start result can't be proven: the ownership or exit proof this start needs is missing or can't be verified (eg records from an older nxbridge); its work is kept and nxbridge won't create another; only the original session reappearing or its verified exit clears this (no forced clear); other windows are unaffected",
    zh:'启动结果无法证明：这次启动所需的归属或退出证据缺失或无法核实（比如旧版本 nxbridge 留下的记录）；它的工作保留着，nxbridge 不会另建一个；只有原来的会话重新出现或确认它已退出才能解除（不能强制解除）；其他窗口不受影响'},
  session_unverified:{en:"start result unknown: its session isn't verified yet; its work is kept and nxbridge won't create another; the user can run `nxbridge room resume --room <room ID>` to re-check it; other windows are unaffected",
    zh:'启动结果不明：还没核验到它的会话；它的工作保留着，nxbridge 不会另建一个；可以运行 nxbridge room resume --room <房间 ID> 让 nxbridge 重新核对；其他窗口不受影响'},
};

export function launchFailureText(code:string|undefined):{en:string;zh:string}|undefined{
  if(!code)return undefined;
  return LAUNCH_FAILURE_TEXT[code]??{en:`unavailable (${code}); see nxbridge status`,zh:`暂时不可用（原因代码 ${code}），可运行 nxbridge status 查看`};
}
interface NativeRequestView {kind?:string;expires_at?:number;label?:string;tool_only?:boolean}

const memberName=(member:MemberView)=>{const name=member.label??member.name??hostName(member.host),host=hostName(member.host);return name.toLowerCase()===host.toLowerCase()?name:`${name}（${host}）`;};
const memberLine=(member:MemberView,agy:string|undefined,self:boolean)=>{const failure=launchFailureText(member.launch_failure?.code)?.zh,refresh=member.mod_reload_restart?.status_text?.zh;return`${self?'本窗口':'成员'}：${memberName(member)} · ${STATE_ZH[member.state??'']??member.state??'未知'}${member.enabled===false?' · nxbridge 已关闭':''}${agy?' · '+agy:''}${refresh?' · '+refresh:failure?' · '+failure:''}${fallbackText(member)?' · '+fallbackText(member):''}`;};
const agyText=(agy:any,member:MemberView,now:number)=>agy&&member.host==='agy'&&(!agy.memberId||agy.memberId===member.member_id)?agyStatusText({
  state:agy.state,code:agy.code,nextAt:agy.nextAt,now,member:member.label??member.name??'Gemini',host:member.host,
  recoveryPossible:agy.recoveryPossible,progress:agy.progress,
})?.zh:undefined;

export function nativeRequestLines(requests:readonly NativeRequestView[]|undefined,now:number):string[]{
  const counts=new Map<string,number>();
  for(const request of requests??[])if(!request.tool_only&&(!request.expires_at||request.expires_at>now)){const name=request.label??'房间成员';counts.set(name,(counts.get(name)??0)+1);}
  return[...counts].map(([name,count])=>`${name} 有 ${count} 个请求等你在本窗口确认`);
}

interface QuestionRow {user_routing?:{state?:string;member_id?:string;same_window?:boolean;reason?:string;tool_only?:boolean};expires_at?:string;userAudience?:string;userRouting?:{state?:string;origin?:{peerId?:string};resumeOnHuman?:number;reason?:string;toolOnly?:boolean};expiresAt?:number}

export function questionRoutingLines(questions:readonly QuestionRow[]|undefined,members:readonly MemberView[],now:number,selfId?:string):string[]{
  const held=new Map<string,number[]>(),routed=new Map<string,number>(),fullForms=new Set<string>();
  for(const q of questions??[]){
    const state=q.user_routing?.state??q.userRouting?.state,expires=typeof q.expiresAt==='number'?q.expiresAt:q.expires_at?Date.parse(q.expires_at):NaN;
    if(Number.isFinite(expires)&&expires<=now)continue;
    const id=q.user_routing?.member_id??q.userRouting?.origin?.peerId,member=members.find(item=>item.member_id===id);
    const where=id&&id===selfId?'本窗口':member?memberName(member):'你的窗口';
    if((q.user_routing?.tool_only||q.userAudience==='forward'&&q.userRouting?.toolOnly)&&(state==='routed'||q.user_routing?.same_window||q.userRouting?.resumeOnHuman)){
      fullForms.add(where);continue;
    }
    if(state==='held'){
      const reason=q.user_routing?.same_window||q.userRouting?.resumeOnHuman?'same_window':
        q.user_routing?.reason??q.userRouting?.reason??'user_window_unavailable';
      const dates=held.get(reason)??[];
      dates.push(expires);held.set(reason,dates);
    }
    else if(state==='routed'){
      routed.set(where,(routed.get(where)??0)+1);
    }
  }
  const lines=[...routed].map(([where,count])=>where==='本窗口'?`${count} 个要你决定的问题在本窗口等你回答`:`${count} 个要你决定的问题已转到 ${where}，请在那个窗口里回答`);
  for(const where of fullForms)lines.push(`有问题需要你决定，已保存。在${where==='本窗口'?'这个窗口里':` ${where} 窗口里`}发一句话（比如“继续”），就会弹出完整的问题。`);
  for(const [reason,dates] of held){
    const first=Math.min(...dates.filter(Number.isFinite));
    const until=Number.isFinite(first)?`（${relativeWait(first,now).zh}过期）`:'';
    const prefix=dates.length===1?'问题已保存':`${dates.length} 个问题已保存`;
    lines.push(reason==='same_window'?`${prefix}，你回到那个窗口时再问${until}`:
      reason==='native_form_unavailable'?`${prefix}。当前窗口无法完整显示表单，请到支持的窗口重新提出${until}`:
      `${prefix}，暂未发送。请在继续对话的窗口重新提出${until}`);
  }
  return lines;
}




export function formatRoomStatus(status:any,now=Date.now()):string{
  const members:MemberView[]=Array.isArray(status?.members)?status.members:[],selfId=status?.self_member_id??status?.self?.id;
  const ordered=[...members.filter(member=>member.member_id===selfId),...members.filter(member=>member.member_id!==selfId)];
  return[
    `房间（${members.length} 人）${status?.room?.paused?'· 已暂停（nxbridge resume 恢复）':''}`,
    ...ordered.map(member=>memberLine(member,agyText(status?.agy,member,now),member.member_id===selfId)),
    ...ordered.flatMap(member=>member.claude_context_hold?[member.claude_context_hold.zh]:[]),
    ...nativeRequestLines(status?.native_requests,now),
    ...questionRoutingLines(status?.questions,members,now,selfId),
    ...(status?.room_notice_pending?['有房间提醒待取，继续当前会话时会提示取件。']:[]),
    ...(status?.agy_enrollment?.status_text?.zh?[status.agy_enrollment.status_text.zh]:[]),
    ...(status?.outbound?.status_text?.zh?[status.outbound.status_text.zh]:[]),
  ].join('\n');
}
interface GlobalRoomPeer {
  id:string;cwd?:string;owner?:string;state?:string;enabled?:boolean;host_enabled?:boolean;
  in_foreground?:boolean;user_window?:string;worker?:{phase?:string};launchFailure?:{code?:string};
  takeoverCommand?:string;recovery?:{state?:string};
}

export function formatGlobalRoomRows(rooms:readonly any[]|undefined,peers:readonly GlobalRoomPeer[]=[],now=Date.now()):string[]{
  return(rooms??[]).map((room,index)=>{
    const members:MemberView[]=Array.isArray(room?.members)?room.members:[];
    const cwd=members.map(member=>peers.find(peer=>peer.id===member.member_id)?.cwd).find(Boolean);
    const roomMemberLine=(member:MemberView)=>{
      const peer=peers.find(item=>item.id===member.member_id);
      const id=member.member_id?` · ID ${member.member_id}`:'';
      const disabled=member.enabled===false||peer?.enabled===false||peer?.host_enabled===false;
      const foreground=member.user_window==='here'||peer?.in_foreground===true||peer?.user_window==='here'||peer?.worker?.phase==='user'||peer?.worker?.phase==='handoff';
      const launchFailed=Boolean(member.launch_failure?.code||peer?.launchFailure);
      const open=!room?.paused&&!disabled&&!foreground&&!launchFailed&&member.member_id&&peer?.owner==='nxbridge'
        &&(member.host==='codex'||member.host==='claude')&&peer.recovery?.state!=='exhausted'
        ?` · 转前台：${peer.takeoverCommand??`nxbridge open ${member.host} --member ${member.member_id}${member.host==='claude'&&(peer.state??member.state)==='busy'?' --interrupt':''}`}`:'';
      return memberLine(member,agyText(room?.agy,member,now),false)+id+open;
    };
    return[`房间 ${index+1}${room?.id?`（${room.id}）`:''}${cwd?' · '+cwd:''}${room?.paused?' · 已暂停':''}`,...members.map(roomMemberLine),...questionRoutingLines(room?.questions,members,now),...(room?.agy_enrollment?.status_text?.zh?[room.agy_enrollment.status_text.zh]:[])].join('\n');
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




export function deliveryHeldNotice({id,code,label='Gemini',outcome='unknown',recoveryPossible}:{id:string;code?:string;label?:string;outcome?:'unknown'|'refused';recoveryPossible?:true}):string{
  const reason=outcome==='unknown'?agyUnclearTurnReason(code,recoveryPossible):agyReason(code);
  return`nxbridge: ${label} ${outcome==='refused'?"didn't take":'did not confirm'} msg ${id} (${reason.en}); original kept; check member status, then resend or reassign`;
}
export function agyRecoveryBlockedNotice(code:AgyRecoveryBlock):string{
  const cause=code==='agy_recovery_close_unsupported'?"turn unclear; its agy can't close sessions, so no auto reset":
    code==='agy_recovery_already_used'?'turn unclear again after its auto reset (no verified turn since); no 2nd reset':
    code==='agy_recovery_active_tools'?'turn unclear and a tool still shows running; no reset until it finishes':
    code==='agy_recovery_config_unverified'?'model-setting change got no answer, so its state is unverified':'session reset failed after an unclear turn';
  return `nxbridge: Gemini ${cause}; msgs to it kept${code==='agy_recovery_config_unverified'?'':', not auto-replayed'}; reassign urgent work; tell the user only if Gemini is needed (fix = disable + re-enable Gemini via set_enabled, on the user's word)`;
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
