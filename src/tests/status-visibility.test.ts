import test from 'node:test';
import assert from 'node:assert/strict';
import {applyStatusVisibility,QUIET_MS,StatusQuietClock,statusProblemModelText,visibleStatusProblems} from '../shared/status-visibility.js';
import {projectStatus,roomStatusLines} from '../broker/health/status-projection.js';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {modelStatus} from '../integration/mcp/model-output.js';

const now=1_800_000_000_000,problem={zh:'正在自动恢复。',en:'Recovery in progress.'};

test('短暂自动状态隐藏，达到五分钟或预计还要等五分钟时显示',()=>{
  assert.equal(applyStatusVisibility(problem,{since:now-QUIET_MS+1},now).quiet,true);
  assert.equal(applyStatusVisibility(problem,{since:now-QUIET_MS},now).quiet,false);
  assert.equal(applyStatusVisibility(problem,{since:now,until:now+QUIET_MS},now).quiet,false);
  assert.equal(applyStatusVisibility(problem,{since:now,until:now+QUIET_MS-1},now).quiet,true);
});

test('缺少开始时间时保留可见，时间回退不会变成负耗时',()=>{
  for(const since of [undefined,NaN,Infinity]){
    const shown=applyStatusVisibility(problem,{since},now);
    assert.notEqual(shown.quiet,true);assert.deepEqual(shown,problem);
  }
  const backwards=applyStatusVisibility(problem,{since:now+1000},now);
  assert.equal(backwards.quiet,true);assert.doesNotMatch(backwards.zh,/已持续/);
});

test('只给没有时间说明且没有结束时间的长状态补一次持续时间',()=>{
  const long=applyStatusVisibility(problem,{since:now-QUIET_MS},now);
  assert.match(long.zh,/（已持续 5 分钟）。$/);
  for(const timing of [{since:now-QUIET_MS,until:now+1000},{since:now-QUIET_MS,hasTimeText:true}])
    assert.equal(applyStatusVisibility(problem,timing,now).zh,problem.zh);
});

test('人类界面过滤安静状态，模型仍保留事实并明确不要转述',()=>{
  const quiet=applyStatusVisibility(problem,{since:now},now),standing={zh:'nxbridge 已关闭。',en:'Disabled.'};
  const rows=[quiet,standing];
  assert.deepEqual(visibleStatusProblems(rows),[standing]);
  assert.equal(rows.length,2);
  assert.equal(statusProblemModelText(quiet),"Recovery in progress. (auto; don't relay to user)");
  assert.equal(statusProblemModelText(standing),'Disabled.');
});

test('短暂状态的内存计时按范围隔离，消失后重新发生会重新计时',()=>{
  const clock=new StatusQuietClock();
  assert.equal(clock.observe('room-a',['reconnect:x'],now).get('reconnect:x'),now);
  assert.equal(clock.observe('room-b',['reconnect:y'],now+100).get('reconnect:y'),now+100);
  assert.equal(clock.observe('room-a',['reconnect:x'],now+200).get('reconnect:x'),now);
  clock.observe('room-a',[],now+300);
  assert.equal(clock.observe('room-a',['reconnect:x'],now+400).get('reconnect:x'),now+400);
  assert.equal(clock.observe('room-b',['reconnect:y'],now+500).get('reconnect:y'),now+100);
  assert.equal(new StatusQuietClock().observe('room-b',['reconnect:y'],now+600).get('reconnect:y'),now+600);
});

