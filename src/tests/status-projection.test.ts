import assert from 'node:assert/strict';
import test from 'node:test';
import {doctorGeminiInUse,doctorRoomRoster} from '../app/commands/doctor.js';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {providerStatusCause} from '../hosts/codex/codex-model-request.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {agyStatusText,providerPauseStatusText,roomMemberWindow} from '../integration/room-copy.js';
import {BridgeError} from '../shared/errors.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

test('未配对前台窗口也能看到持续的原生请求等待，不提示用户处理后台进程',()=>{
  const member={member_id:'x',name:'Codex',address:'codex',host:'codex',state:'busy',enabled:true,owner:'user'} as const;
  const issue={peerId:'x',code:'native_thread_unconfirmed',since:1000,
    human_message:'等待原生响应',model_message:'Waiting for confirmation'};
  const result=projectStatus({room:null,members:[member],integrationIssues:[issue]},301000);
  const problem=result.problems.find(value=>value.code===issue.code);
  assert.ok(problem);assert.equal(problem.owner,'auto');assert.equal(problem.quiet,false);
  assert.match(problem.zh,/等待原生响应/);assert.match(problem.en,/Waiting for confirmation/);
});

test('退订空窗核验满五分钟才提示，未证实的中断不能显示成已经中断',()=>{
  const member={member_id:'c',name:'小桥',address:'codex',host:'codex',state:'ready',enabled:true,
    codex_input_wait:{kind:'observation',since:1000,work:'message'}} as const;
  const problems=(elapsed:number)=>projectStatus({room:{id:'r',paused:false},members:[member]},1000+elapsed).problems;
  assert.equal(problems(299999).length,0);
  const pending=problems(300000).find(p=>p.code==='codex_interrupt_checking');
  assert.match(pending!.zh,/小桥.*正在自动核对.*消息先留着/);
  assert.match(pending!.en,/Checking whether.*Messages are kept/);
});

