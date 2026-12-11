import test from 'node:test';
import assert from 'node:assert/strict';
import {questionRoutingLines,
  AGY_FIELD_DESCRIPTIONS,AGY_TOOL_DESCRIPTIONS,AGY_UNKNOWN_TOOL_MESSAGE,HOOK_DENY_REASONS,IMAGE_COPY,NATIVE_REQUEST_EXPIRED_MESSAGE,PAIR_VALID_CODES,PERMISSION_FIELD_TITLE,
  ROOM_CONTEXT_OVERRIDES,ROOM_FIELD_DESCRIPTIONS,ROOM_ONLY_CODES,agyRecoveryBlockedNotice,agyStatusText,roomCodeScope,roomErrorCodes,clip,deliveryHeldNotice,formatGlobalRoomRows,formatRoomStatus,
  memberJoinedText,nativeRequestLines,nativeRequestNotice,optionLabelZh,permissionMessage,permissionOptionLabels,permissionSummary,relativeWait,roomContextNotice,
  roomErrorText,roomImagesLine,roomReplyHint,roomSendResult,agyEnrollmentStatusText,launchFailureText,AGY_REARM,AGY_REASONS,type AgyFailureFacts,
  providerPauseStatusText,resumeClock,type ProviderPauseView,
} from '../integration/room-copy.js';
import type {ProviderPause} from '../broker/rooms/agy-provider-state.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {userQuestionFeedback} from '../integration/mcp/question-audience.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {build} from 'esbuild';
import {fileURLToPath} from 'node:url';

const HAN=/\p{Script=Han}/u;

test('规则采纳缺口说明实际原因，不再承诺无需操作；加入者名称按数据提供',()=>{
  for(const rules_gap of [
    {code:'unsupported_engine' as const,version:'2.1.329'},
    {code:'unsupported_engine' as const},
    {code:'delivery_unverified' as const},
  ]){
    const text=agyEnrollmentStatusText([{name:'Claude',host:'claude',rules_gap}],'Codex');
    assert.match(text.en,/^Codex joins/);assert.match(text.zh,/^Codex 要等/);
    assert.doesNotMatch(text.en,/nothing to do/);assert.doesNotMatch(text.zh,/你不用做什么/);
    assert.doesNotMatch(text.en,HAN);
    if(rules_gap.code==='delivery_unverified')assert.match(text.en,/receipt not confirmed/);
    else assert.match(text.en,/can't confirm the new rules/);
  }
});

const CJK=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

const UNMAPPED=['pairing_human_origin_required','room_changed','agy_room_duplicate','image_text_limit','image_capture_unavailable','handoff_busy','room_client_required',
  'room_member_required','root_tool_unverified','native_request_unavailable','composer_unverified','runtime_in_use','runtime_room_managed','room_host_required','invalid_hook_host',
  'room_session_required','room_recovery_held','invalid_room_route','room_required','legacy_pair','room_addressee_required','room_topic_required','topic_changed',
  'message_unavailable','room_invalid_member','room_invalid_roster','room_claim_changed','image_count_limit','image_source_ambiguous','image_batch_limit','image_size',
  'image_invalid','image_capture_expired','image_capture_busy','image_capture_write','image_format_unsupported','image_decoder_failed','image_decode_timeout',
  'image_animation_unsupported','image_dimensions','image_render_limit','image_type_mismatch','image_scope_paused','room_route_changed','room_missing',
  'room_promotion_pending','question_changed','ambiguous_reply','unknown_room_member','ambiguous_room_member','image_render_failed',
  'agy_profile_busy','agy_profile_unsupported','agy_profile_unverified','agy_profile_unapplied','agy_invalid_native_decision','agy_room_changed'];

const AGY_RUNTIME=['agy_unavailable','agy_previous_unresolved','agy_render_unavailable','agy_stop_unverified','agy_open_pending',
  'agy_stale_route','agy_adapter_closed','agy_launch_path','agy_open_conflict','agy_session_unverified','agy_resume_unsupported','agy_open_unverified',
  'agy_native_request_reused','agy_not_idle','agy_empty_prompt','agy_images_unsupported','agy_submit_fenced',
  'agy_protocol_version','agy_unconfirmed','agy_midturn_unconfirmed',
  'agy_record_unverified','agy_disconnected','agy_invalid_frame','agy_rpc_timeout','agy_frame_limit','agy_quota','agy_login_required','agy_rpc_-32000',
  'agy_idle_unverified','agy_recovery_resetting','agy_recovery_close_unverified','agy_recovery_close_unsupported','agy_recovery_already_used',
  'agy_recovery_active_tools','agy_recovery_config_unverified',
  'agy_native_user_unavailable','agy_native_user_ambiguous','agy_refusal','agy_cancelled',
  'agy_model_not_found','agy_provider_error','agy_permission_denied','agy_spend_cap','agy_turn_no_output'];

test('每个未映射的房间代码都有英文模型文字；用户文字是中文且叫“房间”',()=>{
  for(const code of [...UNMAPPED,...ROOM_ONLY_CODES,...ROOM_CONTEXT_OVERRIDES,...AGY_RUNTIME]){
    const text=roomErrorText(code,{name:'gemni',ref:'ab12',members:['claude','codex','gemini']});
    assert.ok(text,code);
    assert.ok(text.model.length>10,code);
    assert.doesNotMatch(text.model,CJK,code);
    if(text.user){assert.match(text.user,HAN,code);assert.doesNotMatch(text.user,/聊天室/,code);}

    if(text.user)assert.doesNotMatch(text.user,/^未发送|未发送；/,code);
  }
  assert.equal(roomErrorText('some_pair_code'),undefined);

  for(const code of ['agy_claim_changed','agy_native_stale','agy_no_active_prompt','agy_close_unsupported','agy_close_unverified','agy_mcp_unverified'])assert.equal(roomErrorText(code),undefined,code);
  for(const code of UNMAPPED)assert.ok(roomErrorCodes().includes(code),code);
  for(const code of roomErrorCodes())assert.doesNotMatch(roomErrorText(code,{name:'x',ref:'y',members:['a']})!.model,CJK,code);
  assert.equal(roomErrorText('unknown_tool'),undefined);
  assert.equal(AGY_UNKNOWN_TOOL_MESSAGE,'not a room tool; Gemini uses room tools only');
});

test('收件人和回复编号错误带上名单和编号，让模型自己改',()=>{
  assert.deepEqual(roomErrorText('unknown_room_member',{name:'gemni',members:['codex','gemini']}),
    {model:"not sent: no member 'gemni'; members: codex, gemini; fix to + resend",user:'没有名叫“gemni”的成员。当前成员：codex、gemini。'});
  assert.match(roomErrorText('unknown_room_member',{name:'x'})!.model,/members -> status/);
  assert.equal(roomErrorText('unknown_reply',{ref:'ab12'})!.model,"not sent: reply ref ab12 matches no msg here; use header's reply address");
  assert.match(roomErrorText('agy_quota')!.model,/^Gemini out of quota/);
  assert.equal(roomErrorText('agy_stop_unverified')!.model,'Gemini turn end or process close could not be confirmed; check status before resending');
  assert.deepEqual(roomErrorText('agy_invalid_native_decision'),{model:'answer did not match the pending Gemini permission/form request; not applied',user:'这个回答和 Gemini 的请求对不上，没有生效。'});
  assert.match(roomErrorText('agy_room_changed')!.model,/room membership changed; re-check status/);
  assert.deepEqual(roomErrorText('unpaired'),{model:'pair-only command; this window is in a room (use room tools)',user:'这是两人配对才有的操作，这个窗口在房间里。'});

  assert.deepEqual(roomErrorText('paused',{room_id:'r-7'}),{model:'room r-7 paused; msgs kept; user resumes via `nxbridge room resume --room r-7` in an independent terminal',user:'房间已暂停，消息已保留。在独立终端运行 nxbridge room resume --room r-7 恢复。'});
  assert.deepEqual(roomErrorText('paused'),{model:'pair/room paused; msgs kept; user resumes',user:'房间已暂停，消息已保留。'});
  assert.deepEqual(roomErrorText('runtime_in_use',{room_id:'r-7',member_id:'m-1'}),{model:'refused: member still in room r-7; nothing stopped; to reclaim, user runs `nxbridge room leave --room r-7 --member m-1` then `nxbridge retire --member m-1` in an independent terminal',
    user:'这个成员还在房间里，nxbridge 不会回收它。要回收的话，先在独立终端运行 nxbridge room leave --room r-7 --member m-1 让它离开，再运行 nxbridge retire --member m-1。'});
  assert.match(roomErrorText('runtime_in_use')!.user!,/先在独立终端运行 nxbridge room leave --room <房间 ID> --member <成员 ID>/);

  assert.deepEqual(roomErrorText('room_required'),{model:"not sent: op, close and reply links work only in an already formed room and can't form one; send a plain msg first (your first send forms the room) or ask the user to form one",user:'这个操作只能在已经组成的房间里用（转达、结案和回复链接都不能用来组房间）；先发一条普通消息就会组房间。'});
  assert.match(roomErrorText('agy_prompt_limit')!.model,/shorten|shorter/);
  assert.match(roomErrorText('agy_prompt_limit')!.user!,/文件路径/);
});

test('Gemini 状态：按原因给中英文，带相对时间，不承诺自动送达',()=>{
  const now=1_000_000;
  assert.deepEqual(agyStatusText({state:'offline',code:'agy_quota',nextAt:now+120_000,now}),
    {en:'Gemini: out of quota; msgs kept, auto-retry ~2m',zh:'Gemini 的额度暂时用完了；发给它的消息先保存着，nxbridge 约 2 分钟后自动重试'});
  assert.match(agyStatusText({state:'offline',code:'agy_login_required',nextAt:now+30_000,now})!.en,/auto-retry ~30s$/);
  assert.match(agyStatusText({state:'offline',code:'agy_open_conflict',nextAt:now+300_000,now})!.zh,/约 5 分钟后再重试/);
  assert.equal(agyStatusText({state:'offline',code:'agy_unavailable',nextAt:now+30_000,now})!.en,'Gemini: agy not found or failed to start; user checks install / hosts.agy.binary; msgs kept, auto-retry ~30s');
  assert.match(agyStatusText({state:'offline',code:'agy_login_required',now})!.zh,/在终端运行 agy acp --login 登录一次，或给 agy 配好 API key 或 Google Cloud 凭据/);
  assert.match(agyStatusText({state:'offline',code:'agy_rpc_-32000',now})!.en,/agy error -32000/);

  assert.equal(agyStatusText({state:'held',code:'agy_idle_unverified',now})!.en,'Gemini: idle state unverified; msgs held');
  assert.match(agyStatusText({state:'held',code:'agy_stop_unverified',recoveryPossible:true,now})!.zh,/可能只完成了一部分.*可能先重置/);
  assert.match(agyStatusText({state:'held',code:'agy_recovery_resetting',now})!.zh,/正在重置/);
  const failedReset=agyStatusText({state:'held',code:'agy_recovery_close_unverified',now})!;
  assert.match(failedReset.en,/reset after an unclear turn failed; msgs kept/);
  assert.doesNotMatch(failedReset.en,/auto-retry|set_enabled/);
  assert.match(failedReset.zh,/\/nxbridge on agy/);assert.doesNotMatch(failedReset.zh,/\/nxbridge off agy/);
  assert.doesNotMatch(failedReset.zh,/让成员把 Gemini 停用再启用/);
  assert.doesNotMatch(agyRecoveryBlockedNotice('agy_recovery_close_unsupported'),/reset failed|via set_enabled/);
  assert.doesNotMatch(agyRecoveryBlockedNotice('agy_recovery_already_used'),/reset failed|via set_enabled/);
  assert.match(agyRecoveryBlockedNotice('agy_recovery_already_used'),/\/nxbridge on agy/);
  assert.doesNotMatch(agyRecoveryBlockedNotice('agy_recovery_already_used'),/\/nxbridge off agy/);
  assert.match(agyStatusText({state:'offline',now})!.zh,/没有运行，有消息给它时会自动启动/);
  assert.match(agyStatusText({state:'offline',code:'agy_claim_changed',nextAt:now-1,now})!.en,/unreachable; msgs kept, auto-retry soon/);
  assert.match(agyStatusText({state:'waiting_user',code:'agy_native_user_unavailable',now})!.zh,/已按“取消”告诉它/);
  assert.match(agyStatusText({state:'disabled',now})!.en,/off \(hosts\.agy\.enabled=false\); not woken.*Claude\/Codex can propose.*outside Claude\/Codex/);
  assert.match(agyStatusText({state:'disabled',now})!.zh,/hosts\.agy\.enabled=false.*提出提案的窗口确认.*独立终端运行 nxbridge config set hosts\.agy\.enabled true/);
  assert.deepEqual(agyStatusText({state:'disabled',code:'host_disabled',now}),agyStatusText({state:'disabled',now}));
  assert.match(agyStatusText({state:'disabled',code:'member_disabled',now})!.zh,/\/nxbridge on agy.*nxbridge on agy/);
  assert.doesNotMatch(agyStatusText({state:'disabled',code:'member_disabled',now})!.zh,/hosts\.agy\.enabled/);
  for(const state of ['ready','busy','starting'])assert.equal(agyStatusText({state,now}),undefined);
  assert.equal(agyStatusText({state:'held',now}),undefined);
  for(const code of AGY_RUNTIME){
    const text=agyStatusText({state:'offline',code,nextAt:now+5_000,now})!;
    assert.doesNotMatch(text.en,HAN);assert.doesNotMatch(text.en,/agy_/);assert.doesNotMatch(text.zh,/agy_|房间|自动送达/);
  }
  assert.deepEqual(relativeWait(now+61_000,now),{en:'~1m',zh:'约 1 分钟后'});
  assert.deepEqual(relativeWait(now+2_000,now),{en:'~5s',zh:'约 5 秒后'});
});

const REARM_ZH='在 Claude 输入框输入 /nxbridge on agy 让它继续（独立终端里是 nxbridge on agy）',REARM_EN="user types /nxbridge on agy in Claude (or nxbridge on agy in a terminal); AI can't re-enable";
const UNSEEN={zh:'上一轮收到的消息没有看到它处理，不会自动重发',en:'no work seen on the last msg; not auto-resent'};

const fail=(code:string,extra:Partial<AgyFailureFacts>={}):AgyFailureFacts=>({code,partial:false,at:1,...extra});
const pause=(kind:ProviderPause['kind'],attempts=1,resumeAt?:number):ProviderPause=>({kind,attempts,...(resumeAt===undefined?{}:{resumeAt}),configFingerprint:'f',observedAt:1});

const pauseRow=(now:number)=>(turnFailure:AgyFailureFacts,providerPause:ProviderPause,extra:{recommendedModel?:string;memberId?:string;rearmPending?:boolean;modelSelectionProtected?:boolean}={memberId:'g1'})=>
  agyStatusText({state:'held',code:turnFailure.code,nextAt:providerPause.resumeAt,now,turnFailure,providerPause,...extra})!;

test('Gemini 暂停状态 R1–R3：服务报错定时恢复，到上限或重复 404 后暂停并由用户放行',()=>{
  const now=1_000_000,row=pauseRow(now);
  assert.equal(REARM_ZH,AGY_REARM.zh);assert.equal(REARM_EN,AGY_REARM.en);

  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503,model:'gemini-x'}),pause('provider_error',1,now+60_000)),{
    zh:`Gemini 上一轮失败：模型服务暂时不可用（返回 503）（当前模型：gemini-x）；${UNSEEN.zh}。之后的新消息先存着，nxbridge 约 1 分钟后自动恢复给它送消息。`,
    en:`Gemini: last turn failed: model service temporarily unavailable (503) (model: gemini-x); ${UNSEEN.en}; new msgs kept, delivery resumes ~1m`});
  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:404}),pause('provider_error',1,now+60_000)),{
    zh:`Gemini 上一轮失败：模型服务拒绝了请求（返回 404）（模型未知）；${UNSEEN.zh}。之后的新消息先存着，nxbridge 约 1 分钟后自动恢复给它送消息。`,
    en:`Gemini: last turn failed: model service refused the request (404) (model: unknown); ${UNSEEN.en}; new msgs kept, delivery resumes ~1m`});
  assert.match(row(fail('agy_provider_error'),pause('provider_error',2,now+300_000)).zh,/^Gemini 上一轮失败：模型请求失败（模型未知）；.*约 5 分钟后自动恢复/);

  const unavailable=row(fail('agy_unavailable',{model:'gemini-x'}),pause('provider_error',3,now+900_000));
  assert.match(unavailable.zh,/^Gemini 上一轮失败：找不到 agy 程序或没能启动：请确认已安装，或在 nxbridge 配置里填写 hosts\.agy\.binary；.*nxbridge 约 15 分钟后自动恢复给它送消息。$/);
  assert.doesNotMatch(unavailable.zh,/当前模型|模型未知/);assert.match(unavailable.en,/delivery resumes ~15m$/);

  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503,model:'gemini-x'}),pause('provider_error',4)),{
    zh:`Gemini 连续 4 轮失败：模型服务暂时不可用（返回 503）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；服务恢复后${REARM_ZH}。`,
    en:`Gemini: 4 turns failed in a row: model service temporarily unavailable (503); ${UNSEEN.en}; paused, new msgs kept; after the service recovers ${REARM_EN}`});

  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:404,model:'gemini-x'}),pause('provider_error',2)),{
    zh:`Gemini 又一轮失败：模型服务拒绝了请求（返回 404）（当前模型：gemini-x）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；请检查模型服务地址、代理或模型设置，改好后${REARM_ZH}。`,
    en:`Gemini: another turn failed: model service refused the request (404) (model: gemini-x); ${UNSEEN.en}; paused, new msgs kept; after fixing the model service address, proxy or model setting ${REARM_EN}`});
});