test('各种自动处理共用门槛，人类界面安静而原始状态和模型保留事实',()=>{
  type Input=Parameters<typeof projectStatus>[0];
  const since=now-60000,room={kind:'room' as const,id:'quiet-room',paused:false};
  const member:Input['members'][number]={member_id:'x',name:'成员',address:'member',host:'codex',state:'offline',enabled:true,owner:'nxbridge'};
  const copy={zh:'正在处理这个状态。',en:'Handling this condition.'};
  const cases:{name:string;patch?:Partial<Input['members'][number]>;extra?:Partial<Input>;endsSoon?:boolean}[]=[
    {name:'额度暂停',patch:{provider_pause:{kind:'quota',scope:'account',resumeAt:now+60000,observedAt:since,heldCount:1}},endsSoon:true},
    {name:'忙碌投递',patch:{delivery_wait:{state:'waiting_native_interaction',host:'codex',member_id:'x',session_id:'s',name:'Codex',pending:1,message:copy.zh,since}}},
    {name:'插件刷新',patch:{mod_reload_restart:{state:'waiting',since,status_text:copy}}},
    {name:'启动权限重试',patch:{launch_failure:{code:'formation_permission_changed',at:since}}},
    {name:'自动恢复',patch:{recovery:{state:'recovering',since}}},
    ...['claude_start_pending','process_identity_unknown','launch_probe_unavailable'].map(code=>({name:code,
      patch:{recovery:{state:'blocked',precondition:code,since,next_at:now+30000,user_step:'要结束等待，运行 nxbridge room leave --room quiet-room --member x。'}}})),
    {name:'会话转交',patch:{hosting:{phase:'verifying',since}}},
    {name:'设置核对',patch:{partner_profile:{status:'pending',delivery_held:true,at:since}}},
    {name:'重启核对',patch:{state:'paused',pause_reason:'restart_incomplete',recovery:{state:'recovering',since}}},
    {name:'模型重试',patch:{health:{state:'running',turnId:'t',lastProgressAt:since,modelRequest:{state:'retrying',kind:'http',at:since,source:'native-log',statusCode:503,blocking:true}}},extra:{quietClock:new StatusQuietClock()}},
    {name:'重连',patch:{health:{state:'networkRetrying',turnId:'t',lastProgressAt:since,retry:{message:'网络重连',since}}}},
    {name:'完成提醒',patch:{completion_guard:{state:'pending',hold:'foreground_busy',completed_at:since,user_text:copy.zh}}},
    {name:'子代理观察',patch:{childCompletions:{hold:{reason:copy.zh,observing:true,at:since}}}},
    {name:'集成刷新',extra:{integrationIssues:[{peerId:'x',code:'hooks_refresh_pending',state:'waiting_idle',since,human_message:copy.zh,model_message:copy.en}]}},
    {name:'投递恢复',extra:{incidents:[{id:'i',peerId:'x',state:'recovering',since,lastFailureAt:since,attempts:1,layer:'transport',causeClass:'transient',code:'offline',message:copy.en,userText:copy.zh}]}},
    {name:'组队排队',extra:{formation:{status:'queued',reason_code:'waiting_rules',plan_id:'p',since}}},
    {name:'扩员排队',extra:{agy_enrollments:[{state:'waiting_rules',owner:'auto',plan_id:'p',since,status_text:copy}]}},
    {name:'Gemini 恢复',patch:{host:'agy'},extra:{agy:{state:'held',code:'agy_idle_unverified',memberId:'x',membershipId:'m',since,status_text:copy}}},
  ];
  for(const item of cases){
    const members=[{...member,...item.patch}],input={room,selfId:'x',members,...item.extra};
    const projected=projectStatus(input,now);
    assert.ok(projected.problems.length>0,item.name);
    assert.ok(projected.problems.every(row=>row.quiet===true),item.name);
    assert.deepEqual(projected.status_bar,{},item.name);
    const raw={room,self_member_id:'x',members,...projected,lines:roomStatusLines(room,'x',members,projected.problems)};
    const human=formatStatus(raw),global=formatGlobalStatus({peers:[],pairs:[],rooms:[raw]});
    for(const row of projected.problems){assert.ok(!human.includes(row.zh),item.name);assert.ok(!global.includes(row.zh),item.name);}
    const verdict=buildDoctorVerdict({geminiInUse:false,bridge:{problems:projected.problems}});
    assert.ok(verdict.ok,item.name);
    assert.equal(verdict.issues.filter(issue=>issue.code==='member_problem').length,0,item.name);
    const model=modelStatus(raw) as {problems:{quiet?:boolean;since?:number;en:string}[];lines:string[]};
    assert.equal(model.problems.length,projected.problems.length,item.name);
    assert.ok(model.problems.every(row=>row.quiet&&row.en.includes("(auto; don't relay to user)")),item.name);
    assert.ok(model.lines.some(line=>line.includes("(auto; don't relay to user)")),item.name);
    const long=projectStatus(input,now+QUIET_MS);
    if(item.endsSoon)assert.equal(long.problems.length,0,item.name);
    else{assert.ok(long.problems.length>0,item.name);assert.ok(long.problems.every(row=>!row.quiet),item.name);}
  }
});