test('升级待办按登记时间静默五分钟，覆盖过时服务提示且只显示本房间提供的成员',()=>{
  const since=1000,members=[{member_id:'c',name:'Codex',address:'codex',host:'codex',state:'ready',enabled:true}] as const;
  const issue={peerId:'c',code:'hooks_refresh_pending',state:'service_upgrading',since};
  const project=(elapsed:number,waiting_for?:string)=>projectStatus({members,upgrade:{since,waiting_for},integrationIssues:[issue]},since+elapsed);
  assert.equal(project(299999).problems[0]?.quiet,true);
  const {problems}=project(300000,'Gemini');
  assert.equal(problems.length,1);assert.equal(problems[0]?.quiet,false);assert.equal(problems[0]?.owner,'auto');
  assert.ok(formatGlobalStatus({peers:[],problems}).includes(problems[0]!.zh));
  assert.doesNotMatch(formatGlobalStatus({peers:[],...project(299999)}),/正在升级/);
  assert.match(problems[0]!.zh,/等 Gemini 这一轮结束/);assert.match(problems[0]!.en,/Gemini's current turn/);
  const generic=project(310000).problems[0]!;
  assert.match(generic.zh,/其他会话/);assert.doesNotMatch(generic.zh+generic.en,/Gemini|nxbridge update/);
});

test('原后台迟到写入只折叠派生的恢复故障，独立窗口冲突与旧接管提示仍保留',()=>{
  const member={member_id:'c',name:'Claude',address:'claude',host:'claude',state:'ready',enabled:true,
    mod_reload_restart:{state:'conflict',since:1,quiet:false,status_text:{zh:'原后台又有写入',en:'Unexpected write'}}} as const;
  const rows=(incident_id:string,precondition='session_conflict')=>projectStatus({members:[
    {...member,recovery:{state:'blocked',incident_id,precondition}}]}).problems.map(p=>p.code).sort();
  assert.deepEqual(rows('recovery'),['takeover_wait']);
  assert.deepEqual(rows('conflict:c'),['session_conflict','takeover_wait']);
  assert.deepEqual(rows('legacy:c','legacy_takeover_unverified'),['legacy_takeover_unverified','takeover_wait']);
});

test('已到期的接管等待优先于尚未分类的用户诊断',()=>{
  const wait={reason:'missing',since:1,domain:'Linux'} as const;
  const member={member_id:'c',name:'Codex',address:'codex',host:'codex',state:'ready',enabled:true,takeover_wait:wait} as const;
  const {problems,status_bar}=projectStatus({members:[member],
    systemProblems:[{owner:'user',code:'other',zh:'其他提示',en:'Other issue'}]},300001);
  assert.deepEqual(problems.map(row=>row.code),['takeover_wait','other']);
  assert.ok(status_bar.user?.includes(problems[0]!.zh));
});

test('Codex 拒图提示仅在同轮图片已结算后说明暂停，收件窗口无法唤醒时保留安全步骤',()=>{
  const receiver={member_id:'c',host:'claude',name:'Claude',address:'claude',state:'ready',enabled:true} as const;
  const member={member_id:'x',name:'Codex',address:'codex',host:'codex',owner:'nxbridge',state:'ready',enabled:true,
    health:{state:'failed',lastProgressAt:1,error:'private',imageRejection:{status:415}}} as const;
  const matched={...member,sessionId:'s',takeover_ready:true,health:{...member.health,bridgeImagesPaused:true as const}};
  const native=projectStatus({members:[member]}).problems[0]!;
  assert.match(native.zh,/拒收了图片.*原 Codex 窗口/);
  assert.doesNotMatch(native.zh+native.en,/暂停|\/model|paused|private|nxbridge open|回退/);
  const blocked=projectStatus({members:[matched,receiver],blockedWakes:[{subjectId:'x',recipientId:'c',failed:true,reason:'policy'}]});
  assert.equal(blocked.problems.length,1);
  assert.match(blocked.status_bar.user!,/停止.*文字和图片引用.*没有自动撤回.*历史.*nxbridge open codex --member x.*\/model.*未能自动通知/);
  assert.match(blocked.problems[0]!.en,/nxbridge open codex --member x.*\/model.*Could not wake/);
  assert.doesNotMatch(blocked.status_bar.user!,/发一句话|private|纯文本模型/);
  for(const target of [{...matched,owner:'user' as const},{...matched,in_foreground:true}]){
    const view=projectStatus({members:[target]});
    assert.doesNotMatch(view.status_bar.user!,/nxbridge open/);
    assert.match(view.status_bar.user!,/原会话.*\/model/);
    assert.equal(view.status_bar.user!.split('/model').length,2);
  }
});

test('工具等待满五分钟显示预计结束时间，期限已过不继续预告，尚未结束不报死锁',()=>{
  const start=1000000,member={member_id:'x',name:'Codex',address:'codex',host:'codex',state:'busy',enabled:true,
    health:{state:'waitingTool',lastProgressAt:start,toolWait:{since:start,sleepUntil:start+3600000}}} as const;
  const problem=(after:number)=>projectStatus({members:[member]},start+after).problems[0]!;
  assert.equal(problem(299999).quiet,true);
  const row=problem(300000);
  assert.equal(row.quiet,false);assert.equal(row.owner,'auto');assert.match(row.zh,/预计.*期间新消息先存着，结束后送达/);
  assert.match(row.en,/1970-01-01T01:16:40Z/);
  assert.doesNotMatch(problem(3600000).zh,/预计|卡住/);
});

test('配对启动失败仅能重试经确认的后台，所有视图均不透出原始诊断',()=>{
  const member={member_id:'x',name:'Codex',address:'codex',host:'codex',state:'offline',enabled:true,
    launchFailure:{message:'入口不可用 token=sample-secret',at:123}} as const;
  const project=(kind:'pair'|'room',ready:boolean,code?:string)=>projectStatus({members:[{...member,
    launchFailure:{...member.launchFailure,code},
    ...(ready?{owner:'nxbridge' as const,sessionId:'s',takeover_ready:true}:{})}],room:{kind,id:'r',paused:false}}).problems;
  for(const kind of ['pair','room'] as const)for(const ready of [false,true])for(const code of ['launch_owner_unverified','spawn_failed','unknown_launch_result',undefined]){
    const problems=project(kind,ready,code);
    assert.equal(problems.length,1);
    const row=problems[0]!;
    assert.equal(row.owner,'user');
    assert.doesNotMatch(row.zh+row.en,/入口不可用|sample-secret/);
    assert.equal(row.zh.includes('nxbridge open codex --member x'),ready&&kind==='pair'&&code==='launch_owner_unverified');
  }
});

test('关闭成员时区分房间暂存和旧配对拒收新消息',()=>{
  const members=[{member_id:'x',name:'Codex',address:'codex',host:'codex',state:'offline',enabled:false}] as const;
  const room=projectStatus({members,room:{id:'r',paused:false}}).problems[0]!;
  assert.match(room.zh,/消息先保留，重新开启后继续送达.*nxbridge on codex --member x/);
  assert.match(room.en,/messages held until re-enabled/);
  const pair=projectStatus({members}).problems[0]!;
  assert.match(pair.zh,/不收新消息，关闭前收到的消息保留/);
  assert.match(pair.en,/new messages refused/);
});

test('Gemini 模型未知仅在持续五分钟后显示信息，不要求用户处理',()=>{
  const members=[{member_id:'g',name:'探路',address:'gemini',host:'agy',owner:'nxbridge',state:'ready',enabled:true,
    partner_profile:{status:'unknown',at:1,unknown_at:100}}] as const,room={id:'r',kind:'room' as const,paused:false};
  assert.deepEqual(projectStatus({room,members},300099).status_bar,{});
  const view=projectStatus({room,members},300100);
  assert.match(view.status_bar.info!,/消息照常收发/);
  assert.equal(view.status_bar.user,undefined);
  assert.match(view.problems[0]!.en,/Delivery continues/);
});

test('后台设置失败持续显示请求、实际设置与下一步，直到选择改变',t=>{
  const {store,broker,x,c}=fixture(t);
  const room={...store.pair(c.id,x.id),kind:'pair' as const};
  const peer=store.updatePeer(x.id,{owner:'nxbridge',model:'active',effort:'low'});
  broker.profiles.set(peer,{model:'chosen\nmodel',effort:'high'});
  broker.profiles.failed(peer,new BridgeError('-32602','token=private-value'));
  const profile=broker.profiles.view(peer),members=[{...peer,member_id:x.id,address:x.id,enabled:true,partner_profile:profile}];
  const current=projectStatus({room,members},profile.failed_at!);
  assert.match(current.status_bar.info!,/chosen model.*high.*拒绝.*active.*low.*消息照常收发/);
  assert.doesNotMatch(current.status_bar.info!,/private-value|\n/);
  const later=projectStatus({room,members},profile.failed_at!+86400000);
  assert.equal(later.status_bar.info,current.status_bar.info);
  assert.equal(later.problems[0]!.since,profile.failed_at);
  assert.deepEqual(broker.profiles.view(peer).failure_text,profile.failure_text);
});

for(const host of ['agy','codex','claude'] as const)test('全局状态排除已离开的旧后台，保留独立窗口和重新入房的成员：'+host,t=>{
  const {store,broker,x,c}=fixture(t);broker.enableRooms();
  const member=store.updatePeer(store.placeholder(host,x.cwd).id,{state:'ready',sessionId:'old-'+host});
  const room=store.rooms.create([x.id,c.id,member.id]);
  broker.profiles.set(member,{model:'missing'});
  broker.profiles.failed(member,new BridgeError('-32602','rejected'));
  const status=()=>broker.status() as any;
  const showsProfileFailure=(name:string)=>status().problems.some((p:any)=>p.member_id===member.id&&p.zh.includes(name));
  assert.equal(showsProfileFailure('missing'),true);
  store.rooms.leave(room.id,member.id,room.revision);
  const left=status(),saved=left.peers.find((p:any)=>p.id===member.id);
  assert.equal(saved.departed,true);assert.equal(saved.state,'unknown');
  assert.equal(left.problems.some((p:any)=>p.member_id===member.id),false);
  assert.equal(store.peer(member.id).state,'ready');

  store.updatePeer(member.id,{state:'offline'});
  const retired=status().peers.find((p:any)=>p.id===member.id);assert.equal(retired.state,'offline');assert.equal(retired.departed,true);
  store.updatePeer(member.id,{state:'ready'});
  const other=store.register(registration('codex','independent'));
  const next=store.rooms.create([other.id,member.id]);
  const rejoined=status();
  assert.equal(rejoined.peers.find((p:any)=>p.id===member.id).state,'ready');
  assert.equal(showsProfileFailure('missing'),false,'新房间不继承旧资格的设置失败');
  broker.profiles.set(member,{model:'new-choice'});
  broker.profiles.failed(member,new BridgeError('-32602','rejected'));
  assert.equal(showsProfileFailure('new-choice'),true);
  store.rooms.leave(next.id,other.id,next.revision);
  assert.equal(status().peers.find((p:any)=>p.id===other.id).departed,undefined);
});

test('旧版模型核验暂扣字段只作为信息，不投影成恢复故障或暂停消息',()=>{
  const self={id:'self',host:'claude',name:'Claude',state:'ready'},partner={id:'legacy',member_id:'legacy',address:'codex',host:'codex',name:'Codex',owner:'nxbridge',state:'ready',enabled:true,
    partner_profile:{status:'failed',delivery_held:true,at:1,requested:{model:'chosen'},effective:{model:'host-actual'},error:{message:'旧版模型差异'}}} as const;
  assert.deepEqual(projectStatus({members:[partner]}).problems,[]);
  const text=formatStatus({paired:true,self,partner,pending:0,questions:0});
  assert.match(text,/没能确认是否已换成.*消息照常收发/);assert.doesNotMatch(text,/新消息先不发|核对完之前|已持续/);
});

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
  const view=projectStatus({room,selfId:'c1',members,agy:agy('offline','agy_unavailable')},now);
  assert.match(view.status_bar.user??'',/等待原生审批.*另有/);
  assert.match(view.problems[0]!.en,/nxbridge open codex --member x1/);
  assert.match(view.problems[1]!.zh,/nxbridge room resume --room room-key/);
  assert.equal(view.problems.find(problem=>problem.member_id==='g1')?.owner,'user');
  assert.equal(view.status_bar.info,undefined);
  assert.equal(view.problems.find(problem=>problem.code==='managed_recovery')?.quiet,true);
  const active=projectStatus({room,members:[{...members[1]!,recovery:{...members[1]!.recovery,since:now}}]},now+300000);
  assert.match(active.status_bar.info??'',/正在等待自动恢复/);
  for(const [fact,owner] of [
    [agy('offline','agy_quota',now+60_000),'auto'],
    [agy('held','agy_recovery_resetting'),'auto'],
    [agy('held','agy_recovery_already_used'),'user'],
    [{...agy('held','agy_recovery_already_used'),retryIncidentId:'current',since:now-360000},'auto'],
    [agy('waiting_user'),undefined],
  ] as const)assert.equal(projectStatus({room,members,agy:fact},now).problems.find(problem=>problem.member_id==='g1')?.owner,owner);
  const recovery=projectStatus({room:{...room,paused:false},members:[{
    ...members[0]!,recovery:{state:'unknown',user_step:'运行 nxbridge status 核对上次启动结果；确认前不要再次启动。退出等待：nxbridge room leave --room room-key --member c1'},
  }]},now).problems[0]!;
  assert.doesNotMatch(recovery.zh,/nxbridge status/);
  assert.match(recovery.zh,/nxbridge room leave --room room-key --member c1/);
});

