import assert from 'node:assert/strict';
import test from 'node:test';
import {doctorGeminiInUse,doctorRoomRoster} from '../app/commands/doctor.js';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {providerStatusCause} from '../hosts/codex/codex-model-request.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {agyStatusText,providerPauseStatusText,roomMemberWindow} from '../integration/room-copy.js';
import {BridgeError} from '../shared/errors.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

test('房间投影按实际等待和归属排序，跳过原生表单，保留可核验的恢复指令',()=>{
  const now=20_000,room={id:'room-key',paused:true};
  const members=[
    {member_id:'c1',name:'Claude',address:'claude',host:'claude',owner:'user',state:'ready',enabled:true},
    {member_id:'x1',name:'Codex',address:'codex',host:'codex',owner:'nxbridge',state:'needsHuman',enabled:true,
      delivery_wait:{host:'codex',member_id:'x1',session_id:'s1',name:'Codex',state:'needs_human',pending:1,
        message:'后台 Codex 等待原生审批。',open_command:'nxbridge open codex --member x1'},
      recovery:{state:'blocked',precondition:'session_busy'}},
    {member_id:'g1',name:'Gemini',address:'gemini',host:'agy',owner:'nxbridge',state:'offline',enabled:true},
  ] satisfies Parameters<typeof projectStatus>[0]['members'];
  const agy=(state:'offline'|'held'|'waiting_user',code?:string,nextAt?:number)=>({
    state,code,nextAt,memberId:'g1',membershipId:'g-membership',status_text:agyStatusText({state,code,nextAt,now,memberId:'g1'}),
  });
  const view=projectStatus({room,selfId:'c1',members,agy:agy('offline','agy_login_required')},now);
  assert.match(view.status_bar.user??'',/等待原生审批.*另有/);
  assert.match(view.problems[0]!.en,/nxbridge open codex --member x1/);
  assert.match(view.problems[1]!.zh,/nxbridge room resume --room room-key/);
  assert.equal(view.problems.find(problem=>problem.member_id==='g1')?.owner,'user');
  assert.match(view.status_bar.info??'',/正在等待自动恢复/);
  for(const [fact,owner] of [
    [agy('offline','agy_quota',now+60_000),'auto'],
    [agy('held','agy_recovery_resetting'),'auto'],
    [agy('held','agy_recovery_already_used'),'user'],
    [agy('waiting_user'),undefined],
  ] as const)assert.equal(projectStatus({room,members,agy:fact},now).problems.find(problem=>problem.member_id==='g1')?.owner,owner);
  const recovery=projectStatus({room:{...room,paused:false},members:[{
    ...members[0]!,recovery:{state:'unknown',user_step:'运行 nxbridge status 核对上次启动结果；确认前不要再次启动。退出等待：nxbridge room leave --room room-key --member c1'},
  }]},now).problems[0]!;
  assert.doesNotMatch(recovery.zh,/nxbridge status/);
  assert.match(recovery.zh,/nxbridge room leave --room room-key --member c1/);
});

test('房间续接修复保留操作元数据，原生审批优先，暂停时仍列出修复提示',()=>{
  const room={id:'room',paused:true},self={member_id:'self',name:'Claude',address:'claude',host:'claude',state:'ready',enabled:true} as const;
  const continuation={member_id:self.member_id,owner:'user' as const,code:'continuation_pair_conflict',
    repair_command:'nxbridge pair --claude self --codex original --replace',zh:'请换回原搭档。',en:'Switch to the original partner.'};
  const status=projectStatus({room,selfId:self.member_id,members:[self],continuation});
  assert.deepEqual(status.problems[0],continuation);
  assert.match(status.status_bar.user??'',/^请换回原搭档/);
  const codex={member_id:'codex',name:'Codex',address:'codex',host:'codex',state:'needsHuman',enabled:true,
    delivery_wait:{host:'codex',member_id:'codex',session_id:'session',name:'Codex',state:'needs_human',pending:1,message:'等待原生审批。'}} as const;
  const awaiting=projectStatus({room,selfId:self.member_id,members:[self,codex],continuation});
  assert.match(awaiting.status_bar.user??'',/等待原生审批/);
  assert.ok(awaiting.problems.includes(continuation));
});