test('Gemini 暂停状态 R4–R10：模型不可用给换模型命令，其余按原因写修复和放行',()=>{
  const now=1_000_000,row=pauseRow(now);
  const missing=pause('model_unavailable');

  for(const profileSource of ['recommended',undefined] as const)assert.deepEqual(row(fail('agy_model_not_found',{model:'gemini-x',...(profileSource?{profileSource}:{})}),missing,{memberId:'g1',recommendedModel:'gemini-4-neon'}),{
    zh:`Gemini 上一轮失败：模型「gemini-x」在当前模型服务上不可用（返回 404）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；换成能用的模型就会继续：nxbridge partner-profile agy --member g1 --model gemini-4-neon`,
    en:`Gemini: last turn failed: model 'gemini-x' unavailable on its model service (404); ${UNSEEN.en}; paused, new msgs kept; you may switch it: partner_profile(target_member_id="g1", model="gemini-4-neon"), then tell the user`});
  const ask='ask the user which model, then partner_profile(target_member_id="g1", model=<chosen>)';

  for(const profileSource of ['explicit','config','frozen','host'] as const){
    const chosen=row(fail('agy_model_not_found',{model:'gemini-x',profileSource}),missing,{memberId:'g1',recommendedModel:'gemini-4-neon'});
    assert.match(chosen.zh,/--model gemini-4-neon$/,profileSource);assert.ok(chosen.en.endsWith(ask),profileSource);assert.doesNotMatch(chosen.en,/you may switch/,profileSource);
  }

  const protectedRow=row(fail('agy_model_not_found',{model:'gemini-x',profileSource:'recommended'}),missing,{memberId:'g1',recommendedModel:'gemini-4-neon',modelSelectionProtected:true});
  assert.match(protectedRow.zh,/--member g1 --model gemini-4-neon$/);assert.ok(protectedRow.en.endsWith(ask));assert.doesNotMatch(protectedRow.en,/you may switch/);

  for(const [failure,recommendedModel] of [[fail('agy_model_not_found',{model:'models/gemini-4-neon'}),'gemini-4-neon'],[fail('agy_model_not_found',{model:'gemini-x'}),undefined],[fail('agy_model_not_found'),'gemini-4-neon']] as const){
    const text=row(failure,missing,{memberId:'g1',...(recommendedModel?{recommendedModel}:{})});
    assert.match(text.zh,/--member g1 --model <模型名>$/);assert.ok(text.en.endsWith(ask));
  }
  assert.match(row(fail('agy_model_not_found'),missing).zh,/^Gemini 上一轮失败：当前模型在当前模型服务上不可用（返回 404）；/);
  assert.match(row(fail('agy_model_not_found'),missing,{}).zh,/--member <id> --model <模型名>$/);

  assert.deepEqual(row(fail('agy_permission_denied',{httpStatus:403,model:'gemini-x'}),pause('provider_error')),{
    zh:`Gemini 上一轮失败：模型服务拒绝了请求（返回 403）（当前模型：gemini-x）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；请检查账号权限或代理设置，改好后${REARM_ZH}。`,
    en:`Gemini: last turn failed: model service refused the request (403) (model: gemini-x); ${UNSEEN.en}; paused, new msgs kept; after fixing account permissions or proxy settings ${REARM_EN}`});

  const login={zh:'Gemini 需要登录或可用的凭据：在终端运行 agy acp --login 登录一次，或给 agy 配好 API key 或 Google Cloud 凭据；弄好后会自动继续，发给它的消息先存着。',
    en:'Gemini: needs sign-in/credentials; user runs agy acp --login once in a terminal (or sets up API key / Google Cloud creds); auto-continues after, msgs kept'};
  assert.deepEqual(row(fail('agy_login_required'),pause('auth_required',1,now+30_000)),login);
  assert.deepEqual(row(fail('agy_login_required',{phase:'open'}),pause('auth_required')),login);

  const cap={zh:'Gemini 的账号预付余额或消费额度用完了；充值或调高额度后会自动继续，发给它的消息先存着。',en:'Gemini: prepaid balance or spend cap used up; user tops up or raises the cap; auto-continues after, msgs kept'};
  assert.deepEqual(row(fail('agy_spend_cap',{phase:'open'}),pause('spend_cap',1,now+900_000)),cap);
  assert.deepEqual(row(fail('agy_spend_cap',{phase:'open'}),pause('spend_cap')),cap);
  assert.deepEqual(row(fail('agy_spend_cap'),pause('spend_cap',1,now+900_000)),cap);
  assert.deepEqual(row(fail('agy_spend_cap',{phase:'turn'}),pause('spend_cap')),{
    zh:`Gemini 上一轮失败：账号的预付余额或消费额度用完了；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；充值或调高额度后${REARM_ZH}。`,
    en:`Gemini: last turn failed: prepaid balance or spend cap used up; ${UNSEEN.en}; paused, new msgs kept; after a top-up or a higher cap ${REARM_EN}`});

  assert.deepEqual(row(fail('agy_turn_no_output'),pause('unconfirmed')),{
    zh:`Gemini 上一轮没有任何输出就结束了，原因不明；上一轮收到的消息不会自动重发。已暂停给它送消息，新消息先存着；${REARM_ZH}。`,
    en:`Gemini: last turn ended w/o any output; cause unknown; last msg not auto-resent; paused, new msgs kept; ${REARM_EN}`});

  const partial={zh:'它处理到一半停下了，已做的部分保留，剩下的不会自动接着做',en:'stopped partway; work so far kept; rest not auto-resumed'};
  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503,model:'gemini-x',partial:true}),pause('provider_error')),{
    zh:`Gemini 上一轮失败：模型服务暂时不可用（返回 503）；${partial.zh}。已暂停给它送消息，新消息先存着；确认它做到哪一步后${REARM_ZH}。`,
    en:`Gemini: last turn failed: model service temporarily unavailable (503); ${partial.en}; paused, new msgs kept; after checking how far it got ${REARM_EN}`});
  assert.match(row(fail('agy_quota',{httpStatus:429,partial:true}),pause('quota')).zh,new RegExp(`^Gemini 上一轮失败：模型服务限流或额度不足（返回 429）；${partial.zh}。.*确认它做到哪一步后`));
  assert.match(row(fail('agy_permission_denied',{partial:true}),pause('provider_error')).zh,new RegExp(`（模型未知）；${partial.zh}。.*请检查账号权限或代理设置，改好后`));

  const partialLogin=row(fail('agy_login_required',{partial:true}),pause('auth_required'));
  assert.deepEqual(partialLogin,{
    zh:`Gemini 上一轮失败：需要登录或可用的凭据（在终端运行 agy acp --login 登录一次，或给 agy 配好 API key 或 Google Cloud 凭据）；${partial.zh}。已暂停给它送消息，新消息先存着；登录好后${REARM_ZH}。`,
    en:`Gemini: last turn failed: no usable sign-in or credentials; user runs \`agy acp --login\` once in a terminal, or sets up agy's API key / Google Cloud credentials; ${partial.en}; paused, new msgs kept; after sign-in is fixed ${REARM_EN}`});

  const partialCap=row(fail('agy_spend_cap',{partial:true}),pause('spend_cap',1,now+900_000));
  assert.match(partialCap.zh,new RegExp(`^Gemini 上一轮失败：账号的预付余额或消费额度用完了；${partial.zh}。.*充值或调高额度后`));
  for(const text of [partialLogin,partialCap])assert.doesNotMatch(text.zh,/会自动继续/);
  assert.match(row(fail('agy_spend_cap',{partial:true}),pause('spend_cap')).zh,new RegExp(`${partial.zh}。.*充值或调高额度后`));
  assert.match(row(fail('agy_model_not_found',{model:'gemini-x',partial:true}),missing).zh,new RegExp(`${partial.zh}。.*换成能用的模型就会继续`));
});

