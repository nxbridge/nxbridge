import test from 'node:test';
import assert from 'node:assert/strict';
import {questionRoutingLines,
  AGY_FIELD_DESCRIPTIONS,AGY_TOOL_DESCRIPTIONS,AGY_UNKNOWN_TOOL_MESSAGE,HOOK_DENY_REASONS,IMAGE_COPY,NATIVE_REQUEST_EXPIRED_MESSAGE,PAIR_VALID_CODES,PERMISSION_FIELD_TITLE,
  ROOM_CONTEXT_OVERRIDES,ROOM_FIELD_DESCRIPTIONS,ROOM_ONLY_CODES,agyRecoveryBlockedNotice,agyStatusText,roomCodeScope,roomErrorCodes,clip,deliveryHeldNotice,formatGlobalRoomRows,formatRoomStatus,
  memberJoinedText,nativeRequestLines,nativeRequestNotice,optionLabelZh,permissionMessage,permissionOptionLabels,permissionSummary,relativeWait,roomContextNotice,
  roomErrorText,roomImagesLine,roomReplyHint,roomSendResult,agyEnrollmentStatusText,launchFailureText,
} from '../integration/room-copy.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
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
  'agy_native_user_unavailable','agy_native_user_ambiguous','agy_refusal','agy_cancelled'];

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
  assert.doesNotMatch(failedReset.en,/auto-retry/);
  assert.doesNotMatch(agyRecoveryBlockedNotice('agy_recovery_close_unsupported'),/reset failed/);
  assert.doesNotMatch(agyRecoveryBlockedNotice('agy_recovery_already_used'),/reset failed/);
  assert.match(agyStatusText({state:'offline',now})!.zh,/没有运行，有消息给它时会自动启动/);
  assert.match(agyStatusText({state:'offline',code:'agy_claim_changed',nextAt:now-1,now})!.en,/unreachable; msgs kept, auto-retry soon/);
  assert.match(agyStatusText({state:'waiting_user',code:'agy_native_user_unavailable',now})!.zh,/已按“取消”告诉它/);
  assert.deepEqual(agyStatusText({state:'disabled',now}),{en:'Gemini: off (hosts.agy.enabled=false); not woken',zh:'Gemini 已在设置里关闭（hosts.agy.enabled=false），不会被唤醒'});
  for(const state of ['ready','busy','starting'])assert.equal(agyStatusText({state,now}),undefined);
  assert.equal(agyStatusText({state:'held',now}),undefined);
  for(const code of AGY_RUNTIME){
    const text=agyStatusText({state:'offline',code,nextAt:now+5_000,now})!;
    assert.doesNotMatch(text.en,HAN);assert.doesNotMatch(text.en,/agy_/);assert.doesNotMatch(text.zh,/agy_|房间|自动送达/);
  }
  assert.deepEqual(relativeWait(now+61_000,now),{en:'~1m',zh:'约 1 分钟后'});
  assert.deepEqual(relativeWait(now+2_000,now),{en:'~5s',zh:'约 5 秒后'});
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
  assert.match(formatRoomStatus(status,now),/成员：Gemini · 工作中 · Gemini：正在写回复（59 秒前）/);
  assert.match(formatGlobalRoomRows([{members,agy}],[],now)[0]!,/Gemini：正在写回复（59 秒前）/);
  assert.match(formatRoomStatus(status,now+1),/Gemini：已 1 分钟没有新进度/);
  assert.match(agyStatusText({...agy,now:now+60_001})!.en,/no new progress for 2 min$/);
  assert.equal(agyStatusText({...agy,now,progress:{kind:'submitted',at:now}})!.zh,'Gemini：正在处理，还没有进度');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'submitted',at:now-60_000}})!.zh,'Gemini：已 1 分钟没有新进度');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'thinking',at:now-2000}})!.zh,'Gemini：正在思考（2 秒前）');
  assert.equal(agyStatusText({...agy,now,progress:{kind:'tool',at:now-1000}})!.zh,'Gemini：正在使用工具（1 秒前）');
  assert.match(agyStatusText({...agy,state:'waiting_user',now})!.zh,/在等你确认一个请求/);
});