test('原生额度暂停进入统一状态行，覆盖重复的失败说明，Gemini 保留自己的暂停行',()=>{
  const now=Date.now(),pause={kind:'quota',scope:'account',resumeAt:now+7*86400000,heldCount:3} as const;
  const member={member_id:'x',name:'Codex',address:'codex',host:'codex',owner:'nxbridge',state:'ready',enabled:true,
    provider_pause:pause,health:{state:'failed',error:'quota refused',lastProgressAt:now}} as const;
  const copy=providerPauseStatusText(pause,{now,member:{host:'codex',id:'x'}})!;
  const status=projectStatus({selfId:'x',members:[member]},now);
  assert.deepEqual(status.problems,[{member_id:'x',owner:'auto',...copy}]);
  assert.equal(status.status_bar.info,copy.zh);assert.equal(status.status_bar.user,undefined);
  const unavailable=projectStatus({members:[{...member,provider_pause:{...pause,resumeAt:undefined}}]},now);
  assert.match(unavailable.problems[0]!.en,/last turn failed/);
  const agyCopy={zh:'Gemini 的暂停时间与恢复投递安排',en:'Gemini pause and scheduled delivery resume'};
  const agy=projectStatus({members:[{...member,member_id:'g',host:'agy',name:'Gemini',address:'gemini'}],
    agy:{memberId:'g',membershipId:'g-membership',state:'held',code:'agy_quota',nextAt:pause.resumeAt,status_text:agyCopy}},now);
  assert.deepEqual(agy.problems,[{member_id:'g',owner:'auto',...agyCopy}]);
});

test('成员主动关闭后只说明当前设置，不持续要求用户重新开启',()=>{
  const status=projectStatus({members:[{member_id:'x',name:'Codex',address:'codex',host:'codex',state:'ready',enabled:false}]});
  assert.equal(status.status_bar.user,undefined);
  assert.equal(status.problems[0]?.owner,'auto');
  assert.match(status.status_bar.info??'',/nxbridge on codex --member x/);
});

test('重启暂停只复用已核验的处理命令，不把退出等待写成继续恢复',()=>{
  const member={member_id:'x',name:'Codex',address:'codex',host:'codex',owner:'nxbridge',state:'paused',enabled:true,
    pause_reason:'restart_incomplete',pause_detail:{code:'service_tier_mismatch',saved:'priority',live:'default'}} as const;
  const unknown=projectStatus({members:[member]});
  assert.equal(unknown.status_bar.user,undefined);
  assert.match(unknown.status_bar.info??'',/priority.*default/);
  for(const command of ['nxbridge open codex --member x','nxbridge restart codex --member x']){
    const status=projectStatus({members:[member],integrationIssues:[{peerId:'x',code:'hooks_refresh_pending',
      state:'held',error_code:'restart_incomplete',retry_command:command}]});
    assert.equal(status.problems.length,1);
    assert.equal(status.problems[0]?.owner,'user');
    assert.ok(status.problems[0]?.en.includes(command));
  }
  const exit={zh:'若想退出等待，运行 nxbridge room leave --room r --member x。',en:'Leave this room to stop waiting.'};
  const status=projectStatus({members:[member],integrationIssues:[{peerId:'x',code:'hooks_refresh_pending',state:'held',
    error_code:'restart_incomplete',exit_command:'nxbridge room leave --room r --member x',human_message:exit.zh,model_message:exit.en}]});
  assert.deepEqual(status.problems,[{member_id:'x',owner:'user',...exit}]);
});