test('Gemini 启动时失败不说上一轮也不说消息结局；额度沿用原重试说明；拒答不暂停但写明',()=>{
  const now=1_000_000,row=pauseRow(now);
  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503,phase:'open'}),pause('provider_error',1,now+60_000)),{
    zh:'Gemini 没能启动：模型服务暂时不可用（返回 503）；发给它的消息先存着，nxbridge 约 1 分钟后自动再试。',en:'Gemini: failed to start: model service temporarily unavailable (503); msgs kept, auto-retry ~1m'});
  assert.deepEqual(row(fail('agy_permission_denied',{phase:'open'}),pause('provider_error')),{
    zh:`Gemini 没能启动：模型服务拒绝了请求（返回 403）；发给它的消息先存着；请检查账号权限或代理设置，改好后${REARM_ZH}。`,
    en:`Gemini: failed to start: model service refused the request (403); msgs kept; after fixing account permissions or proxy settings ${REARM_EN}`});
  assert.equal(row(fail('agy_provider_error',{httpStatus:503,phase:'open'}),pause('provider_error',4)).zh,`Gemini 没能启动：模型服务暂时不可用（返回 503）；发给它的消息先存着；服务恢复后${REARM_ZH}。`);

  assert.deepEqual(row(fail('agy_unavailable',{phase:'open'}),pause('provider_error',4)),{
    zh:`Gemini 找不到 agy 程序或没能启动：请确认已安装，或在 nxbridge 配置里填写 hosts.agy.binary；发给它的消息先存着；${REARM_ZH}。`,
    en:`Gemini: agy not found or failed to start; user checks install / hosts.agy.binary; msgs kept; ${REARM_EN}`});
  assert.deepEqual(row(fail('agy_unavailable',{phase:'open'}),pause('provider_error',1,now+60_000)),{
    zh:'Gemini 找不到 agy 程序或没能启动：请确认已安装，或在 nxbridge 配置里填写 hosts.agy.binary；发给它的消息先存着，nxbridge 约 1 分钟后自动再试。',
    en:'Gemini: agy not found or failed to start; user checks install / hosts.agy.binary; msgs kept, auto-retry ~1m'});
  assert.equal(row(fail('agy_model_not_found',{model:'gemini-x',phase:'open'}),pause('model_unavailable')).zh,
    'Gemini 没能启动：模型「gemini-x」在当前模型服务上不可用（返回 404）；发给它的消息先存着；换成能用的模型就会继续：nxbridge partner-profile agy --member g1 --model <模型名>');
  for(const [failure,providerPause] of [[fail('agy_unavailable',{phase:'open'}),pause('provider_error',1,now+60_000)],[fail('agy_provider_error',{httpStatus:404,phase:'open'}),pause('provider_error',2)]] as const){
    const text=row(failure,providerPause);
    assert.doesNotMatch(text.zh,/上一轮|没有看到它处理|处理到一半/);assert.doesNotMatch(text.en,/last turn|no work seen|partway/);
  }

  assert.deepEqual(row(fail('agy_quota'),pause('quota',1,now+120_000)),agyStatusText({state:'offline',code:'agy_quota',nextAt:now+120_000,now}));

  const refusal={zh:'Gemini 的模型拒绝处理上一轮收到的消息，没有自动重发；新消息照常送给它。',en:'Gemini: its model refused the last msg; not auto-resent; new msgs still delivered'};
  assert.deepEqual(agyStatusText({state:'ready',code:'agy_refusal',nextAt:now+5_000,now,turnFailure:fail('agy_refusal')}),refusal);
  assert.deepEqual(agyStatusText({state:'ready',now,turnFailure:fail('agy_refusal')}),refusal);
  for(const text of [row(fail('agy_turn_no_output'),pause('unconfirmed')),row(fail('agy_model_not_found'),pause('model_unavailable')),row(fail('agy_unavailable',{phase:'open'}),pause('provider_error'))]){
    assert.doesNotMatch(text.en,CJK);assert.doesNotMatch(text.zh,/agy_|房间|自动送达/);
  }
});

test('恢复时间已过就是已放行：暂停记录还在也按正常成员显示；成员在忙时只写进度，不写旧的失败',()=>{
  const now=1_000_000,progress={kind:'tool' as const,at:now-1_000},failure=fail('agy_provider_error',{httpStatus:503});

  for(const [state,resumeAt] of [['ready',now-1],['held',now],['offline',now-60_000]] as const)
    assert.equal(agyStatusText({state,code:'agy_provider_error',nextAt:resumeAt,now,turnFailure:failure,providerPause:pause('provider_error',2,resumeAt)}),undefined,state);
  assert.equal(agyStatusText({state:'held',code:'agy_quota',nextAt:now-1,now,turnFailure:fail('agy_quota'),providerPause:pause('quota',1,now-1)}),undefined);

  assert.equal(agyStatusText({state:'held',code:'agy_refusal',nextAt:now-1,now,turnFailure:fail('agy_refusal',{at:now-500}),providerPause:pause('provider_error',2,now-1)})!.zh,
    'Gemini 的模型拒绝处理上一轮收到的消息，没有自动重发；新消息照常送给它。');

  for(const code of ['agy_unconfirmed','agy_cancelled','agy_rpc_timeout','agy_disconnected'])for(const recoveryPossible of [undefined,true] as const)
    for(const [state,resumeAt] of [['held',now-1],['held',undefined],['offline',now-1],['ready',now-1]] as const){
      const input={state,code,nextAt:resumeAt,now,turnFailure:fail(code,{at:now-500}),...(recoveryPossible?{recoveryPossible}:{})};
      assert.deepEqual(agyStatusText({...input,providerPause:pause('provider_error',2,resumeAt)}),agyStatusText(input),`${code} ${state} ${resumeAt}`);
    }
  assert.match(agyStatusText({state:'held',code:'agy_unconfirmed',now,turnFailure:fail('agy_unconfirmed',{at:now-500}),providerPause:pause('provider_error',2,now-1)})!.zh,/^Gemini /);

  assert.match(agyStatusText({state:'held',code:'agy_provider_error',nextAt:now+1,now,turnFailure:failure,providerPause:pause('provider_error',2,now+1)})!.zh,/自动恢复给它送消息。$/);
  assert.match(agyStatusText({state:'held',code:'agy_provider_error',now,turnFailure:failure,providerPause:pause('provider_error',4)})!.zh,/已暂停给它送消息/);

  const busy='Gemini：正在使用工具（1 秒前）';
  for(const providerPause of [undefined,pause('provider_error',2,now-1),pause('provider_error',4)]){
    assert.equal(agyStatusText({state:'busy',now,progress,turnFailure:failure,...(providerPause?{providerPause}:{})})!.zh,busy);
    assert.equal(agyStatusText({state:'busy',now,turnFailure:failure,...(providerPause?{providerPause}:{})}),undefined);
  }
  assert.equal(agyStatusText({state:'busy',now,progress,turnFailure:fail('agy_refusal')})!.zh,busy);

  assert.equal(agyStatusText({state:'held',code:'agy_provider_error',now,progress,turnFailure:failure,providerPause:pause('provider_error',4)})!.zh,busy);
});