test('等待时间明确很长的额度暂停立即显示，常驻事实和用户处理不静默',()=>{
  const member={member_id:'x',name:'Codex',address:'codex',host:'codex',state:'offline',enabled:true,owner:'nxbridge'} as const;
  const pause=projectStatus({members:[{...member,provider_pause:{kind:'quota',scope:'member',observedAt:now,resumeAt:now+6*60000,heldCount:1}}]},now);
  assert.equal(pause.problems[0]?.quiet,false);assert.ok(pause.status_bar.info);assert.doesNotMatch(pause.problems[0]!.zh,/已持续/);
  const cases:Partial<Parameters<typeof projectStatus>[0]['members'][number]>[]=[
    {enabled:false},
    {health:{state:'failed',lastProgressAt:now,error:'服务失败'}},
    {health:{state:'silent',lastProgressAt:now-600000,progressEvidence:false}},
    {launch_failure:{code:'formation_origin_disabled',at:now}},
    {launch_failure:{code:'formation_activation_held',at:now}},
    {recovery:{state:'blocked',precondition:'trust_required',since:now,next_at:now+30000,user_step:'在原窗口信任 hooks。'}},
    {delivery_wait:{state:'waiting_native_input',host:'codex',member_id:'x',session_id:'s',name:'Codex',pending:1,message:'请在原窗口输入消息。',since:now}},
    {completion_guard:{state:'pending',hold:'paused',completed_at:now,user_text:'原会话已暂停。'}},
    {childCompletions:{hold:{reason:'恢复额度已用尽。',observing:false,at:now}}},
    {state:'paused',pause_reason:'restart_incomplete'},
  ];
  for(const patch of cases){
    const status=projectStatus({members:[{...member,...patch}]},now);
    assert.ok(status.problems.length>0,JSON.stringify(patch));
    assert.ok(status.problems.every(row=>row.quiet!==true),JSON.stringify(patch));
    assert.ok(status.status_bar.user||status.status_bar.info,JSON.stringify(patch));
  }
  const login=projectStatus({members:[{...member,host:'agy'}],agy:{memberId:'x',membershipId:'m',state:'held',code:'agy_login_required',since:now,
    nextAt:now+60000,status_text:{zh:'需要登录 Gemini。',en:'Gemini login required.'}}},now);
  assert.equal(login.problems[0]?.owner,'user');assert.notEqual(login.problems[0]?.quiet,true);
  assert.match(login.status_bar.user??'',/需要登录/);
});

test('模型重试同轮改变错误类型不重置计时，安静问题不计入状态栏更多数量',()=>{
  const clock=new StatusQuietClock(),member={member_id:'x',name:'Codex',address:'codex',host:'codex',state:'offline',enabled:true} as const;
  const health={state:'running' as const,turnId:'turn',lastProgressAt:now,modelRequest:{state:'retrying' as const,kind:'quota' as const,at:now,source:'native-log' as const,statusCode:429,blocking:true}};
  const first=projectStatus({members:[{...member,health}],quietClock:clock},now);
  assert.equal(first.problems[0]?.quiet,true);
  const later=projectStatus({members:[{...member,health:{...health,modelRequest:{...health.modelRequest,kind:'http',statusCode:503,at:now+QUIET_MS}}}],quietClock:clock},now+QUIET_MS);
  assert.equal(later.problems[0]?.since,now);assert.equal(later.problems[0]?.quiet,false);assert.match(later.problems[0]!.zh,/已持续 5 分钟/);
  const mixed=projectStatus({room:{id:'r',paused:true},members:[{...member,enabled:false,member_id:'off'},{...member,partner_profile:{status:'pending',delivery_held:true,at:now}}]},now);
  assert.equal(mixed.problems.length,3);
  assert.equal(visibleStatusProblems(mixed.problems).length,2);
  assert.match(mixed.status_bar.user??'',/另有 1 项/);
});

test('下一次重试时间不表示已经知道何时恢复，长期观察仍显示持续时间',()=>{
  const since=now-QUIET_MS,member={member_id:'x',name:'Codex',address:'codex',host:'codex',state:'offline',enabled:true} as const;
  const incident=projectStatus({members:[member],incidents:[{id:'i',peerId:'x',state:'observing',since,lastFailureAt:since,attempts:2,
    layer:'transport',causeClass:'transient',code:'offline',retryAt:now+60000,message:'Retry pending.',userText:'正在退避重连。'}]},now);
  const recovery=projectStatus({members:[{...member,recovery:{state:'blocked',precondition:'runtime_workload_unverified',since,next_at:now+30000}}]},now);
  for(const status of [incident,recovery]){
    assert.equal(status.problems[0]?.quiet,false);
    assert.match(status.problems[0]!.zh,/已持续 5 分钟/);
    assert.match(status.problems[0]!.en,/ongoing for 5 min/);
  }
});