test('三宿主房间的普通、快速和模型状态包含同一范围的问题，旧 Mod 字段不扩大',async t=>{
  const {store,broker,c,x}=fixture(t),rooms=broker.enableRooms();
  const g=store.register(registration('agy','g1')),outside=store.register(registration('codex','outside'));
  const room=store.rooms.create([c.id,x.id,g.id]);
  const endpoint=store.endpoint(c.id)!,revision='status-test';
  store.saveEndpoint({...endpoint,modRevision:revision});
  const binding=store.bindings.current(c.id)!;
  const actor={host:c.host,sessionId:c.sessionId!,memberId:c.id,callId:'status',binding:{key:binding.key,epoch:binding.epoch}};
  const failure=new BridgeError('trust_required','fixture trust');
  store.updatePeer(x.id,{state:'needsHuman'});
  broker.incidents.failed(store.peer(x.id),store.endpoint(x.id),failure);
  broker.incidents.failed(outside,store.endpoint(outside.id),failure);
  const status:any=broker.status(actor);
  assert.equal(status.room_id,room.id);
  assert.match(status.lines[0],new RegExp(room.id));
  assert.equal(status.members.find((member:any)=>member.member_id===x.id).user_window,'unknown');
  assert.match(status.lines.find((line:string)=>line.includes(`id=${x.id}`)),/window=unknown, needsHuman/);
  assert.equal(roomMemberWindow({host:'codex',owner:'nxbridge',user_window:'unknown'}),undefined);
  assert.equal(roomMemberWindow({host:'codex',user_window:'here'}),'fg');
  assert.equal(roomMemberWindow({host:'codex',user_window:'background'}),'bg');
  assert.equal(status.incidents.length,1);
  assert.equal(status.incidents[0].peerId,x.id);
  assert.equal(status.members.find((member:any)=>member.member_id===x.id).delivery_wait.open_command,undefined);
  assert.match(status.status_bar.user,/审批或问题/);
  const mod:any=await (broker as any).modRead(actor,'status',{sessionId:c.sessionId,native:{pid:endpoint.pid,procStart:endpoint.procStart},revision},endpoint.epoch);
  assert.deepEqual(mod.problems,status.problems);
  assert.deepEqual(mod.status_bar,status.status_bar);
  assert.equal(mod.incidents.length,0);
  assert.ok(Buffer.byteLength(JSON.stringify(mod))<=32*1024);
  const viewed:any=await broker.dispatch('status',{actor,model_view:true});
  assert.equal(viewed.problems.length,status.problems.length);
  assert.equal(viewed.problems[0].zh,undefined);
  assert.ok(viewed.incidents.some((item:any)=>item.peerId===x.id));
  assert.match(formatStatus(status),new RegExp(x.id));
  assert.match(formatGlobalStatus(broker.status()),new RegExp(room.id));
  assert.equal(rooms.status(actor).room?.id,room.id);
});

test('全局诊断房间只带标识、暂停和成员开关，省略问题、答案和原生提交',async t=>{
  const {store,broker,c,x}=fixture(t);
  broker.enableRooms();
  const g=store.register(registration('agy','g1')),room=store.rooms.create([c.id,x.id,g.id]);
  const result:any=await broker.dispatch('question.create',{actor:{host:'codex',sessionId:x.sessionId!,callId:'diagnostic-roster'},
    to:c.id,questions:[{id:'q',header:'测试问题',question:'诊断不得导出的提问内容'}]});
  const question=store.question(result.request_id);
  store.saveQuestion({...question,answers:{q:{answers:['诊断不得导出的回答内容']}},
    submissions:{native:{input:'诊断不得导出的原生输入',receipt:{decision:'诊断不得导出的原生回执'}}}});
  const source=(broker.status() as {rooms:unknown}).rooms;
  assert.match(JSON.stringify(source),/诊断不得导出的提问内容.*诊断不得导出的回答内容.*诊断不得导出的原生输入.*诊断不得导出的原生回执/);
  const report={bridge:{rooms:doctorRoomRoster(source)}};
  assert.deepEqual(report.bridge.rooms,[{id:room.id,kind:'room',paused:false,members:[
    {member_id:c.id,host:'claude',enabled:true},
    {member_id:x.id,host:'codex',enabled:true},
    {member_id:g.id,host:'agy',enabled:true},
  ]}]);
  assert.doesNotMatch(JSON.stringify(report),/诊断不得导出|questions|submissions|answers/);
  assert.equal(doctorGeminiInUse(DEFAULT_CONFIG,report.bridge.rooms),true);
  assert.equal(doctorGeminiInUse(DEFAULT_CONFIG,[]),false);
  assert.equal(doctorGeminiInUse({...DEFAULT_CONFIG,enabledHosts:{agy:false}},report.bridge.rooms),false);
  assert.equal(doctorRoomRoster(undefined),undefined);
});