test('没有暂停事实、事实已过期或成员在忙时，Gemini 状态与原来一致',()=>{
  const now=1_000_000,providerPause=pause('provider_error',4);
  const legacy=(input:Parameters<typeof agyStatusText>[0])=>agyStatusText(input);

  for(const code of ['agy_disconnected','agy_stop_unverified','agy_provider_error'])
    assert.deepEqual(agyStatusText({state:'held',code,now,turnFailure:fail(code)}),legacy({state:'held',code,now}),code);
  assert.deepEqual(agyStatusText({state:'ready',code:'agy_rpc_-32602',nextAt:now+5_000,now,turnFailure:fail('agy_rpc_-32602')}),legacy({state:'ready',code:'agy_rpc_-32602',nextAt:now+5_000,now}));

  assert.deepEqual(agyStatusText({state:'held',code:'agy_recovery_close_unverified',now,turnFailure:fail('agy_provider_error'),providerPause}),legacy({state:'held',code:'agy_recovery_close_unverified',now}));

  const progress={kind:'thinking' as const,at:now-2_000};
  assert.deepEqual(agyStatusText({state:'busy',now,progress,turnFailure:fail('agy_provider_error'),providerPause}),legacy({state:'busy',now,progress}));
  for(const state of ['waiting_user','disabled','starting','busy'])
    assert.deepEqual(agyStatusText({state,now,turnFailure:fail('agy_provider_error'),providerPause}),legacy({state,now}),state);
  assert.equal(agyStatusText({state:'ready',now,turnFailure:fail('agy_provider_error')}),undefined);
});

test('恢复停放和暂停都用同一个放行说法：用户输入 /nxbridge on agy，AI 不能代为启用',()=>{
  for(const code of ['agy_recovery_close_unverified','agy_recovery_close_unsupported','agy_recovery_already_used','agy_recovery_config_unverified'] as const){
    const reason=AGY_REASONS[code]!;
    assert.ok(reason.zh.endsWith('，或者'+REARM_ZH),code);assert.ok(reason.en.endsWith(' or the '+REARM_EN),code);
    assert.doesNotMatch(reason.zh,/停用再启用/,code);assert.doesNotMatch(reason.en,/disabled \+ re-enabled/,code);
    assert.ok(agyRecoveryBlockedNotice(code).endsWith("(fix = user types /nxbridge on agy in Claude or nxbridge on agy in a terminal; AI can't re-enable)"),code);
    assert.doesNotMatch(agyRecoveryBlockedNotice(code),/set_enabled|disable \+ re-enable/,code);
  }
  assert.deepEqual(AGY_REASONS.agy_recovery_active_tools,{
    en:"held: turn unclear and a tool still shows running; no reset until it finishes; msgs kept until the tool ends, agy reconnects, or the user types /nxbridge on agy in Claude (or nxbridge on agy in a terminal; applies once the tool ends); AI can't re-enable",
    zh:'上一轮结果不明，而且还有工具显示在运行，等它结束前不会重置：消息先保留，等工具结束、Gemini 重新连上，或者在 Claude 输入框输入 /nxbridge on agy（独立终端里是 nxbridge on agy），会等工具结束后再重置'});
  assert.equal(agyRecoveryBlockedNotice('agy_recovery_close_unverified'),
    "nxbridge: Gemini session reset failed after an unclear turn; msgs to it kept, not auto-replayed; reassign urgent work; tell the user only if Gemini is needed (fix = user types /nxbridge on agy in Claude or nxbridge on agy in a terminal; AI can't re-enable)");
  assert.equal(agyStatusText({state:'held',code:'agy_recovery_already_used',now:1})!.zh,
    'Gemini 自动重置后又有一轮结果不明（中间没有确认正常的一轮），不再自动重置：消息先保留，等 Gemini 重新连上，或者在 Claude 输入框输入 /nxbridge on agy 让它继续（独立终端里是 nxbridge on agy）');
  assert.deepEqual(AGY_REASONS.agy_refusal,{en:'its model refused the msg',zh:'的模型拒绝处理这条消息'});
  assert.deepEqual(roomErrorText('agy_spend_cap'),{model:'Gemini prepaid balance or spend cap used up; check status before resending',user:'Gemini 的账号预付余额或消费额度用完了。'});
});

test('用户已发 on agy、等安全点时，暂停和恢复停放只把放行一句换成已收到，原因和消息结局不变',()=>{
  const now=1_000_000,row=pauseRow(now),pending={zh:'已收到你的 on 指令，等它手上的事做完就重置并继续',en:'re-arm requested by the user; applies once it is idle (running tool/turn finishes)'};
  assert.deepEqual(row(fail('agy_provider_error',{httpStatus:503}),pause('provider_error',4),{memberId:'g1',rearmPending:true}),{
    zh:`Gemini 连续 4 轮失败：模型服务暂时不可用（返回 503）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；${pending.zh}。`,
    en:`Gemini: 4 turns failed in a row: model service temporarily unavailable (503); ${UNSEEN.en}; paused, new msgs kept; ${pending.en}`});
  assert.equal(row(fail('agy_permission_denied',{phase:'open'}),pause('provider_error'),{rearmPending:true}).zh,`Gemini 没能启动：模型服务拒绝了请求（返回 403）；发给它的消息先存着；${pending.zh}。`);

  for(const [failure,providerPause] of [[fail('agy_provider_error',{httpStatus:503}),pause('provider_error',1,now+60_000)],[fail('agy_model_not_found'),pause('model_unavailable')],[fail('agy_login_required'),pause('auth_required')]] as const)
    assert.deepEqual(row(failure,providerPause,{memberId:'g1',rearmPending:true}),row(failure,providerPause),failure.code);
  assert.deepEqual(agyStatusText({state:'held',code:'agy_recovery_active_tools',now,rearmPending:true}),{
    en:`Gemini: held: turn unclear and a tool still shows running; no reset until it finishes; msgs kept; ${pending.en}`,
    zh:`Gemini 上一轮结果不明，而且还有工具显示在运行，等它结束前不会重置：消息先保留，${pending.zh}`});
  for(const code of ['agy_recovery_close_unverified','agy_recovery_close_unsupported','agy_recovery_already_used','agy_recovery_config_unverified']){
    const text=agyStatusText({state:'held',code,now,rearmPending:true})!;
    assert.ok(text.zh.endsWith('：消息先保留，'+pending.zh),code);assert.ok(text.en.endsWith('; msgs kept; '+pending.en),code);
    assert.doesNotMatch(text.zh+text.en,/\/nxbridge on agy|重新连上|reconnects/,code);
  }

  for(const code of ['agy_recovery_resetting','agy_idle_unverified'])assert.deepEqual(agyStatusText({state:'held',code,now,rearmPending:true}),agyStatusText({state:'held',code,now}),code);

  const agy={state:'held',code:'agy_recovery_already_used',memberId:'g1',rearmPending:true};
  assert.ok(formatRoomStatus({...roomStatus,agy,native_requests:[]},now).split('\n')[3]!.endsWith('消息先保留，'+pending.zh+' · ID g1'));
});

test('发件人通知：带失败事实时说明这一轮失败和消息结局，拒答单独说明，没有事实时与原来一致',()=>{
  const tail='; check member status, then resend or reassign';
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_provider_error',failure:fail('agy_provider_error',{httpStatus:503})}),
    "nxbridge: Gemini's turn failed on msg m1 (model service temporarily unavailable (503)); outcome unknown; not auto-resent"+tail);
  assert.equal(deliveryHeldNotice({id:'m1',label:'gem',outcome:'contextObserved',failure:fail('agy_model_not_found',{model:'gemini-x'})}),
    "nxbridge: gem's turn failed on msg m1 (model 'gemini-x' unavailable on its model service (404)); it reached its context, but no completed work was verified; not auto-resent; it may still see it later; resend only if needed"+tail);
  for(const outcome of ['contextObserved','unknown'] as const)assert.equal(deliveryHeldNotice({id:'m1',outcome,failure:fail('agy_provider_error',{partial:true})}),
    "nxbridge: Gemini's turn failed on msg m1 (model request failed); stopped partway; work so far kept; rest not auto-resumed"+tail);
  assert.equal(deliveryHeldNotice({id:'m1',failure:fail('agy_turn_no_output')}),"nxbridge: Gemini's turn failed on msg m1 (last turn ended w/o any output; cause unknown); outcome unknown; not auto-resent"+tail);

  const refused="nxbridge: Gemini's model refused msg m1; not auto-resent; rephrase/split it or reassign";
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_refusal',outcome:'refused'}),refused);
  assert.equal(deliveryHeldNotice({id:'m1',outcome:'refused',failure:fail('agy_refusal')}),refused);

  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_quota'}),'nxbridge: Gemini did not confirm msg m1 (out of quota; turn end unconfirmed; its work may be partial; not auto-replayed); original kept'+tail);
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_disconnected',outcome:'refused'}),"nxbridge: Gemini didn't take msg m1 (connection lost); original kept"+tail);
  for(const failure of [fail('agy_permission_denied'),fail('agy_spend_cap',{partial:true}),fail('agy_quota'),fail('agy_login_required')])
    assert.doesNotMatch(deliveryHeldNotice({id:'m1',outcome:'contextObserved',failure}),CJK,failure.code);
});