test('新成员没启动或在等待时，状态行写明原因；英文给模型、中文给用户，不带原生报错，未知代码给出代码',()=>{
  const codes=['formation_origin_changed','formation_origin_disabled','formation_activation_held','formation_permission_changed','autonomous_policy_unavailable','session_unverified'];
  for(const code of codes){
    const text=launchFailureText(code)!;
    assert.doesNotMatch(text.en,/\p{Script=Han}/u,code);assert.match(text.zh,/\p{Script=Han}/u,code);
    assert.doesNotMatch(text.zh,/聊天室/,code);assert.ok(!text.en.startsWith('unavailable ('),code);
  }
  assert.match(launchFailureText('session_unverified')!.zh,/不会另建一个/);
  assert.match(launchFailureText('autonomous_policy_unavailable')!.en,/nxbridge room resume --room <room ID>/);
  assert.doesNotMatch(launchFailureText('formation_origin_changed')!.en,/resume/);
  assert.deepEqual(launchFailureText('new_code'),{en:'unavailable (new_code); see nxbridge status',zh:'暂时不可用（原因代码 new_code），可运行 nxbridge status 查看'});
  assert.equal(launchFailureText(undefined),undefined);
  const status={...roomStatus,members:roomStatus.members.map(member=>member.member_id==='x1'?{...member,state:'offline',launch_failure:{code:'autonomous_policy_unavailable'}}:member)};
  assert.equal(formatRoomStatus(status).split(String.fromCharCode(10))[2],'成员：Codex · 离线 · 没有启动：Codex 不接受 nxbridge 的后台运行设置；请先检查或升级 Codex（可运行 nxbridge doctor 查看），再在终端运行 nxbridge room resume --room <房间 ID>（房间 ID 见 nxbridge status），会用同一个成员和原来的工作重试，不会另建一个');
});

test('房间的 nxbridge status：本窗口在前，Gemini 带原因，列出待确认请求',()=>{
  const text=formatStatus(roomStatus);
  assert.equal(text,formatRoomStatus(roomStatus));
  const lines=text.split('\n');
  assert.equal(lines[0],'房间（3 人）');
  assert.equal(lines[1],'本窗口：Claude · 就绪');
  assert.equal(lines[2],'成员：Codex · 工作中');
  assert.match(lines[3]!,/^成员：Gemini · 离线 · Gemini 的额度暂时用完了；发给它的消息先保存着，nxbridge 约 2 分钟后自动重试$/);
  assert.equal(lines[4],'Gemini 有 1 个请求等你在本窗口确认');
  assert.doesNotMatch(text,/聊天室/);
  assert.match(formatRoomStatus({...roomStatus,room:{kind:'room',paused:true}}),/^房间（3 人）· 已暂停/);
  assert.match(formatRoomStatus({...roomStatus,members:[{member_id:'x9',name:'reviewer',host:'codex',state:'ready'}]}),/成员：reviewer（Codex） · 就绪/);
  assert.deepEqual(nativeRequestLines([{kind:'form',expires_at:1}],2),[]);
  assert.deepEqual(nativeRequestLines([{kind:'form'}],2),['房间成员 有 1 个请求等你在本窗口确认']);
});

test('推荐的模型或推理强度不可用时，成员行写明已沿用当前设置',()=>{
  const line=(fields:string[],model?:string)=>formatRoomStatus({...roomStatus,agy:undefined,native_requests:[],
    members:[{member_id:'g1',name:'Gemini',host:'agy',state:'ready',enabled:true,...(model?{model}:{}),unavailable_recommendations:fields}]}).split(String.fromCharCode(10))[1];
  assert.equal(line(['model'],'gemini-3-flash'),'成员：Gemini · 就绪 · 没有可用的推荐模型，沿用当前设置（gemini-3-flash）');
  assert.equal(line(['effort']),'成员：Gemini · 就绪 · 没有可用的推荐推理强度，沿用当前设置');
  assert.equal(line(['effort'],'gemini-3-flash'),'成员：Gemini · 就绪 · 没有可用的推荐推理强度，沿用当前设置','只缺推理强度时不写模型名');
  assert.equal(line(['model','effort'],'gemini-3-flash'),'成员：Gemini · 就绪 · 没有可用的推荐模型和推理强度，沿用当前设置（gemini-3-flash）');
  assert.equal(line([]),'成员：Gemini · 就绪');
  const rooms=[{id:'r1',kind:'room',paused:false,members:[{member_id:'g1',name:'Gemini',host:'agy',state:'ready',unavailable_recommendations:['model']}]}];
  assert.match(formatGlobalRoomRows(rooms)[0]!,/成员：Gemini · 就绪 · 没有可用的推荐模型，沿用当前设置 · ID g1$/);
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
  assert.match(text,/^房间 1（r1） · C:\\work\\p\n成员：Codex · 工作中 · ID x1\n成员：Claude · 就绪 · ID c1\n成员：Gemini · 离线 · Gemini 的额度暂时用完了/);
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
  assert.match(deliveryHeldNotice({id:'m1',code:'agy_refusal',outcome:'refused'}),/^nxbridge: Gemini didn't take msg m1 \(refused the msg\)/);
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