test('最后一轮失败优先采用有结构的原生原因，裸文本不猜类别',()=>{
  const quota=providerStatusCause({state:'failed',modelRequest:{state:'failed',kind:'quota',statusCode:429,source:'native-log',at:100}});
  assert.match(quota?.zh??'',/额度.*429/);
  assert.match(providerStatusCause({state:'failed',error:'服务：{"status":400,"error":{"message":"requires a newer version of Codex"}}'})?.en??'',/newer Codex version/);
  assert.equal(providerStatusCause({state:'failed',error:'quota maybe; retry limit'})?.zh,'quota maybe; retry limit');
});

test('恢复行接管启动故障的步骤，状态和诊断只显示同一处处理方式',()=>{
  const member={member_id:'c',name:'Claude',address:'claude',host:'claude',state:'unknown',enabled:true,
    launch_failure:{code:'claude_release_unresolved'},recovery:{state:'blocked',precondition:'claude_release_unresolved',
      user_step:'在独立终端运行 nxbridge room leave --room r --member c，之后再加一个新的 Claude 成员。'}} as const;
  const status=projectStatus({room:{id:'r',paused:false},members:[member]});
  assert.equal(status.problems.length,1);
  assert.equal(status.problems[0]?.owner,'user');
  assert.equal(status.problems[0]?.zh.split('nxbridge room leave').length,2);
  assert.doesNotMatch(status.problems[0]!.zh,/claude agents|nxbridge status|nxbridge doctor/);
  const verdict=buildDoctorVerdict({bridge:{peers:[{...member,id:member.member_id,launchFailure:{code:'claude_release_unresolved'}}]}});
  assert.equal(verdict.issues.filter(issue=>issue.code==='member_recovery'&&issue.zh.includes('nxbridge room leave')).length,1);
  assert.equal(verdict.issues.filter(issue=>issue.code==='claude_release_unresolved').length,0);
});

test('空闲核验只在已有定时重查时列为自动等待，暂停或未知结果仍保留用户步骤',()=>{
  const member={member_id:'x',name:'Codex',address:'codex',host:'codex',state:'offline',enabled:true} as const;
  for(const code of ['codex_socket_idle_unverified','runtime_workload_unverified']){
    const active=projectStatus({members:[{...member,recovery:{state:'blocked',precondition:code,next_at:Date.now()+30000,
      user_step:'nxbridge 会继续核对，确认后自动接着原会话，消息都在。'}}]});
    assert.equal(active.problems[0]?.owner,'auto');
    assert.match(active.status_bar.info??'',/会继续核对/);
    for(const recovery of [
      {state:'blocked',next_at:Number.MAX_SAFE_INTEGER},
      {state:'blocked'},
      {state:'unknown',next_at:Date.now()+30000},
      {state:'blocked',next_at:Date.now()+30000,recycle:{}},
    ]){
      const held=projectStatus({members:[{...member,recovery:{...recovery,precondition:code,user_step:'停止等待：nxbridge unpair --member x'}}]});
      assert.equal(held.problems[0]?.owner,'user');
      assert.match(held.status_bar.user??'',/nxbridge unpair --member x/);
      assert.doesNotMatch(held.status_bar.user??'',/会继续核对|自动接着/);
    }
  }
});