test('房间状态的 Gemini 行带上暂停说明，换模型命令用成员编号',()=>{
  const now=Date.now(),members=roomStatus.members;
  const agy={state:'held',code:'agy_model_not_found',memberId:'g1',turnFailure:{code:'agy_model_not_found',model:'gemini-x',partial:false,at:now},
    providerPause:{kind:'model_unavailable',attempts:1,configFingerprint:'f',observedAt:now},recommendedModel:'gemini-4-neon'};
  const line=formatRoomStatus({...roomStatus,agy,native_requests:[]},now).split('\n')[3]!;
  assert.equal(line,`成员（后台）：Gemini · 离线 · Gemini 上一轮失败：模型「gemini-x」在当前模型服务上不可用（返回 404）；${UNSEEN.zh}。已暂停给它送消息，新消息先存着；换成能用的模型就会继续：nxbridge partner-profile agy --member g1 --model gemini-4-neon · ID g1`);

  assert.match(formatGlobalRoomRows([{members,agy:{...agy,memberId:undefined}}],[],now)[0]!,/--member g1 --model gemini-4-neon · ID g1/);

  const ready=members.map(member=>member.member_id==='g1'?{...member,state:'ready'}:member),
    released={state:'held',code:'agy_provider_error',nextAt:now-1,memberId:'g1',turnFailure:{code:'agy_provider_error',httpStatus:503,partial:false,at:now-60_000},
      providerPause:{kind:'provider_error',attempts:2,resumeAt:now-1,configFingerprint:'f',observedAt:now-60_000}};
  assert.equal(formatRoomStatus({...roomStatus,members:ready,agy:released,native_requests:[]},now).split('\n')[3],
    formatRoomStatus({...roomStatus,members:ready,agy:{state:'ready',memberId:'g1'},native_requests:[]},now).split('\n')[3]);
});

test('权限请求写成动作加要点，从不显示原始 JSON',()=>{
  const call={toolCallId:'t1',title:'Shell: npm test',kind:'execute',rawInput:{command:'npm test',cwd:'C:\\work\\nxbridge'},locations:[]};
  assert.deepEqual(permissionSummary(call),{title:'运行命令',detail:'npm test\n目录：C:\\work\\nxbridge\n说明：Shell: npm test'});
  assert.equal(permissionMessage('Gemini',call),'Gemini 想运行命令：npm test\n目录：C:\\work\\nxbridge\n说明：Shell: npm test');
  const edit=permissionSummary({kind:'edit',title:'Edit a.ts',locations:[{path:'src/a.ts'},{path:'src/b.ts'},{path:'src/c.ts'},{path:'src/d.ts'}],rawInput:{old_string:'{"x":1}',new_string:'y'}});
  assert.equal(edit.title,'修改文件');
  assert.equal(edit.detail,'src/a.ts、src/b.ts、src/c.ts 等 4 个\n说明：Edit a.ts');
  const odd=permissionSummary({kind:'mystery',rawInput:{nested:{deep:[1,2,3]},flag:true}});
  assert.deepEqual(odd,{title:'执行一项操作',detail:'参数：nested、flag'});
  assert.doesNotMatch(odd.detail,/[{}[\]]/);
  const long=permissionSummary({kind:'execute',rawInput:{command:'echo '+'x'.repeat(500)+'\nrm -rf tmp'}});
  assert.ok([...long.detail].length<=200);assert.match(long.detail,/…$/);
  assert.equal(clip('a\nb\u0007c'),'a ↵ b c');

  assert.deepEqual(permissionSummary({}),{title:'执行一项操作',detail:''});
  assert.deepEqual(permissionSummary('not an object'),{title:'执行一项操作',detail:''});
  assert.equal(permissionMessage('Gemini',{title:'Write report.md'}),'Gemini 想执行一项操作：Write report.md');
  assert.equal(permissionMessage('Gemini',null),'Gemini 想执行一项操作');
});

test('权限选项保留宿主原名并附中文种类，标签唯一',()=>{
  assert.equal(optionLabelZh('allow_once','Allow'),'Allow（允许这一次）');
  assert.equal(optionLabelZh('reject_always','Never'),'Never（以后都不允许）');
  assert.equal(optionLabelZh('allow_always',''),'以后都允许');
  assert.equal(optionLabelZh('custom','Allow for session'),'Allow for session');
  assert.equal(optionLabelZh(undefined,''),'其他选项');
  const labels=permissionOptionLabels([{kind:'allow_once',name:'Allow'},{kind:'allow_once',name:'Allow in dir'},{kind:'reject_once',name:'Deny'}]);
  assert.deepEqual(labels,['Allow（允许这一次）','Allow in dir（允许这一次）','Deny（这次不允许）']);
  assert.deepEqual(permissionOptionLabels([{kind:'allow_once',name:'OK'},{kind:'allow_once',name:'OK'}]),['OK（允许这一次） 1','OK（允许这一次） 2']);
  assert.equal(new Set(permissionOptionLabels([{kind:'x',name:'A'},{kind:'y',name:'A'}])).size,2);
  for(const label of labels)assert.doesNotMatch(label,/allow_once|reject_once/);
  assert.equal(PERMISSION_FIELD_TITLE,'你的决定');
});

const roomStatus={self:{id:'c1'},room:{kind:'room',paused:false},self_member_id:'c1',
  members:[{member_id:'x1',name:'Codex',host:'codex',state:'busy',enabled:true},{member_id:'c1',name:'Claude',host:'claude',state:'ready',enabled:true},
    {member_id:'g1',name:'Gemini',host:'agy',state:'offline',enabled:true}],
  agy:{state:'offline',code:'agy_quota',nextAt:Date.now()+120_000,memberId:'g1'},
  native_requests:[{request_id:'r1',kind:'permission',expires_at:Date.now()+60_000,claimed:false,label:'Gemini'}]};

test('房间和全局状态显示当前 ACP 进度，静默后提示多久没有更新',()=>{
  const now=1_000_000,agy={state:'busy',memberId:'g1',progress:{kind:'response' as const,at:now-59_999}};
  const members=roomStatus.members.map(member=>member.member_id==='g1'?{...member,state:'busy'}:member);
  const status={...roomStatus,members,agy};
  assert.match(formatRoomStatus(status,now),/成员（后台）：Gemini · 工作中 · Gemini：正在写回复（59 秒前） · ID g1/);
  assert.match(formatGlobalRoomRows([{members,agy}],[],now)[0]!,/Gemini：正在写回复（59 秒前）/);
  assert.match(formatRoomStatus(status,now+1),/Gemini：已 1 分钟没有新进度/);
  assert.match(agyStatusText({...agy,now:now+60_001})!.en,/no new progress for 2 min$/);
  assert.match(agyStatusText({...agy,now:now+540_001})!.en,/no new progress for 10 min; turn still running; nxbridge keeps waiting, no auto-reset/);
  assert.doesNotMatch(agyStatusText({...agy,now:now+540_001})!.en,/off agy/);
  assert.equal(agyStatusText({...agy,now,progress:{kind:'submitted',at:now}})!.zh,'Gemini：正在处理，还没有进度');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'submitted',at:now-60_000}})!.zh,'Gemini：已 1 分钟没有新进度');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'submitted',at:now-600_000}})!.zh,'Gemini：已经 10 分钟没有新进度。这一轮还在运行，nxbridge 会继续等，不会自动打断。');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'thinking',at:now-2000}})!.zh,'Gemini：正在思考（2 秒前）');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'tool',at:now-1000}})!.zh,'Gemini：正在使用工具（1 秒前）');
  assert.match(agyStatusText({...agy,state:'waiting_user',now})!.zh,/在等你确认一个请求/);
});

test('新成员没启动或在等待时写出已知原因，未知原因保留代码且不指回诊断',()=>{
  const codes=['formation_origin_changed','formation_origin_disabled','formation_activation_held','formation_permission_changed','autonomous_policy_unavailable','session_unverified'];
  for(const code of codes){
    const text=launchFailureText(code)!;
    assert.doesNotMatch(text.en,/\p{Script=Han}/u,code);assert.match(text.zh,/\p{Script=Han}/u,code);
    assert.doesNotMatch(text.zh,/聊天室/,code);assert.ok(!text.en.startsWith('unavailable ('),code);
  }
  assert.match(launchFailureText('session_unverified')!.zh,/不会另建一个/);
  assert.match(launchFailureText('autonomous_policy_unavailable')!.en,/nxbridge room resume --room <room ID>/);
  assert.match(launchFailureText('autonomous_policy_unavailable','r-real')!.zh,/nxbridge room resume --room r-real/);
  assert.doesNotMatch(launchFailureText('autonomous_policy_unavailable','r-real')!.zh,/房间 ID 见 nxbridge status/);
  assert.match(launchFailureText('session_unverified','r-real')!.zh,/nxbridge room resume --room r-real/);
  assert.doesNotMatch(launchFailureText('formation_origin_changed')!.en,/resume/);
  for(const code of ['launch_probe_unavailable','claude_launch_unverified','claude_start_pending','claude_release_unresolved','process_identity_unknown','autonomous_policy_unavailable']){
    const text=launchFailureText(code)!;
    assert.doesNotMatch(text.en+text.zh,/nxbridge (?:doctor|pair)/,code);
  }
  assert.match(launchFailureText('launch_probe_unavailable')!.en,/--version/);
  const unresolved=launchFailureText('claude_release_unresolved','r-real',{member_id:'c-real',host:'claude'})!;
  assert.match(unresolved.zh,/不再自动重试.*nxbridge room leave --room r-real --member c-real.*新的 Claude 成员/);
  assert.doesNotMatch(unresolved.zh,/claude agents|nxbridge (?:doctor|status|room resume)/);
  const pair=launchFailureText('claude_release_unresolved',undefined,{member_id:'c-real',host:'claude',
    exit:{kind:'pair',command:'nxbridge unpair --member c-real'}})!;
  assert.equal(pair.zh.split('之后可以再选新的搭档').length,2);
  assert.doesNotMatch(pair.zh,/新的 Claude 成员|room leave/);
  const codexRoom=launchFailureText('process_identity_unknown','r-real',{member_id:'x-real',host:'codex'})!;
  assert.match(codexRoom.zh,/room leave.*新的 Codex 成员/);
  assert.doesNotMatch(launchFailureText('process_identity_unknown',undefined,{member_id:'g',host:'agy'})!.zh,/open agy/);
  for(const code of ['formation_launch_failed','bootstrap_policy_unsupported','new_code']){
    const copy={en:`Launch did not complete (${code}).`,zh:'暂时没有启动成功。'};
    assert.deepEqual(launchFailureText(code),copy);
    const member={host:'codex' as const,owner:'nxbridge' as const,state:'offline' as const,enabled:true,member_id:'target',name:'后台',address:'target',launch_failure:{code}};
    const {problems}=projectStatus({members:[member]});
    for(const verdict of [buildDoctorVerdict({bridge:{problems}}),buildDoctorVerdict({problems},{current:true})]){
      const issue=verdict.issues.find(item=>item.code==='member_problem');
      assert.equal(issue?.en,copy.en);
      assert.ok(issue?.zh.endsWith(copy.zh));
    }
  }
  assert.equal(launchFailureText(undefined),undefined);
  const status={...roomStatus,room:{kind:'room',id:'r-99',paused:false},members:roomStatus.members.map(member=>member.member_id==='x1'?{...member,state:'offline',launch_failure:{code:'autonomous_policy_unavailable'}}:member)};
  assert.equal(formatRoomStatus(status).split(String.fromCharCode(10))[2],'成员：Codex · 离线 · 没有启动：Codex 不接受 nxbridge 的后台运行设置；请先检查或升级 Codex，再在独立终端运行 nxbridge room resume --room r-99，会用同一个成员和原来的工作重试，不会另建一个 · ID x1');
});