test('Gemini 已收到重连请求后自动等待旧进程核验，五分钟内静默，不再要求用户处理',()=>{
  const since=1000,members=[{member_id:'g',name:'Gemini',address:'gemini',host:'agy',state:'offline',enabled:true}] as const;
  for(const code of ['agy_previous_unresolved','agy_recovery_close_unverified']){
    const project=(elapsed:number,rearmPending?:true)=>{
      const now=since+elapsed,agy={memberId:'g',membershipId:'member',state:'held' as const,code,since,rearmPending};
      return projectStatus({members,agy:{...agy,status_text:agyStatusText({...agy,now})}},now);
    };
    assert.equal(project(0).problems[0]?.owner,'user');
    const pending=project(299999,true);
    assert.equal(pending.problems[0]?.owner,'auto');
    assert.equal(pending.problems[0]?.quiet,true);
    assert.equal(pending.status_bar.user,undefined);
    assert.equal(project(300000,true).problems[0]?.quiet,false);
  }
});

test('房间续接修复保留操作元数据，原生审批优先，暂停时仍列出修复提示',()=>{
  const room={id:'room',paused:true},self={member_id:'self',name:'Claude',address:'claude',host:'claude',state:'ready',enabled:true} as const;
  const continuation={member_id:self.member_id,owner:'user' as const,code:'continuation_pair_conflict',
    repair_command:'nxbridge pair --claude self --codex original --replace',zh:'请换回原搭档。',en:'Switch to the original partner.'};
  const status=projectStatus({room,selfId:self.member_id,members:[self],continuation});
  assert.equal(status.problems[0]?.code,'room_paused');
  assert.deepEqual(status.problems[1],continuation);
  assert.match(status.status_bar.user??'',/暂停/);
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

test('成员主动关闭后显示重新开启的命令，交给用户决定',()=>{
  const status=projectStatus({members:[{member_id:'x',name:'Codex',address:'codex',host:'codex',state:'ready',enabled:false}]});
  assert.equal(status.status_bar.info,undefined);
  assert.equal(status.problems[0]?.owner,'user');
  assert.match(status.status_bar.user??'',/nxbridge on codex --member x/);
});

test('刷新预检被损坏的重启档案阻止时，退出选项立即出现在用户状态栏',()=>{
  const member={member_id:'x',name:'Codex',address:'codex',host:'codex',owner:'nxbridge',state:'ready',enabled:true} as const;
  const issue={peerId:'x',code:'hooks_refresh_pending',state:'blocked',refresh_wait:'profile',error_code:'restart_profile_unverified',
    exit_scope:'pair',exit_command:'nxbridge unpair --member x'} as const;
  const {problems,status_bar}=projectStatus({members:[member],integrationIssues:[issue]});
  assert.equal(problems[0]?.owner,'user');
  assert.match(status_bar.user??'',/设置文件无法读取.*nxbridge unpair --member x/);
  assert.match(problems[0]!.en,/Cannot read.*on user request, run nxbridge unpair --member x/);
  assert.equal(status_bar.info,undefined);
});

test('重启暂停只复用已核验的处理命令，不把退出等待写成继续恢复',()=>{
  const member={member_id:'x',name:'Codex',address:'codex',host:'codex',owner:'nxbridge',state:'paused',enabled:true,
    pause_reason:'restart_incomplete',pause_detail:{code:'service_tier_mismatch',saved:'priority',live:'default'}} as const;
  const unknown=projectStatus({members:[member]});
  assert.equal(unknown.status_bar.info,undefined);
  assert.match(unknown.status_bar.user??'',/priority.*default/);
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
  assert.deepEqual(status.problems,[{member_id:'x',owner:'user',code:'restart_incomplete',...exit}]);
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

test('自动刷新等待工作进程退出，满五分钟才提示且无需用户重启',()=>{
  const since=1000000,member={member_id:'x',name:'Codex',address:'x',host:'codex',enabled:true,state:'ready',owner:'nxbridge'} as const;
  const issue={peerId:'x',owner:'nxbridge',code:'hooks_refresh_pending',state:'blocked',error_code:'runtime_workload_active',blocker:{pid:1234},since};
  const bar=(elapsed:number)=>projectStatus({members:[member],integrationIssues:[issue]},since+elapsed).status_bar;
  assert.doesNotMatch(bar(299999).info??'',/1234/);
  assert.equal(bar(300000).user,undefined);
  assert.match(bar(300000).info!,/进程 1234 .*退出.*自己重试/);
});

test('读大会话记录的刷新等待是自动行：前 5 分钟不显示，之后写明已持续多久、不用操作',()=>{
  const now=3_600_000,member={member_id:'x',name:'Codex',address:'x',host:'codex',enabled:true,state:'ready',owner:'nxbridge'} as const;
  const issue=(since:number)=>({peerId:'x',owner:'nxbridge',code:'hooks_refresh_pending',state:'waiting_idle',refresh_wait:'history_scan',since});
  const early=projectStatus({members:[member],integrationIssues:[issue(now-60_000)]},now);
  assert.equal(early.status_bar.user,undefined);assert.doesNotMatch(early.status_bar.info??'',/会话记录/);
  const late=projectStatus({members:[member],integrationIssues:[issue(now-20*60_000)]},now);
  assert.equal(late.status_bar.user,undefined);
  assert.match(late.status_bar.info!,/正在分批读取核对，读完后会自动更新插件，不用操作/);
});

test('未配对 Codex 的全局状态也按执行原因和静默时间显示刷新等待',()=>{
  const now=600010,member={member_id:'x',name:'Codex',address:'x',host:'codex',enabled:true,state:'busy',owner:'nxbridge'} as const;
  const issue={peerId:'x',code:'hooks_refresh_pending',state:'blocked',refresh_wait:'children',since:1};
  const show=(health?:Parameters<typeof projectStatus>[0]['members'][number]['health'],since=1)=>{
    const integrationIssues=[{...issue,since}];
    const projection=projectStatus({members:[{...member,health}],integrationIssues},now);
    return formatGlobalStatus({peers:[{...member,id:'x',kind:'fork'}],capabilities:{integrationIssues},...projection});
  };
  assert.doesNotMatch(show(undefined,now-1),/子代理的结果/);
  assert.match(show(),/子代理的结果/);
  for(const [state,match] of [['networkRetrying',/正在自动重连/],['silent',/没有新进展/],['failed',/无法恢复/]] as const){
    const text=show({state,lastProgressAt:10,error:'unexpected status 503: 无法恢复',retry:{since:1,message:'网络异常'}});
    assert.match(text,match);
    assert.doesNotMatch(text,/子代理的结果/);
  }
});

test('后台 Codex 失败时，状态、Mod 和诊断只显示服务原因，刷新记录和错误码仍可查',async t=>{
  const {store,broker,c,x}=fixture(t);
  store.pair(c.id,x.id);
  store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const endpoint=store.endpoint(c.id)!,revision='status-test';
  store.saveEndpoint({...endpoint,modRevision:revision});
  const binding=store.bindings.current(c.id)!;
  const actor={host:c.host,sessionId:c.sessionId!,memberId:c.id,callId:'status',binding:{key:binding.key,epoch:binding.epoch}};
  const issue={scope:'runtime',peerId:x.id,owner:'nxbridge',code:'hooks_refresh_pending',state:'blocked',refresh_wait:'children',
    error_code:'delivery_unsettled',since:Date.now()-600000};
  t.mock.method((broker as any).codexHooks,'runtimeIssues',()=>[issue]);
  const address=store.endpoint(x.id)!.address,threadId=x.sessionId!;
  const message='unexpected status 503 Service Unavailable: 加密历史无法安全重建 (cch_session_id: private-id), url: https://private-api';
  const completed=(id:string,status:string,error?:object)=>broker.health.observe(address,{method:'turn/completed',params:{threadId,turn:{id,status,error}}});
  completed('failed','failed',{message});
  const status=broker.status(actor) as any,global=broker.status() as any;
  const mod=await (broker as any).modRead(actor,'status',{sessionId:c.sessionId,native:{pid:endpoint.pid,procStart:endpoint.procStart},revision},endpoint.epoch);
  const expected='模型服务返回 503：加密历史无法安全重建';
  assert.match(status.status_bar.info,new RegExp(expected));
  assert.deepEqual(mod.status_bar,status.status_bar);
  assert.deepEqual(global.capabilities.integrationIssues.find((row:any)=>row.code===issue.code),issue);
  const verdict=buildDoctorVerdict({bridge:global});
  for(const text of [formatStatus(status),formatGlobalStatus(global),JSON.stringify(verdict.issues)]){
    assert.ok(text.includes(expected),text);
    assert.doesNotMatch(text,/自动更新插件|子代理的结果|暂时不可用/);
  }
  assert.doesNotMatch(JSON.stringify([status,mod,global]),/private-id|private-api/);
  broker.health.observe(address,{method:'turn/started',params:{threadId,turnId:'next'}});
  completed('next','completed');
  assert.match(formatStatus(broker.status(actor)),/子代理的结果/);
});

test('只略过同一成员的自动刷新，保留登录、额度、唤醒阻塞和需确认的刷新操作',()=>{
  const now=600000,member={member_id:'x',name:'Codex',address:'x',host:'codex',enabled:true,state:'ready',owner:'nxbridge'} as const;
  const health={state:'failed',error:'unexpected status 503: 无法读取历史',lastProgressAt:now} as const;
  const issue={peerId:'x',code:'hooks_refresh_pending',state:'blocked',refresh_wait:'queue',since:1};
  const peer={...member,member_id:'y',address:'y',name:'Y'};
  const refresh=[issue,{...issue,peerId:'y'}];
  const failed=projectStatus({members:[{...member,health},peer],integrationIssues:refresh},now);
  assert.deepEqual(failed.problems.map(p=>p.member_id),['x','y']);
  assert.match(failed.status_bar.info!,/模型服务返回 503/);
  const waiting=projectStatus({members:[{...member,health:{...health,loginRejection:401}},peer],integrationIssues:refresh},now);
  assert.match(waiting.status_bar.user!,/codex login/);
  assert.deepEqual(waiting.problems.map(p=>p.member_id),['x','y']);
  const paused=projectStatus({members:[{...member,provider_pause:{kind:'quota',scope:'account',heldCount:1,resumeAt:now+600000}}],
    integrationIssues:[issue]},now);
  assert.equal(paused.problems.length,1);assert.match(paused.status_bar.info!,/额度/);
  const blocked=projectStatus({members:[member,peer],integrationIssues:[issue],
    blockedWakes:[{subjectId:'x',recipientId:'y',failed:true,reason:'connection'}]},now);
  assert.equal(blocked.problems.length,1);assert.match(blocked.status_bar.user!,/没能自动叫醒/);
  for(const action of [{state:'held',retry_command:'nxbridge open codex --member x'}, {refresh_wait:'profile'},
    {refresh_wait:'disabled'},{refresh_wait:'cache_missing'},{state:'bootstrap_required'},{state:'service_outdated'},
    {unconfirmed:{token:'offer',messages:1,continuation:false,wake:false}}]){
    const view=projectStatus({members:[{...member,health}],integrationIssues:[{...issue,refresh_wait:undefined,...action}]},now);
    assert.deepEqual(view.problems.map(p=>p.owner),['user','auto']);
    assert.match(view.status_bar.info!,/模型服务返回 503/);
    if('retry_command'in action)assert.match(view.status_bar.user!,/nxbridge open codex --member x/);
  }
});

test('显式设置阻止 root 后台时，启动和恢复都显示可移除的环境设置',()=>{
  const code='claude_bypass_root_env';
  for(const recovery of [undefined,{state:'blocked',precondition:code,next_at:Number.MAX_SAFE_INTEGER}]){
    const member={member_id:'c',name:'Claude',address:'claude',host:'claude',state:'offline',enabled:true,
      launch_failure:{code},recovery} as const;
    const {problems}=projectStatus({room:{id:'r',paused:false},members:[member]});
    assert.equal(problems.length,1);
    assert.match(problems[0]!.zh,/IS_SANDBOX=1.*去掉这个设置.*原消息已保留/);
    assert.match(problems[0]!.en,/IS_SANDBOX=1.*remove that setting/);
  }
});

test('Claude 的 root 启动限制只显示一行，给出普通用户和已有交互窗口两种选择',()=>{
  const code='claude_bypass_root_unsupported';
  for(const recovery of [undefined,{state:'blocked',precondition:code,next_at:Number.MAX_SAFE_INTEGER}]){
    const member={member_id:'c',name:'Claude',address:'claude',host:'claude',state:'offline',enabled:true,
      launch_failure:{code},recovery} as const;
    const status=projectStatus({room:{id:'r',paused:false},members:[member]});
    assert.equal(status.problems.length,1);assert.equal(status.problems[0]?.owner,'user');
    assert.match(status.problems[0]!.zh,/root.*无人审批.*启用 nxbridge 的 Claude 窗口.*组队.*加成员.*普通 Linux 用户.*消息已保留/);
    assert.match(status.problems[0]!.en,/root.*interactive Claude window.*regular Linux user/);
    assert.doesNotMatch(status.problems[0]!.zh,/IS_SANDBOX|room resume|nxbridge open|重发|暂时没有启动成功/);
  }
});

test('Claude 房间只显示核实过的权限来源或配置目录，旧记录仍提供可执行步骤',()=>{
  const member={member_id:'c',name:'Claude',address:'claude',host:'claude',state:'offline',enabled:true} as const;
  const line=(code:string,claude?:{configHome?:string;policySource?:'local'})=>projectStatus({
    room:{id:'room',paused:false},members:[{...member,launch_failure:{code,claude}}]}).problems[0]!.zh;
  assert.match(line('claude_bypass_consent_required',{configHome:'/selected'}),/selected.*claude --dangerously-skip-permissions.*自动继续/);
  assert.match(line('claude_bypass_consent_required'),/Claude 配置.*claude --dangerously-skip-permissions/);
  assert.match(line('claude_bypass_disabled',{policySource:'local'}),/项目本地设置/);
  const failure={code:'claude_bypass_disabled',claude:{policySource:'user',policyFile:'/selected/settings.json'}} as const;
  const denied=projectStatus({members:[{...member,launch_failure:failure}]}).problems[0]!;
  assert.match(denied.zh,/用户设置.*selected\/settings.json/);
  const inbound=projectStatus({members:[{...member,launchFailure:{code:'claude_inbound_restricted',
    claude:{inbound:{source:'policy',policy:'hold'}}}}]}).problems[0]!;
  assert.match(inbound.zh,/管理员.*crossSessionInbound=hold/);
  assert.match(inbound.en,/source policy.*Only the administrator/);
});

test('组队核验只展示当前预约复核时间，自动等待满五分钟才显示给用户',()=>{
  const now=Date.now(),member={member_id:'c',name:'Claude',address:'claude',host:'claude',state:'offline',enabled:true} as const;
  for(const code of ['claude_policy_unverified','session_unverified']){
    const view=(since:number,next_at?:number)=>projectStatus({members:[{...member,launch_work:true,launch_failure:{code,at:since,next_at}}]},now);
    const early=view(now-299_999,now+60_000);
    assert.equal(early.problems[0]?.owner,'auto');assert.equal(early.problems[0]?.quiet,true);
    assert.match(early.problems[0]!.en,/Next eligible check/);
    const later=view(now-300_000);
    assert.equal(later.problems[0]?.quiet,false);
    assert.doesNotMatch(later.problems[0]!.en,/Next eligible check|nxbridge status|room resume/);
  }
});

test('恢复行接管启动故障的步骤，状态和诊断只显示同一处处理方式',()=>{
  const member={member_id:'c',name:'Claude',address:'claude',host:'claude',state:'unknown',enabled:true,
    launch_failure:{code:'claude_release_unresolved'},recovery:{state:'blocked',precondition:'claude_release_unresolved',
      user_step:'运行 nxbridge room leave --room r --member c，之后再加一个新的 Claude 成员。'}} as const;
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
    const project=(since?:number)=>projectStatus({members:[{...member,recovery:{state:'blocked',precondition:code,next_at:Date.now()+30000,
      since,user_step:'nxbridge 会继续核对，确认后自动接着原会话，消息都在。'}}]});
    assert.equal(project().problems[0]?.quiet,true);
    const active=project(Date.now()-300000);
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

test('真实协调器静默保留未结算回收，只在自动停止耗尽后提供可选命令',async t=>{
  const {broker,store,c}=fixture(t);
  const old=store.placeholder('claude',broker.home),retry=store.placeholder('codex',broker.home);
  const pending={
    [old.id]:{attempts:3,nextAt:Number.MAX_SAFE_INTEGER,code:'claude_release_pending',error:'启动结果尚未确认'},
    [retry.id]:{attempts:1,nextAt:Date.now()+30000},
  };
  store.setSetting('processRetirements',pending);
  const status=await broker.dispatch('status',{}) as any;
  const problems=status.problems.filter((row:any)=>row.code==='retirements');
  assert.equal(problems.length,2);
  assert.ok(problems.every((row:any)=>row.owner==='auto'&&row.quiet&&!row.zh.includes('nxbridge retire')));
  assert.doesNotMatch(JSON.stringify(status.status_bar)+formatGlobalStatus(status),/后台回收|nxbridge retire/);
  const details=status.capabilities.retirements,command='nxbridge retire --member '+old.id;
  assert.equal(details.find((row:any)=>row.peerId===old.id).action,command);
  assert.equal(details.find((row:any)=>row.peerId===retry.id).action,undefined);
  assert.deepEqual(store.setting('processRetirements'),pending);
  const model=modelStatus({self:c,problems,retirements:details.map((row:any)=>({...row,action:'nxbridge retire --member '+row.peerId}))});
  assert.deepEqual(model.problems,[]);
  assert.deepEqual(model.retirements,[{member_id:old.id,exhausted:true,retire_command:command},{member_id:retry.id,exhausted:false}]);


  const bridge={problems:problems.map((row:any)=>({...row,owner:'user',quiet:false}))};
  const verdict=buildDoctorVerdict({bridge,retirements:details,processes:{native:[{peerId:old.id,phase:'intent'}]}});
  assert.equal(verdict.issues.length,1);
  assert.equal(verdict.issues[0]!.severity,'info');assert.equal(verdict.issues[0]!.command,command);
  assert.match(verdict.issues[0]!.zh,/启动结果仍待确认/);
});

test('诊断按实际进程状态区分回收风险，保留替换提示和独立的原生预约',()=>{
  const row=(peerId:string,state:string)=>({peerId,state,exhausted:true,action:'nxbridge retire --member '+peerId});
  const report=buildDoctorVerdict({
    bridge:{problems:[{member_id:'stage',code:'claude_replacement_retirement',owner:'auto',zh:'仍在核实更换。',en:'Checking replacement.'}]},
    retirements:[row('gone','dead'),{...row('running','alive'),processes:[{pid:41,state:'dead'},{pid:42,state:'alive'}]},
      row('unverified','unknown'),{...row('stage','unknown'),replacement:true}],
    processes:{native:[{peerId:'other',phase:'intent'}]},
  });
  assert.deepEqual(report.issues.map(issue=>[issue.code,issue.severity]),[
    ['member_problem','info'],['retirement_pending','info'],['retirement_pending','warning'],['retirement_pending','warning'],['native_launch_intent','warning'],
  ]);
  assert.match(report.issues[1]!.zh,/均已退出/);assert.match(report.issues[2]!.zh,/（PID 42）/);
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

test('恢复打开的 Codex 会话不是所选的那个：立刻提示按新成员接入，按配对、房间、历史说明原会话怎么处理',()=>{
  const now=Date.parse('2026-12-18T10:00:00Z');
  const member={member_id:'b',name:'Codex',address:'codex',host:'codex',state:'busy',enabled:true,owner:'user'} as const;
  const rows=(kind:'pair'|'room'|'past')=>projectStatus({members:[{...member,codex_resume_mismatch:{kind,at:now-1000}}]},now).problems.filter(p=>p.code==='codex_resume_mismatch');
  for(const kind of ['pair','room','past'] as const){
    const [row]=rows(kind);assert.ok(row);assert.equal(row.owner,'user');assert.ok(!row.quiet,'shown at once');
    assert.match(row.zh,/^这个 Codex 窗口打开的会话和你选择的不同，nxbridge 将两者作为独立成员处理/);assert.doesNotMatch(row.en,/\p{Script=Han}/u);
  }
  assert.match(rows('pair')[0]!.zh,/配对已归档，发给它的消息先保留着/);
  assert.match(rows('room')[0]!.zh,/已离开房间，还没发给原会话的消息已取消；房间里之前的记录还在，但这个窗口看不到/);
  assert.match(rows('past')[0]!.zh,/以前的记录仍归原会话/);
  assert.equal(projectStatus({members:[member]},now).problems.filter(p=>p.code==='codex_resume_mismatch').length,0);
});

test('Codex 轮次恢复：五分钟内不显示，之后按状态说明 nxbridge 在做什么，子代理单独点明',()=>{
  const now=Date.parse('2026-12-18T10:00:00Z');
  const member={member_id:'root',name:'Codex',address:'codex',host:'codex',state:'busy',enabled:true,owner:'nxbridge'} as const;
  const turn=(state:string,extra:object={})=>({thread_id:'t',turn_id:'u',peer_id:'child',kind:'subagent',since:now-60_000,state,...extra}) as never;
  const quiet=projectStatus({members:[{...member,codex_turn_recovery:[turn('observing')]}]},now).problems.filter(p=>p.code==='codex_turn_recovery');
  assert.ok(quiet.every(p=>p.quiet),'auto rows stay quiet under five minutes');
  const rows=(state:string,extra:object={})=>projectStatus({members:[{...member,codex_turn_recovery:[turn(state,{since:now-600_000,...extra})]}]},now)
    .problems.filter(p=>p.code==='codex_turn_recovery'&&!p.quiet);
  assert.match(rows('observing')[0]!.zh,/^子代理的这一轮在反复重试模型请求.*自动打断并在原处接着做/);
  assert.equal(rows('observing')[0]!.owner,'auto');
  assert.match(rows('native_retry')[0]!.zh,/先让 Codex 自己继续重试，服务恢复后会自动接上/);
  assert.match(rows('confirming')[0]!.zh,/已经打断它，正在确认它停下，然后在原处接着做/);
  assert.match(rows('resuming')[0]!.zh,/已经打断，nxbridge 正在原处提交接着做的请求/);
  assert.match(rows('backoff',{resume_at:now+120_000})[0]!.zh,/接着做时模型服务暂时出错，或接着做的请求确认没有送达，nxbridge 约 2 分钟后会在原处再试/);
  assert.ok(rows('backoff',{resume_at:now+120_000})[0]!.en.includes("continuation hit a temporary provider error or wasn't sent; nxbridge retries in place"));
  assert.match(rows('uncertain')[0]!.zh,/不会重复操作/);
  assert.match(rows('blocked',{reason:'lease_invalid'})[0]!.en,/can't verify or control the subagent turn \(lease_invalid\); rechecking/);
  assert.doesNotMatch(rows('blocked',{reason:'lease_invalid'})[0]!.zh,/lease_invalid/);
});