test('没有恢复事故的启动未确认状态给出当前成员的命令，不承诺自动恢复或断言未启动',()=>{
  const member={member_id:'c',name:'Claude',address:'claude',host:'claude',state:'offline',enabled:true} as const;
  for(const code of ['claude_start_pending','process_identity_unknown']){
    const status=projectStatus({room:{id:'r',paused:false},members:[{...member,launch_failure:{code}}]});
    assert.equal(status.problems[0]?.owner,'user');
    assert.match(status.status_bar.user??'',/nxbridge room leave --room r --member c/);
    assert.doesNotMatch(status.status_bar.user??'',/没有启动|会自动|claude agents|nxbridge doctor/);
  }
});

test('诊断保留未映射错误和桌面版本检查的具体原因',()=>{
  for(const code of ['launch_command_missing','trust_required','launch_probe_unavailable']){
    const message=`具体原因 ${code}：C:/Program Files/Claude/claude.exe --version 失败`;
    const verdict=buildDoctorVerdict({bridge:{peers:[{id:'c',host:'claude',name:'Claude',enabled:true,launchFailure:{code,message}}]}});
    assert.ok(verdict.issues.some(issue=>issue.code===code&&issue.zh.includes(message)),code);
  }
});

test('诊断区分自动回收、未提供回收动作、可用子进程模式和协调器空闲',()=>{
  const report={broker:{state:'offline'},bridge:{error:'no live service'},claudeBackground:{available:false,mode:'child',error:'native agents not available'},geminiInUse:false};
  assert.equal(buildDoctorVerdict(report).status,'ok');
  const retired={peerId:'p1',action:'nxbridge retire --member p1',exhausted:false};
  const verdict=buildDoctorVerdict({...report,retirements:[retired,{peerId:'p2',exhausted:true}],
    managedRuntimes:[{id:'r3',state:'failed',processState:'dead'}]});
  assert.ok(verdict.ok);
  assert.equal(verdict.issues.length,2);
  assert.ok(verdict.issues.every(item=>item.severity==='info'&&!item.command&&!item.step_zh));
  assert.doesNotMatch(verdict.issues.map(item=>item.zh).join('\n'),/retire|state=/);
  assert.match(verdict.issues[1]!.zh,/已退出/);
  const drift=buildDoctorVerdict({...report,runtime:{independent:true,buildId:'fixture-build',drift:['bad files'],activeDirectoryDrift:'bad files'}}).issues[0]!;
  assert.match(drift.step_zh??'',/node "<发布目录>\/nxbridge\.mjs" uninstall.*卸载全部成功后.*setup.*配置和消息记录都会保留/);
  assert.match(drift.step_zh??'',/同版本（fixture-build）/);
  assert.match(drift.step_zh??'',/另一个版本.*--from/);
  assert.doesNotMatch(drift.step_zh??'',/--purge/);
  assert.match(drift.step_en??'',/uninstall fully succeeds.*setup.*message history are kept/);
  assert.equal(drift.command,undefined);
  assert.equal(buildDoctorVerdict({...report,runtime:{independent:true,drift:['cache'],missingCacheFiles:['cache']}}).issues[0]?.command,'nxbridge update');
  assert.equal(buildDoctorVerdict({...report,geminiInUse:true}).unchecked[0]?.section,'gemini');
  const geminiInUse=doctorGeminiInUse(DEFAULT_CONFIG,undefined);
  assert.equal(geminiInUse,undefined);
  const unavailable=buildDoctorVerdict({...report,geminiInUse,compatibility:{hosts:{}}});
  assert.deepEqual(unavailable.unchecked.map(item=>item.section),['gemini']);
});