test('房间的 nxbridge status：本窗口在前，Gemini 带原因，列出待确认请求',()=>{
  const text=formatStatus(roomStatus);
  assert.equal(text,formatRoomStatus(roomStatus));
  const lines=text.split('\n');
  assert.equal(lines[0],'房间（3 人）');
  assert.equal(lines[1],'本窗口：Claude · 就绪 · ID c1');
  assert.equal(lines[2],'成员：Codex · 工作中 · ID x1');
  assert.match(lines[3]!,/^成员（后台）：Gemini · 离线 · Gemini 的额度暂时用完了；发给它的消息先保存着，nxbridge 约 2 分钟后自动重试 · ID g1$/);
  assert.equal(lines[4],'Gemini 有 1 个请求等你在本窗口确认');
  assert.doesNotMatch(text,/聊天室/);
  assert.match(formatRoomStatus({...roomStatus,room:{kind:'room',id:'r-42',paused:true}}),/^房间（3 人 · r-42） · 已暂停（在独立终端运行 nxbridge room resume --room r-42 恢复）/);
  assert.match(formatGlobalRoomRows([{id:'r-42',kind:'room',paused:true,members:roomStatus.members}])[0]!,/房间 1（r-42） · 已暂停（恢复：nxbridge room resume --room r-42）/);
  assert.match(agyEnrollmentStatusText([{name:'Claude',host:'claude'}]).zh,/你不用做什么/);
  const codexEnroll=agyEnrollmentStatusText([{name:'Codex',host:'codex'}]);
  assert.match(codexEnroll.zh,/该 Codex 窗口重开、新会话或压缩上下文后换上/);
  assert.doesNotMatch(codexEnroll.zh,/你不用做什么/);
  assert.doesNotMatch(codexEnroll.en,/nothing to do/);

  const ownedEnroll=agyEnrollmentStatusText([{name:'Codex',host:'codex',owner:'nxbridge'}]);
  assert.match(ownedEnroll.zh,/这个后台 Codex 重启后换上/);assert.doesNotMatch(ownedEnroll.zh,/窗口重开|你不用做什么/);
  const restartEnroll=agyEnrollmentStatusText([{name:'Codex',host:'codex',owner:'nxbridge',rules_restart:true,rules_automatic:true}]);
  assert.match(restartEnroll.zh,/nxbridge 会在它空闲时自动重启换上.*你不用做什么/);assert.match(restartEnroll.en,/restarts it at idle.*nothing to do/);
  const autoEnroll=agyEnrollmentStatusText([{name:'Codex',host:'codex',owner:'nxbridge',rules_automatic:true}]);
  assert.match(autoEnroll.zh,/Codex（nxbridge 正在自动换上）。在这之前房间照常工作，你不用做什么。$/);assert.doesNotMatch(autoEnroll.zh+autoEnroll.en,/重启|restart/);
  assert.match(autoEnroll.en,/applying them automatically.*nothing to do$/);
  assert.match(formatRoomStatus({...roomStatus,members:[{member_id:'x9',name:'reviewer',host:'codex',state:'ready'}]}),/成员：reviewer（Codex） · 就绪/);
  assert.deepEqual(nativeRequestLines([{kind:'form',expires_at:1}],2),[]);
  assert.deepEqual(nativeRequestLines([{kind:'form'}],2),['房间成员 有 1 个请求等你在本窗口确认']);
});

test('推荐的模型或推理强度不可用时，成员行写明已沿用当前设置',()=>{
  const line=(fields:string[],model?:string)=>formatRoomStatus({...roomStatus,agy:undefined,native_requests:[],
    members:[{member_id:'g1',name:'Gemini',host:'agy',state:'ready',enabled:true,...(model?{model}:{}),unavailable_recommendations:fields}]}).split(String.fromCharCode(10))[1];
  assert.equal(line(['model'],'gemini-3-flash'),'成员（后台）：Gemini · 就绪 · 没有可用的推荐模型，沿用当前设置（gemini-3-flash） · ID g1');
  assert.equal(line(['effort']),'成员（后台）：Gemini · 就绪 · 没有可用的推荐推理强度，沿用当前设置 · ID g1');
  assert.equal(line(['effort'],'gemini-3-flash'),'成员（后台）：Gemini · 就绪 · 没有可用的推荐推理强度，沿用当前设置 · ID g1','只缺推理强度时不写模型名');
  assert.equal(line(['model','effort'],'gemini-3-flash'),'成员（后台）：Gemini · 就绪 · 没有可用的推荐模型和推理强度，沿用当前设置（gemini-3-flash） · ID g1');
  assert.equal(line([]),'成员（后台）：Gemini · 就绪 · ID g1');
  const rooms=[{id:'r1',kind:'room',paused:false,members:[{member_id:'g1',name:'Gemini',host:'agy',state:'ready',unavailable_recommendations:['model']}]}];
  assert.match(formatGlobalRoomRows(rooms)[0]!,/成员（后台）：Gemini · 就绪 · 没有可用的推荐模型，沿用当前设置 · ID g1$/);
});

test('要用户定的问题：状态写明转到了哪个窗口，或因为确定不了用户窗口先保存着；过期的不列',()=>{
  const now=1_000_000,members=[{member_id:'c1',name:'Claude',host:'claude',state:'ready'},{member_id:'x1',name:'Codex',host:'codex',state:'ready'}];
  const iso=(ms:number)=>new Date(ms).toISOString();
  const views=[{user_routing:{state:'routed',member_id:'x1'},expires_at:iso(now+60_000)},{user_routing:{state:'routed',member_id:'c1'},expires_at:iso(now+60_000)},
    {user_routing:{state:'held',same_window:true},expires_at:iso(now+480_000)},{user_routing:{state:'held'},expires_at:iso(now+600_000)},{user_routing:{state:'held'},expires_at:iso(now-1)},{}];
  assert.deepEqual(questionRoutingLines(views,members,now,'c1'),['1 个要你决定的问题已转到 Codex，请在那个窗口里回答','1 个要你决定的问题在本窗口等你回答',
    '问题已保存，你回到那个窗口时再问（约 8 分钟后过期）','问题已保存，暂未发送。请在继续对话的窗口重新提出（约 10 分钟后过期）']);
  assert.deepEqual(questionRoutingLines([{userRouting:{state:'routed',origin:{peerId:'x1'}},expiresAt:now+60_000}],members,now),['1 个要你决定的问题已转到 Codex，请在那个窗口里回答']);
  assert.deepEqual(questionRoutingLines(undefined,members,now),[]);
  const richForm={user_routing:{state:'routed',member_id:'c1',tool_only:true},expires_at:iso(now+60_000)};
  assert.deepEqual(questionRoutingLines([richForm],members,now,'c1'),['有问题需要你决定，已保存。在这个窗口里发一句话（比如“继续”），就会弹出完整的问题。']);
  assert.deepEqual(questionRoutingLines([richForm],members,now,'x1'),['有问题需要你决定，已保存。在 Claude 窗口里发一句话（比如“继续”），就会弹出完整的问题。']);
  const capabilityLines=questionRoutingLines([
    {user_routing:{state:'held',member_id:'c1',reason:'window_form_unavailable',surface:'claude',tool_only:true},expires_at:iso(now+60_000)},
    {user_routing:{state:'routed',member_id:'x1',reason:'window_form_unavailable',surface:'mcp',plain_text_relay:true},expires_at:iso(now+60_000)},
    {user_routing:{state:'held',member_id:'c1',reason:'form_shape_unsupported'},expires_at:iso(now+60_000)},
  ],members,now,'c1');
  assert.equal(capabilityLines.length,2);
  assert.match(capabilityLines[0]!,/本窗口.*\/reload-plugins.*再发一句话/);
  assert.match(capabilityLines[1]!,/Codex.*已请它在你下次和它说话时直接问你/);

  const modLine=(mod:string|undefined,member_id:string,tool_only=false)=>questionRoutingLines([{user_routing:{state:'held',member_id,reason:'window_form_unavailable',surface:'claude',tool_only,...(mod?{mod}:{})},expires_at:iso(now+60_000)}],members,now,'c1')[0];
  assert.equal(modLine('stale','x1'),'有 1 个要你决定的问题在等 Codex：那个窗口的 nxbridge 插件版本旧了，表单弹不出来。插件会在那个窗口空闲时自动更新，之后问题会自动弹出；更新不了时那个窗口会提示怎么做（约 1 分钟后过期）');
  assert.equal(modLine('stale','c1',true),'有 1 个要你决定的问题：本窗口的 nxbridge 插件版本旧了，表单弹不出来。插件会在本窗口空闲时自动更新，之后再发一句话（比如“继续”），就会弹出完整的问题；更新不了时状态栏会提示怎么做（约 1 分钟后过期）');
  assert.equal(modLine('stale','x1',true),'有 1 个要你决定的问题在等 Codex：那个窗口的 nxbridge 插件版本旧了，表单弹不出来。插件会在那个窗口空闲时自动更新，之后在那个窗口发一句话（比如“继续”），就会弹出完整的问题；更新不了时那个窗口会提示怎么做（约 1 分钟后过期）');
  assert.equal(modLine('loaded','x1'),'有 1 个要你决定的问题在等 Codex：那个窗口暂时弹不出问题表单，能弹出时会自动弹出（约 1 分钟后过期）');
  assert.equal(modLine('loaded','c1',true),'有 1 个要你决定的问题：本窗口暂时弹不出问题表单，能弹出时会提示你（约 1 分钟后过期）');
  assert.equal(modLine('missing','x1'),modLine(undefined,'x1'));
  assert.match(modLine('missing','x1')!,/那个窗口的 nxbridge 插件没加载.*在那个窗口输入 \/reload-plugins，问题会自动弹出/);
  const feedback=(mod:'missing'|'stale'|'loaded'|undefined,toolOnly=false)=>userQuestionFeedback('window_form_unavailable',now+60_000,false,{surface:'claude',toolOnly,...(mod?{mod}:{})});
  assert.match(feedback('stale').user_text,/插件版本旧了.*空闲时自动更新，之后会自动弹出/);
  assert.match(feedback('stale',true).user_text,/空闲时自动更新，之后在那个窗口发一句话，就会弹出完整的问题/);
  assert.match(feedback('stale').model_text,/outdated and reloads itself when that window is idle/);
  assert.match(feedback('loaded').user_text,/暂时弹不出问题表单，能弹出时会自动弹出/);
  assert.doesNotMatch(feedback('loaded').user_text,/reload-plugins/);
  assert.match(feedback('missing',true).user_text,/还没加载 nxbridge 插件.*\/reload-plugins，再发一句话/);
  assert.deepEqual(feedback(undefined),feedback('missing'));
  const lines=formatRoomStatus({...roomStatus,agy:undefined,native_requests:[],questions:[{user_routing:{state:'held'},expires_at:iso(Date.now()+120_000)}]}).split(String.fromCharCode(10));
  assert.match(lines.at(-1)!,/^问题已保存，暂未发送。/);
  const rooms=[{id:'r1',kind:'room',paused:false,members,questions:[{userRouting:{state:'routed',origin:{peerId:'c1'}},expiresAt:Date.now()+60_000}]}];
  assert.match(formatGlobalRoomRows(rooms)[0]!,/1 个要你决定的问题已转到 Claude，请在那个窗口里回答$/);
});

test('全局状态：房间段落接在配对后，成员不算未配对窗口；没有房间时与原来一致',()=>{
  const peers=[{id:'c1',name:'Claude',host:'claude',kind:'root',sessionId:'s1',cwd:'C:\\work\\p',state:'ready'},{id:'x1',name:'Codex',host:'codex',kind:'root',sessionId:'s2',cwd:'C:\\work\\p',state:'busy'},
    {id:'g1',name:'Gemini',host:'agy',kind:'root',sessionId:'s3',cwd:'C:\\work\\p',state:'offline'}];
  const base={pairs:[],peers,messages:[],questions:[],capabilities:{}};
  assert.equal(formatGlobalStatus(base),'暂无配对。\n未配对主窗口：3；选择窗口：nxbridge pair；完整记录：nxbridge status --json\n');
  const rooms=[{id:'r1',kind:'room',paused:false,members:roomStatus.members,agy:roomStatus.agy}];
  const text=formatGlobalStatus({...base,rooms});
  assert.match(text,/^房间 1（r1） · C:\\work\\p\n成员：Codex · 工作中 · ID x1\n成员：Claude · 就绪 · ID c1\n成员（后台）：Gemini · 离线 · Gemini 的额度暂时用完了/);
  assert.match(text,/未配对主窗口：0；/);
  assert.deepEqual(formatGlobalRoomRows(undefined),[]);
});

test('配对和房间状态各显示一次后台给出的 Gemini 纳入说明',()=>{
  const agy_enrollment={state:'waiting_rules',status_text:{zh:'等待规则采纳，暂时无需操作。',en:'Waiting for rule adoption.'}};
  const claude={id:'c1',name:'Claude',host:'claude',cwd:'C:\\work\\p',state:'ready'};
  const codex={id:'x1',name:'Codex',host:'codex',state:'ready'};
  const base={peers:[claude,codex],messages:[],questions:[]};
  const views=[
    formatStatus({paired:true,self:claude,partner:codex,pending:0,agy_enrollment}),
    formatGlobalStatus({...base,pairs:[{id:'pair',claude:'c1',codex:'x1',pending:0,agy_enrollment}]}),
    formatStatus({...roomStatus,agy_enrollment}),
    formatGlobalStatus({...base,rooms:[{id:'room',members:roomStatus.members,agy_enrollment}]}),
  ];
  for(const view of views){
    assert.equal(view.split('\n').filter(line=>line===agy_enrollment.status_text.zh).length,1);
    assert.ok(!view.includes(agy_enrollment.status_text.en));
  }
});

test('通知、回复提示、发信结果和工具说明都是简短英文',()=>{
  assert.equal(nativeRequestNotice({id:'r1',kind:'form',label:'Gemini'}),
    'nxbridge: Gemini needs the user (form request r1); call resolve_native_request with it before ending your turn; only the user answers it');
  assert.doesNotMatch(nativeRequestNotice({id:'r1',kind:'permission'}),/permission\|form/);
  assert.equal(roomReplyHint('claude','codex','0123456789'),'reply: nxbridge:codex#0123456789');
  assert.equal(roomReplyHint('codex','claude','01234567'),'reply: in_reply_to=01234567');
  assert.equal(roomReplyHint('agy','claude','01234567'),'reply: in_reply_to=01234567');
  assert.equal(roomSendResult({messageId:'m1',addressees:[],intent:'operator'}),'sent; topic new; to op; message_id=m1');
  assert.equal(roomSendResult({messageId:'m1',addressees:['codex','gemini'],broadcast:true}),'sent; topic new; to all; message_id=m1');
  assert.equal(roomSendResult({messageId:'m1',addressees:['gemini'],inReplyTo:'abcdef0123',topicId:'1234567890',replySource:'auto',
    unavailable:['Gemini: out of quota; msgs kept, auto-retry ~2m']}),
    'sent; topic 12345678; to gemini; re abcdef01 (owed); Gemini: out of quota; msgs kept, auto-retry ~2m; message_id=m1');
  assert.equal(roomSendResult({messageId:'m1',addressees:[],intent:'progress'}),'sent; topic new; to none; message_id=m1');
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_quota'}),'nxbridge: Gemini did not confirm msg m1 (out of quota; turn end unconfirmed; its work may be partial; not auto-replayed); original kept; check member status, then resend or reassign');
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_cancelled'}),'nxbridge: Gemini did not confirm msg m1 (cancelled its turn; outcome unknown, not auto-replayed; its work may be partial); original kept; check member status, then resend or reassign');
  assert.match(deliveryHeldNotice({id:'m1',code:'agy_stop_unverified',recoveryPossible:true}),/turn end unconfirmed; its work may be partial; not auto-replayed; its session may be reset before new work/);
  assert.equal(deliveryHeldNotice({id:'m1',code:'agy_refusal',outcome:'refused'}),"nxbridge: Gemini's model refused msg m1; not auto-resent; rephrase/split it or reassign");
  assert.deepEqual(roomErrorText('agy_cancelled'),{model:'Gemini cancelled its turn; outcome unknown, not auto-replayed; check status before resending',user:'Gemini 取消了这一轮，这条消息有没有处理过不确定，不会自动重发。'});
  assert.match(roomContextNotice('codex','cleared',{unanswered:['a']}),/cleared its context \(may lack earlier msgs\); open reply ids: a -> resend what it still needs$/);
  assert.equal(roomImagesLine(['a1','b2']),'[nxbridge images: img:a1, img:b2; originals via read_messages; forward w/ these refs]');
  assert.deepEqual(memberJoinedText(),{en:'nxbridge: Gemini joined the room; room rules apply'});
  assert.doesNotMatch(AGY_FIELD_DESCRIPTIONS.to,/op/);
  assert.match(ROOM_FIELD_DESCRIPTIONS.to,/"op"/);
  assert.doesNotMatch(AGY_TOOL_DESCRIPTIONS.send_message,/partner|"op"/);
  for(const text of [NATIVE_REQUEST_EXPIRED_MESSAGE,...Object.values(IMAGE_COPY),...Object.values(HOOK_DENY_REASONS),...Object.values(AGY_TOOL_DESCRIPTIONS),
    ...Object.values(ROOM_FIELD_DESCRIPTIONS)])assert.doesNotMatch(text,HAN);
});

test('按能触发代码的操作分类：图片类配对也可用，配对含义不同的只在房间替换，其余总是房间文字',()=>{
  for(const code of PAIR_VALID_CODES){
    assert.equal(roomCodeScope(code),'pair_valid',code);
    const text=roomErrorText(code)!;

    assert.doesNotMatch(text.model,/room|member|gemini/i,code);
    if(text.user)assert.doesNotMatch(text.user,/房间|成员|Gemini/,code);
  }
  for(const code of ROOM_CONTEXT_OVERRIDES)assert.equal(roomCodeScope(code),'room_context',code);

  for(const code of ['room_missing','composer_unverified','handoff_busy'])assert.equal(roomCodeScope(code),'room_context',code);
  for(const code of [...ROOM_ONLY_CODES,'room_required','room_invalid_roster','native_request_unavailable','unknown_room_member','agy_quota','agy_rpc_-32000','agy_room_changed'])
    assert.equal(roomCodeScope(code),'room_only',code);
  for(const code of ['invalid_reply','pair_exists','unknown_tool','agy_claim_changed','image_ref_unavailable'])assert.equal(roomCodeScope(code),undefined,code);

  for(const code of roomErrorCodes())assert.ok(roomCodeScope(code),code);
  const all=[...PAIR_VALID_CODES,...ROOM_CONTEXT_OVERRIDES,...ROOM_ONLY_CODES];
  assert.equal(new Set(all).size,all.length);
});

test('短入口只引用独立常量时不带进错误表',async()=>{
  const dir=fileURLToPath(new URL('../integration/',import.meta.url));
  const bundle=async(names:string)=>(await build({stdin:{contents:`export {${names}} from './room-copy.js';`,resolveDir:dir,loader:'js'},bundle:true,write:false,format:'esm',platform:'node',treeShaking:true,logLevel:'silent'})).outputFiles[0]!.text;
  for(const names of ['AGY_UNKNOWN_TOOL_MESSAGE','formatRoomStatus,formatGlobalRoomRows,roomMemberIds']){
    const text=await bundle(names);
    assert.doesNotMatch(text,/image too large to forward|pair-only command|roomErrorCodes/,names);
  }
  assert.match(await bundle('roomErrorText'),/image too large to forward/);
});

test('Phase 1: REC-1 恢复/托管步骤（含 auto-wait、holder_active 不误报暂停、防自指循环）与 /nxbridge ID/转前台',()=>{

  const pairBase={paired:true,self:{id:'c1',name:'Claude',host:'claude',owner:'user',state:'ready'},pending:0,questions:[]};
  const blockedText=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'offline',recovery:{state:'blocked',precondition:'workspace_untrusted',error:'目录未信任',user_step:'在 /p 打开一次 codex 接受信任'}}});
  assert.match(blockedText,/后台 Codex 自动恢复暂停：目录未信任/);
  assert.match(blockedText,/在 \/p 打开一次 codex 接受信任/);

  const autoWait=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'offline',recovery:{state:'blocked',precondition:'owned_subscription_waiting',error:'等待重连'}}});
  assert.match(autoWait,/后台 Codex 正在等待自动恢复（等待重连），消息已保留/);
  assert.doesNotMatch(autoWait,/自动恢复暂停/);

  for(const precondition of ['session_busy','runtime_workload_active']){
    const busy=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'offline',recovery:{state:'blocked',precondition,error:'原会话仍在工作，等待安全空闲后处理连接。'}}});
    assert.match(busy,/后台 Codex 正在等待自动恢复（原会话仍在工作，等待安全空闲后处理连接），消息已保留。/,precondition);assert.doesNotMatch(busy,/自动恢复暂停/,precondition);
  }

  const unknownSelfLoop=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'offline',recovery:{state:'unknown',error:'启动结果不明',user_step:'运行 nxbridge status 核对上次启动结果；确认之前不要再次启动或恢复会话 s-9。不想等的话，运行 nxbridge unpair --member x1'}}});
  assert.match(unknownSelfLoop,/确认之前不要再次启动或恢复会话 s-9/);
  assert.match(unknownSelfLoop,/nxbridge unpair --member x1/);
  assert.doesNotMatch(unknownSelfLoop,/运行 nxbridge status 核对上次启动结果/);


  const hostingBlocked=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'user',state:'ready',hosting:{phase:'blocked',held_unsent:0,reason:'policy_verification_failed',user_step:'请在窗口改回原权限'}}});
  assert.match(hostingBlocked,/Codex 会话交接暂停：请在窗口改回原权限/);
  assert.doesNotMatch(hostingBlocked,/policy_verification_failed|后台 Codex/);

  const conflict=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'ready',hosting:{phase:'blocked',held_unsent:0,reason:'session_conflict'}}});
  assert.match(conflict,/后台 Codex 会话交接暂停：同一个会话另有窗口或进程在用，消息先保留。/);assert.doesNotMatch(conflict,/session_conflict|自动重试/);
  const bare=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'nxbridge',state:'ready',hosting:{phase:'blocked',held_unsent:0}}});
  assert.match(bare,/后台 Codex 会话交接暂停，消息先保留。/);

  const hostingActive=formatStatus({...pairBase,partner:{id:'x1',name:'Codex',host:'codex',owner:'user',state:'ready',hosting:{phase:'foreground',held_unsent:0,reason:'holder_active',user_step:'已记录后台托管选择，关闭该窗口后自动接回。'}}});
  assert.match(hostingActive,/已记录后台托管选择，关闭该窗口后自动接回。/);
  assert.doesNotMatch(hostingActive,/暂停|holder_active/);

  const roomWithRecovery=formatGlobalRoomRows(
    [{id:'r-rec',kind:'room',paused:false,members:[{member_id:'c1',name:'Claude',host:'claude',state:'ready',user_window:'here'},{member_id:'x1',name:'Codex',host:'codex',state:'offline'}]}],
    [{id:'c1',cwd:'C:\\work\\p',owner:'user',state:'ready'},{id:'x1',cwd:'C:\\work\\p',owner:'nxbridge',state:'offline',recovery:{state:'blocked',precondition:'trust_required',error:'hooks 未信任',user_step:'在 Codex 里运行 /hooks 信任 nxbridge'}}],
  )[0]!;
  assert.match(roomWithRecovery,/后台 Codex 自动恢复暂停：hooks 未信任/);
  assert.match(roomWithRecovery,/在 Codex 里运行 \/hooks 信任 nxbridge；信任后 nxbridge 会自动接着恢复/);
});


const local=(month:number,day:number,hour:number,minute:number,second=0)=>new Date(2026,month-1,day,hour,minute,second).getTime();
const quota=(extra:Partial<ProviderPauseView>={}):ProviderPauseView=>({kind:'quota',scope:'member',windowLabel:'5h',heldCount:3,resumeAt:local(12,11,15,45,30),...extra});

test('额度暂停状态：只按 resumeAt 说何时恢复投递，当天写时分、隔天带日期，久等附提前恢复的办法',()=>{
  const now=local(12,11,13,0),member={host:'codex' as const,id:'c9'};

  assert.deepEqual(providerPauseStatusText(quota(),{now}),{
    zh:'5 小时额度用完了；发来的 3 条消息先存着，约 15:46 起恢复投递。',
    en:'5h limit hit; 3 msgs held, delivery resumes ~15:46 local (in ~2h46m)'});

  assert.deepEqual(providerPauseStatusText(quota({heldCount:0}),{now,member}),{
    zh:'5 小时额度用完了；约 15:46 起恢复投递，在这之前发来的消息先存着。',
    en:'5h limit hit; msgs held, delivery resumes ~15:46 local (in ~2h46m)'});

  const weekly=quota({windowLabel:'weekly',resumeAt:local(12,18,9,19)});
  assert.equal(providerPauseStatusText(weekly,{now})!.zh,'每周额度用完了；发来的 3 条消息先存着，约 12月18日 09:19 起恢复投递。');
  assert.deepEqual(providerPauseStatusText(weekly,{now,member}),{
    zh:'每周额度用完了；发来的 3 条消息先存着，约 12月18日 09:19 起恢复投递。已经提前解决（比如升级了套餐）的话，在独立终端运行 nxbridge on codex --member c9 可以马上恢复投递。',
    en:"weekly limit hit; 3 msgs held, delivery resumes ~12-18 09:19 local (in ~6d20h); fixed early -> user can resume now via nxbridge on codex --member c9 in an independent terminal (AI can't)"});
  assert.match(providerPauseStatusText(quota({resumeAt:local(12,12,9,19)}),{now})!.en,/~12-12 09:19 local \(in ~20h19m\)$/);

  assert.match(providerPauseStatusText(quota({scope:'account'}),{now})!.zh,/^所在账号的 5 小时额度用完了；/);
  assert.match(providerPauseStatusText(quota({scope:'account'}),{now})!.en,/^account 5h limit hit; /);
  const spend=providerPauseStatusText(quota({kind:'spend_cap',windowLabel:'spend_limit'}),{now,member:{host:'claude',id:'b2'}})!;
  assert.match(spend.zh,/^额外用量到了消费上限；.*比如调高了上限.*nxbridge on claude --member b2 可以马上恢复投递。$/);
  assert.match(spend.en,/^extra-usage spend cap hit; .*nxbridge on claude --member b2/);

  for(const windowLabel of ['individual','300m','seven_day_opus',undefined]){
    const text=providerPauseStatusText(quota({windowLabel,model:'gpt-9'}),{now})!;
    assert.match(text.zh,/^额度用完了；/);assert.match(text.en,/^usage limit hit; /);
    assert.doesNotMatch(text.zh+text.en,/individual|300m|seven_day|gpt-9/);
  }
  assert.match(providerPauseStatusText(quota({modelGroup:'Gemini Pro'}),{now})!.zh,/^Gemini Pro 这组模型的额度用完了；/);
  assert.match(providerPauseStatusText(quota({modelGroup:'Gemini Pro',scope:'account'}),{now})!.zh,/^所在账号的 Gemini Pro 这组模型的额度用完了；/);
  assert.match(providerPauseStatusText(quota({windowLabel:'weekly',scope:'account'}),{now})!.zh,/^所在账号的每周额度用完了；/);

  assert.equal(providerPauseStatusText(quota({resumeAt:undefined}),{now}),undefined);
  assert.equal(providerPauseStatusText(quota({resumeAt:now}),{now}),undefined);
  assert.equal(providerPauseStatusText(quota({kind:'provider_error'}),{now}),undefined);
  assert.equal(providerPauseStatusText(undefined,{now}),undefined);
  for(const text of [providerPauseStatusText(quota(),{now})!,providerPauseStatusText(weekly,{now,member})!]){
    assert.doesNotMatch(text.en,HAN);assert.doesNotMatch(text.zh,/它|继续干活|重做/);
  }
  assert.deepEqual(resumeClock(local(12,11,13,0,1),now),{zh:'13:01',en:'~13:01 local (in ~1m)'});
});

test('Gemini 额度按重置时间暂停：一小时以上写恢复时刻，另一组模型还有额度时说明可以换',()=>{
  const now=local(12,11,13,0),row=pauseRow(now);
  const reset=(extra:object={})=>({resetsAt:local(12,11,17,59),precision:'exact' as const,source:'agy_usage_cli',modelGroup:'Pro',...extra});
  const long:ProviderPause={...pause('quota',1,local(12,11,18,0)),reset:reset()};
  assert.deepEqual(row(fail('agy_quota'),long),{
    zh:'Gemini 的额度暂时用完了；发给它的消息先保存着，nxbridge 约 18:00 自动重试',
    en:'Gemini: out of quota; msgs kept, auto-retry ~18:00 local (in ~5h)'});

  assert.match(row(fail('agy_quota'),pause('quota',1,now+120_000)).zh,/约 2 分钟后自动重试$/);

  const alt:ProviderPause={...long,reset:reset({alternativeModels:['gemini-2-5-flash'],alternativeGroups:[{name:'Flash',remainingPct:80}]})};
  assert.deepEqual(row(fail('agy_quota',{profileSource:'recommended'}),alt),{
    zh:'Gemini 的额度暂时用完了；发给它的消息先保存着，nxbridge 约 18:00 自动重试；别的模型组还有额度（Flash 还剩 80%），换成那组的模型可以马上继续：nxbridge partner-profile agy --member g1 --model <模型名>',
    en:'Gemini: out of quota; msgs kept, auto-retry ~18:00 local (in ~5h); other model groups have quota (Flash 80% left); ask the user which model, then partner_profile(target_member_id="g1", model=<chosen>)'});
  assert.doesNotMatch(JSON.stringify(row(fail('agy_quota'),alt)),/gemini-2-5-flash|you may switch/);
  const two:ProviderPause={...long,reset:reset({alternativeModels:['m1','m2'],alternativeGroups:[{name:'A',remainingPct:5},{name:'B',remainingPct:90}]})};
  assert.match(row(fail('agy_quota'),two).zh,/；别的模型组还有额度（A 还剩 5%、B 还剩 90%），换成那组的模型可以马上继续：.*--model <模型名>$/);

  const noModels:ProviderPause={...long,reset:reset({alternativeGroups:[{name:'Flash',remainingPct:80}]})};
  assert.doesNotMatch(row(fail('agy_quota'),noModels).zh,/别的模型组/);
});
