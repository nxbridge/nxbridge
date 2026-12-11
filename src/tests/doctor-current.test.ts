import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { codexInitializeResult, registration } from './support/registration.js';
import { fixture } from './support/broker-fixture.js';
import { temporary } from './support/temporary.js';
import { diagnose, diagnoseCodexCapabilities, diagnoseCurrent, probeDoctorBroker } from '../app/commands/doctor.js';
import { listenBroker } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import { agentCommand } from '../app/commands/agent-command.js';
import { pairIssues, type PairObservation } from '../broker/pairing/pair-anomalies.js';
import { loadConfig } from '../config/load.js';

test('完整 Codex 能力诊断用只读 CLI 清单，保留禁用状态且不请求会刷缓存的 plugin/list',async t=>{
  const home=temporary(t),configHome=temporary(t),script=path.join(home,'doctor-control.mjs'),calls=path.join(home,'calls.jsonl');await ensureHome(home);
  writeFileSync(script,`
import {appendFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const record=value=>appendFileSync(${JSON.stringify(calls)},JSON.stringify(value)+'\\n','utf8');
const args=process.argv.slice(2);record({args});
if(args[0]==='plugin'){
  console.log(JSON.stringify([{id:'nxbridge@nxbridge-local',version:'0.1.0',installPath:'old-cache',installed:true,enabled:false},{id:'other',name:'SECRET'}]));
}else{
  createInterface({input:process.stdin}).on('line',line=>{
    const message=JSON.parse(line);record({method:message.method});if(!message.id)return;
    const result=message.method==='initialize'?${JSON.stringify(codexInitializeResult)}
      :message.method==='config/read'?{config:{features:{code_mode:true}}}
      :message.method==='configRequirements/read'?{requirements:{featureRequirements:{non_prefixed_mcp_tool_names:true}}}
      :message.method==='hooks/list'?{data:[{hooks:[{pluginId:'nxbridge@nxbridge-local',eventName:'stop',enabled:true,trustStatus:'trusted'}]}]}
      :message.method==='mcpServerStatus/list'?{data:[{name:'claude',tools:{send_message:{}},authStatus:'unsupported'}]}
      :{};
    console.log(JSON.stringify({id:message.id,result}));
  });
}
`,'utf8');
  const result:any=await diagnoseCodexCapabilities({...loadConfig(home),codexBinary:script,codexHome:configHome},home,configHome);
  assert.deepEqual(result.plugin,[{name:'nxbridge',version:'0.1.0',installPath:'old-cache',installed:true,enabled:false,disabledReason:undefined}]);
  assert.equal(result.namespaces.codeMode,true);assert.deepEqual(result.mcp,[{name:'claude',tools:['send_message'],authStatus:'unsupported'}]);
  assert.deepEqual(result.errors,{});assert.match(result.reception,/已信任/);assert.doesNotMatch(JSON.stringify(result),/SECRET/);
  const recorded=readFileSync(calls,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(recorded.some(call=>JSON.stringify(call.args)===JSON.stringify(['plugin','list','--json','--marketplace','nxbridge-local'])));
  assert.equal(recorded.some(call=>call.method==='plugin/list'),false);
});

test('当前诊断兼容原生窗口与托管 App Server，仅输出本配对事实而非消息或其他会话',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),otherC=f.store.register(registration('claude','OTHER_SECRET_C')),otherX=f.store.register(registration('codex','OTHER_SECRET_X',{endpoint:{...f.store.endpoint(f.x.id)!,address:'other',epoch:'other',pid:303}}));f.store.pair(otherC.id,otherX.id);
  f.store.accept(pair,f.c,'MESSAGE_SECRET_BODY','task');
  const binding=f.store.bindings.activate({host:'claude',configHome:path.resolve('/caller'),pid:202,procStart:'generation'},f.c.id,'c','verified');
  const before=f.store.events().length,result:any=await f.broker.dispatch('doctor.current',{native:{host:'claude',pid:binding.pid,procStart:binding.procStart}});
  assert.equal(result.status.pair_id,pair.id);assert.equal(result.status.partner.session_id,'x');assert.doesNotMatch(JSON.stringify(result),/OTHER_SECRET|MESSAGE_SECRET/);assert.equal(f.store.events().length,before);
  const endpoint=f.store.endpoint(f.x.id)!;f.store.saveEndpoint({...endpoint,native:{pid:404,procStart:'managed'}});
  assert.equal((await f.broker.dispatch('doctor.current',{native:{host:'codex',pid:404,procStart:'managed'}}) as any).status.self.member_id,f.x.id);
  for(const input of [{},{peer_id:otherX.id},{native:{host:'claude',pid:202,procStart:'stale'}}])await assert.rejects(f.broker.dispatch('doctor.current',input),{code:'diagnostic_context_required'});
});

test('只读诊断仅向本配对配置查询原生 hooks，不写信任、不创建轮次',async t=>{
  const home=temporary(t),configHome=temporary(t),script=path.join(home,'diagnostic-control.mjs');await ensureHome(home);
  writeFileSync(script,"import{createInterface}from'node:readline';createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id)console.log(JSON.stringify({id:m.id,result:m.method==='initialize'?"+JSON.stringify(codexInitializeResult)+":m.method==='hooks/list'?{data:[{hooks:[{pluginId:'nxbridge@nxbridge-local',eventName:'userPromptSubmit',enabled:true,trustStatus:'trusted'},{pluginId:'other',eventName:'SECRET'}]}]}:{}}));});",'utf8');
  writeFileSync(path.join(home,'config.json'),JSON.stringify({codexBinary:script}),'utf8');
  const retryAt=Date.parse('2026-12-07T08:00:00.982Z');
  const server=await listenBroker(home,async method=>{if(method==='ping')return{runtime:{buildId:'test'},degraded:[{stage:'retry:internal',count:1,retryAt},{stage:'paused',count:2,retryAt:0}]};if(method==='shutdown')return{stopped:true};assert.equal(method,'doctor.current');return{status:{paired:true,pair_id:'only-pair'},codex:{cwd:configHome,configHome}};});t.after(()=>server.close());
  const result:any=await diagnoseCurrent({native:{host:'claude',pid:1,procStart:'verified'}},home);
  assert.equal(result.status.pair_id,'only-pair');assert.deepEqual(result.hooks,[{event:'userPromptSubmit',enabled:true,trust:'trusted'}]);assert.doesNotMatch(JSON.stringify(result),/SECRET/);
  assert.deepEqual(result.degraded,[{stage:'retry',count:1,retryAt:'2026-12-07T08:00:00Z'},{stage:'paused',count:2,retryAt:0}]);
});

test('可自行处理的异常给出准确 Bash 命令与边界；信任和用户窗口不指向自动重启',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),base:PairObservation={pair,peer:{...f.x,owner:'nxbridge'},endpoint:f.store.endpoint(f.x.id),now:2000000,messages:[],transitioning:false,questionPending:false,integration:{scope:'test',since:1000000,turnsWithoutHook:0},version:'0.1.1',home:path.resolve("/AI's home")};
  const diagnostic=agentCommand(['doctor','--current'],base.home);assert.match(diagnostic,/AI'"'"'s home/);assert.match(diagnostic,/'doctor' '--current'$/);
  for(const integration of [{hookError:'failed'},{turnsWithoutHook:2},{wakeQueueError:'unreadable'}])assert.ok(pairIssues({...base,integration:{...base.integration,...integration}}).some(issue=>issue.message.includes(diagnostic)));
  const managed=pairIssues({...base,replyContractActive:false}).find(issue=>issue.kind==='contract_inactive')!;assert.match(managed.message,/'restart' 'codex' '--partner'/);assert.match(managed.message,/no polling/);
  const user=pairIssues({...base,peer:{...f.x,owner:'user'},replyContractActive:false}).find(issue=>issue.kind==='contract_inactive')!;assert.doesNotMatch(user.message,/--partner/);assert.match(user.message,/tell user/);
});

test('Phase 3: doctor --current 覆盖多 Codex 房间且不运行旧协调器扫描，verdict 诚实标注未能检查与插件缓存滞后',async t=>{
  const {buildDoctorVerdict,buildRepairVerdict,VERDICT_TEXT_TABLE}=await import('../app/commands/doctor-verdict.js');
  const {formatBrokerProgressLine,formatDoctorOutput,formatRepairOutput,formatSetupOutput,formatUninstallOutput}=await import('../app/cli-output.js');


  const f=fixture(t);
  const cRoom=f.store.register(registration('claude','c-room',{cwd:path.resolve('/proj')}));
  const x1=f.store.register(registration('codex','x-room-1',{cwd:path.resolve('/proj'),endpoint:{...f.store.endpoint(f.x.id)!,address:'ws://1',epoch:'e1',configHome:path.resolve('/codex-home-1')}}));
  const x2=f.store.register(registration('codex','x-room-2',{cwd:path.resolve('/proj'),endpoint:{...f.store.endpoint(f.x.id)!,address:'ws://2',epoch:'e2',configHome:path.resolve('/codex-home-2')}}));
  f.store.rooms.create([cRoom.id,x1.id,x2.id]);
  f.broker.enableRooms();
  const binding=f.store.bindings.activate({host:'claude',configHome:path.resolve('/c-home'),pid:777,procStart:'gen-777'},cRoom.id,'c-room','verified');
  const ctx:any=await f.broker.dispatch('doctor.current',{native:{host:'claude',pid:binding.pid,procStart:binding.procStart}});
  assert.equal(ctx.codexTargets?.length,2);
  assert.equal(ctx.codex.configHome,path.resolve('/codex-home-1'));


  const partial=buildDoctorVerdict({
    installation:{recorded:true,disabled:false,managedFiles:[]},
    runtime:{independent:true,buildId:'0.1.2-test',drift:[]},
    broker:{state:'serving',serving:{pid:1234}},
    compatibility:{platform:{platform:'win32',accepted:true},hosts:{codex:{status:'tested'},claude:{status:'tested'}}},
    localIpc:{tokenPresent:true},
  });
  assert.equal(partial.status,'partial');
  assert.ok(partial.unchecked.some(u=>u.section==='gemini'));
  const partialText=formatDoctorOutput({verdict:partial,runtime:{buildId:'0.1.2-test'},broker:{state:'serving',serving:{pid:1234}}});
  assert.match(partialText,/已检查项正常，另有 1 项未能检查/);
  assert.match(partialText,/Gemini/);
  assert.match(partialText,/nxbridge doctor --json/);


  const broken=buildDoctorVerdict({
    claudePlugin:{error:'claude CLI timeout'},
    pluginCaches:[{host:'claude',cacheVersion:'0.1.2-new',nativeVersionAtUpdate:'0.1.2-old',nativeInventoryLag:true,notice:'宿主尚未刷新'}],
    broker:{state:'conflict',lock:{state:'held',owner:{pid:999}},legacy:{verified:[{pid:888}],unverified:[]}},
    launches:{
      selections:{codex:{error:'codex binary missing'},claude:{executable:'/usr/bin/claude'}},
      claudeAutonomy:{accepted:false,config_home:'/c-home',code:'claude_bypass_consent_required',message:'后台 Claude 的无人审批模式需要先完成一次原生声明。'},
    },
    compatibility:{platform:{platform:'win32',accepted:true},hosts:{claude:{status:'unavailable'}}},
    claudeVersion:{error:'spawn /usr/bin/claude ENOENT'},
    codexHooks:[
      {configHome:'/codex-home-1',hooks:[{event:'stop',enabled:true,trust:'trusted'}]},
      {configHome:'/codex-home-2',hooks:[{event:'stop',enabled:true,trust:'untrusted'}]},
    ],
  });
  assert.equal(broken.status,'issues');
  assert.ok(broken.unchecked.some(u=>u.section==='claudePlugin'));
  assert.ok(broken.issues.some(i=>i.code==='plugin_cache_lag'));
  assert.ok(broken.issues.some(i=>i.code==='broker_repair_needed'&&i.command==='nxbridge repair'));
  assert.equal(broken.issues.some(i=>i.command==='nxbridge repair --apply'),false,'doctor 未核实锁持有者归属时不得直接建议 --apply');
  assert.ok(broken.issues.some(i=>i.code==='launch_selection_codex'));
  assert.ok(broken.issues.some(i=>i.code==='claude_bypass_consent_required'&&i.command==='claude --dangerously-skip-permissions'));
  assert.ok(broken.issues.some(i=>i.code==='host_compat_claude'&&i.zh.includes('/usr/bin/claude')&&i.step_zh?.includes('hosts.claude.binary')));
  assert.ok(broken.issues.some(i=>i.code==='codex_hooks_untrusted'&&i.zh.includes('/codex-home-2')));
  const brokenText=formatDoctorOutput({verdict:broken});
  assert.match(brokenText,/需要处理：/);
  assert.match(brokenText,/未能检查：/);
  assert.match(brokenText,/nxbridge repair/);
  assert.doesNotMatch(brokenText,/nxbridge repair --apply/);
  assert.match(brokenText,/claude --dangerously-skip-permissions/);


  const startingVerdict=buildDoctorVerdict({broker:{state:'starting',lock:{state:'held',owner:{pid:555}}}});
  assert.ok(startingVerdict.issues.some(i=>i.code==='broker_starting'&&i.severity==='warning'&&!i.command));
  const unverifiedOwnerPreview=buildRepairVerdict({preview:true,broker:{state:'unreachable',lock:{state:'held',owner:{pid:999}}},ownerRecovery:{pid:999,verified:false},legacy:{verified:[],unverified:[]}});
  assert.equal(unverifiedOwnerPreview.next_command,undefined);
  const brokerErrVerdict=buildDoctorVerdict({broker:{error:'probe failed'}});
  assert.ok(brokerErrVerdict.unchecked.some(u=>u.section==='broker'));


  const repairFix=buildRepairVerdict({preview:true,broker:{state:'legacy'},legacy:{verified:[{pid:4242}],unverified:[]}});
  assert.equal(repairFix.next_command,'nxbridge repair --apply');
  assert.match(formatRepairOutput({preview:true,verdict:repairFix}),/下一步：运行 nxbridge repair --apply/);
  assert.match(formatRepairOutput({preview:true,verdict:repairFix}),/nxbridge repair --json/);
  const repairAppliedText=formatRepairOutput({preview:false,repaired:true,broker:{state:'serving',serving:{pid:123}},verdict:buildRepairVerdict({preview:false,repaired:true,broker:{state:'serving',serving:{pid:123}}})});
  assert.doesNotMatch(repairAppliedText,/--apply --json/,'mutating repair 结果不得提示重跑 --apply --json');

  const repairMember=buildRepairVerdict({peer_id:'m-1',preview:true,runtimes:[{id:'r1',pid:111,retained:true,exit_recorded:false},{id:'r2',pid:222,retained:false,exit_recorded:false}]});
  assert.equal(repairMember.next_command,'nxbridge repair --member m-1 --apply');

  const setupFail=formatSetupOutput({runtime:{buildId:'0.1.2-x'},brokerUpdateFailure:{message:'普通终端重试'},next:['在普通 PowerShell 运行 nxbridge update'],notes:['同步说明']},'update');
  assert.match(setupFail,/协调器尚未切换：普通终端重试/);
  assert.match(setupFail,/1\. 在普通 PowerShell 运行 nxbridge update/);
  assert.doesNotMatch(setupFail,/完整 JSON：nxbridge update --json/,'mutating update 结果不得提示重跑 update --json');

  const uninstallText=formatUninstallOutput({removed:true,purged:false,notice:'nxbridge 的配置、配对账本和消息记录已保留在 C:\\home；nxbridge 命令已移除'},'C:\\home');
  assert.match(uninstallText,/C:\\home/);
  assert.match(uninstallText,/nxbridge 命令已移除/);

  assert.equal(formatBrokerProgressLine('协调器更新进度 {"phase":"wait_ready"}'),'正在切换协调器：等待新协调器就绪…');
  assert.equal(formatBrokerProgressLine('协调器更新进度 {"phase":"legacy_drain"}'),'正在切换协调器：等旧协调器处理完手上的请求后退出…');
  assert.equal(formatBrokerProgressLine('协调器更新进度 {"phase":"legacy_repaired"}'),'正在切换协调器：结束已核实的旧协调器…');
  assert.equal(formatBrokerProgressLine('协调器更新进度 {"phase":"failed","failedAt":"seal","code":"handoff_timeout","reason":"drain expired"}'),'协调器切换没有完成（停在“让旧协调器交出工作”这一步）');
  assert.equal(formatBrokerProgressLine('协调器更新进度 {"phase":"ready"}'),'协调器已就绪');
  assert.equal(formatBrokerProgressLine('协调器更新进度 {"phase":"reserved"}'),'正在切换协调器：准备切换…');
  assert.equal(formatBrokerProgressLine('协调器更新进度 {"phase":"future_step"}'),'协调器更新进度 {"phase":"future_step"}');
  assert.equal(formatBrokerProgressLine('普通提示'),'普通提示');


  for(const text of [VERDICT_TEXT_TABLE.doctorOk,VERDICT_TEXT_TABLE.doctorPartial(1),VERDICT_TEXT_TABLE.doctorIssues(1,2,1),VERDICT_TEXT_TABLE.repairOffline,VERDICT_TEXT_TABLE.repairStarting,VERDICT_TEXT_TABLE.doctorBrokerInspectFirst,VERDICT_TEXT_TABLE.repairFixable,VERDICT_TEXT_TABLE.geminiUnprobed,VERDICT_TEXT_TABLE.stepClaudeBypassConsent,VERDICT_TEXT_TABLE.stepRunRepairPreview,VERDICT_TEXT_TABLE.stepRecheckBroker,...Object.values(VERDICT_TEXT_TABLE.sections)]){
    assert.doesNotMatch(text,/[\u4e00-\u9fff]/);
  }
});

test('W2c 文案：doctor 结论不指回自己、不夹原因码、按事实给下一步',async()=>{
  const {buildDoctorVerdict,buildRepairVerdict,stripDoctorSelfPointer,VERDICT_TEXT_TABLE}=await import('../app/commands/doctor-verdict.js');
  const {formatDoctorOutput,formatUninstallOutput,formatSetupOutput}=await import('../app/cli-output.js');
  const {HELP_BODY}=await import('../app/help.js');


  const cases:[string,string|undefined][]=[
    ['运行配置无法使用：bad（完整检查见 nxbridge doctor）','运行配置无法使用：bad'],
    ['检查 nxbridge doctor 给出的配置原因。',undefined],
    ['先确认旧进程（PID 9）不再需要，再在任务管理器或终端结束它（taskkill /PID 9 /T），核验详情见 nxbridge doctor。','先确认旧进程（PID 9）不再需要，再在任务管理器或终端结束它（taskkill /PID 9 /T）。'],
    ['nxbridge 无法确认后台 Codex（PID 9）是自己启动的，不会替你结束它；确认无误后可手动结束，或运行 nxbridge doctor 查看','nxbridge 无法确认后台 Codex（PID 9）是自己启动的，不会替你结束它；确认无误后可手动结束。'],
    ['nxbridge 无法确认这个后台 Codex 是自己启动的，不会替你结束它。运行 nxbridge doctor 查看','nxbridge 无法确认这个后台 Codex 是自己启动的，不会替你结束它。'],
    ['运行 nxbridge doctor 查看详情',undefined],
    ['无法确认旧 Codex 进程（PID 9）是否已结束；确认它已经结束后，nxbridge 会接着按原会话重新启动（详细核对见 nxbridge doctor）','无法确认旧 Codex 进程（PID 9）是否已结束；确认它已经结束后，nxbridge 会接着按原会话重新启动'],
    ['运行 nxbridge doctor 核对后台；或者在终端运行 codex resume abc 打开原会话接手（会由你接手，这次恢复随之结束）','在终端运行 codex resume abc 打开原会话接手（会由你接手，这次恢复随之结束）'],
    ['暂时没能运行 codex 核验版本（busy），所以没有启动，稍后会自动重试。一直不行的话，运行 nxbridge doctor 查看。','暂时没能运行 codex 核验版本（busy），所以没有启动，稍后会自动重试。'],
    ['修复原因后运行 nxbridge open codex --member m 重试；详细诊断：nxbridge doctor','修复原因后运行 nxbridge open codex --member m 重试。'],
    ['后台 Codex 会话交接暂停：运行 nxbridge doctor 查看详情','后台 Codex 会话交接暂停。'],
    ['完整诊断 JSON：nxbridge doctor --json','完整诊断 JSON：nxbridge doctor --json'],
  ];
  for(const [input,expected] of cases)assert.equal(stripDoctorSelfPointer(input),expected,input);
  const withIncident=buildDoctorVerdict({bridge:{peers:[],capabilities:{incidents:[{code:'config_x',userText:'运行配置无法使用，已停止重复尝试。',action:{owner:'user',text:'运行配置无法使用：bad（完整检查见 nxbridge doctor）'}}]}},geminiInUse:false});
  assert.ok(withIncident.issues.every(i=>!/nxbridge doctor/.test(i.zh+(i.step_zh??''))));


  const warnOnly=buildDoctorVerdict({configuration:{warnings:['未知配置项 x']},geminiInUse:false});
  assert.equal(warnOnly.summary_zh,'发现 1 项提示，没有必须处理的问题。');
  assert.doesNotMatch(warnOnly.summary_zh,/0 项/);


  const hosts={platform:{platform:'win32',accepted:true},hosts:{codex:{status:'tested'},claude:{status:'tested'}}};
  assert.equal(buildDoctorVerdict({compatibility:hosts,geminiInUse:false}).status,'ok');
  const withAgy=buildDoctorVerdict({compatibility:hosts,geminiInUse:true,bridge:{peers:[{id:'g1',host:'agy',name:'Gemini'}]}});
  assert.ok(withAgy.unchecked.some(u=>u.section==='gemini'&&!/agy/.test(u.zh)));


  const lag=buildDoctorVerdict({compatibility:hosts,geminiInUse:false,pluginCaches:[{host:'codex',cacheVersion:'b',nativeVersionAtUpdate:'a',nativeInventoryLag:true}]});
  assert.equal(lag.status,'ok');
  assert.equal(lag.summary_zh,'没有需要处理的问题，另有 1 项状态说明。');
  assert.equal(lag.issues[0]?.severity,'info');
  assert.match(lag.issues[0]!.zh,/不影响使用/);
  assert.doesNotMatch(lag.issues[0]!.step_zh??'',/重新加载/);
  assert.match(formatDoctorOutput({verdict:lag}),/\n状态说明：\n- \[插件缓存\] .*不影响使用，无需操作。\n  可选：/);

  const header=formatDoctorOutput({verdict:lag,runtime:{buildId:'b1'},broker:{state:'serving',serving:{pid:5}},bridge:{runtimeMatchesDisk:true},compatibility:{hosts:{claude:{version:'2.1.0'},codex:{version:'0.9.0'}}}});
  assert.match(header,/^nxbridge 诊断结果：没有需要处理的问题，另有 1 项状态说明。\n版本：b1 · 协调器：运行中（PID 5，与已安装版本一致）\n已检查：Claude 2\.1\.0 · Codex 0\.9\.0\n/);


  const dup=buildDoctorVerdict({
    codexRegistration:{state:'disabled',issues:[{code:'codex_plugin_disabled',message:'Codex 里的 nxbridge 插件已被禁用。'}]},
    codexCapabilities:{plugin:[{name:'nxbridge',enabled:false}],hooks:[{enabled:true,trust:'untrusted'}],mcp:[{name:'claude'}],errors:{}},
    launches:{selections:{codex:{configHome:'C:\\codex-home'}}},
    bridge:{peers:[],integrationIssues:[{code:'hooks_trust_required',scope:'config',config_home:'C:\\codex-home',message:'在 Codex 运行 /hooks 信任 nxbridge。'}]},
    geminiInUse:false,
  });
  const disabled=dup.issues.filter(i=>i.code==='codex_plugin_disabled');
  assert.equal(disabled.length,1);
  assert.equal(disabled[0]!.severity,'error');
  assert.equal(dup.issues.some(i=>i.code==='codex_hooks_untrusted'),false);
  assert.ok(dup.issues.some(i=>i.code==='hooks_trust_required'));


  const mixed=buildDoctorVerdict({
    configError:'C:\\h\\config.toml:3:1：hosts.codex.binary 应为字符串。（以下检查按默认配置进行）',
    installation:{recorded:true,disabled:false,managedFiles:[{file:'C:\\bin\\nxbridge.cmd',state:'modified'},{file:'C:\\bin\\nxbridge.ps1',state:'missing'}]},
    localIpc:{tokenPresent:false},broker:{state:'offline'},
    outageLedger:'broker outage ledger busy; automatic recovery claim unknown',
    launches:{selections:{codex:{configHome:'C:\\codex-home'}},claudeAutonomy:{accepted:false,config_home:'C:\\c-home',code:'claude_bypass_consent_required',message:'…然后重试原操作。'}},
    claudePlugin:[{id:'nxbridge@nxbridge-local',enabled:false}],
    codexCapabilities:{plugin:[{name:'nxbridge',enabled:true}],hooks:[],mcp:[],errors:{}},
    compatibility:{platform:{platform:'win32',accepted:true},hosts:{codex:{status:'older-than-tested',version:'0.1.0',testedVersions:['0.2.0'],notice:'需要可核验的 Codex 0.2.0 或更高版本；请先升级 Codex。'},claude:{status:'unrecognized',notice:'未识别出官方版本号。'}}},
    geminiInUse:false,
  });
  const byCode=(code:string)=>mixed.issues.find(i=>i.code===code)!;
  assert.doesNotMatch(byCode('config_error').step_zh!,/~\/\.nxbridge/);
  assert.match(byCode('managed_files_drift').zh,/改动过：C:\\bin\\nxbridge\.cmd/);
  assert.match(byCode('managed_files_drift').step_zh!,/删掉.*nxbridge update/);
  const withRepairCommand=buildDoctorVerdict({installation:{recorded:true,disabled:false,managedFiles:[{file:'C:\\bin\\nxbridge.cmd',state:'modified'}]},nodeRuntime:{exists:true,repairCommand:'& node C:\\h\\bin\\nxbridge.cjs update'},geminiInUse:false});
  assert.match(withRepairCommand.issues.find(i=>i.code==='managed_files_drift')!.step_zh!,/用完整路径运行 & node C:\\h\\bin\\nxbridge\.cjs update/);
  assert.equal(byCode('ipc_token_missing').severity,'warning');
  assert.equal(byCode('ipc_token_missing').command,undefined);
  assert.match(byCode('ipc_token_missing').zh,/自动重建，无需操作/);
  assert.doesNotMatch(byCode('outage_ledger').zh,/[a-z]{4,}/i);
  assert.doesNotMatch(byCode('claude_bypass_consent_required').zh,/原操作/);
  assert.match(byCode('claude_bypass_consent_required').step_zh!,/独立终端.*C:\\c-home.*CLAUDE_CONFIG_DIR.*\/exit/);
  assert.doesNotMatch(byCode('claude_plugin_disabled').step_zh!,/nxbridge setup/);
  assert.match(byCode('codex_mcp_missing').step_zh!,/C:\\codex-home/);
  assert.doesNotMatch(byCode('host_compat_codex').zh,/older-than-tested/);
  assert.match(byCode('host_compat_codex').step_zh!,/升级到 nxbridge 测试过的版本（0\.2\.0）/);
  assert.doesNotMatch(byCode('host_compat_claude').zh,/unrecognized|）（/);


  const current=buildDoctorVerdict({runtime:{matchesDisk:true,drift:[]},hooks:[{enabled:true,trust:'trusted'}]},{current:true});
  assert.match(current.summary_zh,/^本窗口相关的检查正常（协调器版本与运行状态、Codex hooks）/);
  assert.doesNotMatch(buildDoctorVerdict({runtime:{matchesDisk:true,drift:[]}},{current:true}).summary_zh,/hooks/);


  const unverified=buildRepairVerdict({preview:true,broker:{state:'legacy'},legacy:{verified:[],unverified:[{pid:7,reason:'broker_resource_in_use'},{reason:'无法核验进程归属记录 a.json：坏了'}]}});
  assert.doesNotMatch(unverified.items.map(i=>i.zh).join(''),/broker_resource_in_use/);
  assert.match(unverified.items.map(i=>i.zh).join(''),/PID 7：仍占用协调器文件/);
  assert.match(unverified.summary_zh,process.platform==='win32'?/taskkill \/PID 7 \/T \/F/:/kill 7/);
  assert.match(unverified.summary_zh,/再运行 nxbridge repair --apply/);
  assert.match(unverified.summary_zh,/^有 1 个进程/);
  assert.match(unverified.items.map(i=>i.zh).join(''),/有 1 个进程.*；无法核验进程归属记录 a\.json：坏了/);
  const abnormal=buildRepairVerdict({preview:true,broker:{state:'unknown',ipcError:'ECONNREFUSED'},legacy:{verified:[],unverified:[]}});
  assert.doesNotMatch(abnormal.items.map(i=>i.zh).join(''),/ECONNREFUSED/);


  const busy=buildRepairVerdict({preview:false,error:'broker_startup_busy',message:'协调器启动或交接仍在进行；请稍后重试。',broker:{state:'serving'}});
  assert.equal(busy.next_command,'nxbridge repair --apply');
  assert.doesNotMatch(busy.summary_zh,/启动或交接/);
  assert.equal(buildRepairVerdict({preview:false,error:'broker_legacy_unverified',message:'仍无法核验原公开入口。',broker:{state:'legacy'}}).next_command,'nxbridge repair');


  const home='C:\\nx-home';
  const uninstallText=formatUninstallOutput({removed:true,purged:false,notice:`配置保留在 ${home}。`},home);
  assert.equal(uninstallText.split(home).length-1,1);
  const failText=formatSetupOutput({runtime:{buildId:'b'},brokerUpdateFailure:{message:'旧入口拒绝连接。'},notice:'更新没有全部完成：…旧入口拒绝连接。旧版协调器仍在工作。'},'update');
  assert.equal(failText.split('旧入口拒绝连接').length-1,1);


  assert.match(HELP_BODY,/on\/off claude\|codex\|agy/);
  assert.match(HELP_BODY,/doctor \[--current\] \[--json\]/);
  assert.doesNotMatch(HELP_BODY,/编号/);


  for(const text of [VERDICT_TEXT_TABLE.doctorCurrentOk(true),VERDICT_TEXT_TABLE.doctorIssues(0,2,1),VERDICT_TEXT_TABLE.repairUnverifiedOnly(1,'kill 7'),VERDICT_TEXT_TABLE.repairStateUnverified,VERDICT_TEXT_TABLE.stepManagedFilesModified,VERDICT_TEXT_TABLE.stepUpgradeHost('Codex','0.2.0'),VERDICT_TEXT_TABLE.stepPluginCacheLag,VERDICT_TEXT_TABLE.stepEnableClaudePlugin,VERDICT_TEXT_TABLE.ipcTokenMissing,VERDICT_TEXT_TABLE.stepFixConfig])
    assert.doesNotMatch(text,/[\u4e00-\u9fff]/);
});

test('Phase 3 实路径：verdict 在脱敏后构建、doctor 有界探测仅在异常态运行且 --current 不探测、TTY/管道分发正确',async t=>{
  const home=temporary(t);
  await ensureHome(home);

  let legacyCalls:any[]=[];
  const fakeLegacy=async(_h:string,opts:any)=>{legacyCalls.push(opts);return{verified:[],unverified:[]};};
  await probeDoctorBroker(home,{observe:async()=>({state:'serving',enabled:true,serving:{pid:1,startedAt:'g1'},lock:{state:'held',owner:{pid:1,startedAt:'g1'},fileIdentity:'f'}} as any),inspectLegacy:fakeLegacy as any});
  assert.equal(legacyCalls.length,0);
  await probeDoctorBroker(home,{observe:async()=>({state:'offline',enabled:true,serving:undefined,lock:{state:'available',owner:undefined,fileIdentity:'f'}} as any),inspectLegacy:fakeLegacy as any});
  assert.equal(legacyCalls.length,0);
  const beforeProbe=performance.now();
  await probeDoctorBroker(home,{observe:async()=>({state:'unreachable',enabled:true,serving:undefined,lock:{state:'held',owner:{pid:2,startedAt:'g2'},fileIdentity:'f'}} as any),inspectLegacy:fakeLegacy as any});
  assert.equal(legacyCalls.length,1);
  assert.equal(legacyCalls[0].resources,false);
  assert.ok(legacyCalls[0].deadline<=beforeProbe+5500&&legacyCalls[0].deadline>=beforeProbe+4000);


  const secret='test-bearer-token-not-a-real-secret-0123456789';
  const report:any=await diagnose(home,{observe:async()=>{throw new Error(`Authorization: Bearer ${secret}`);}});
  assert.ok(report.verdict&&typeof report.verdict.summary_zh==='string');
  assert.ok(report.broker&&typeof report.broker.error==='string');
  assert.ok(report.verdict.unchecked.some((u:any)=>u.section==='broker'));
  assert.doesNotMatch(JSON.stringify(report),new RegExp(secret),'敏感凭据不得泄漏到 doctor JSON 或 verdict');


  const server=await listenBroker(home,async method=>{
    if(method==='ping')return{runtime:{buildId:'b1'},degraded:[]};
    if(method==='shutdown')return{stopped:true};
    return{status:{paired:true,pair_id:'p1'}};
  });
  t.after(()=>server.close());
  const cur:any=await diagnoseCurrent({native:{host:'claude',pid:1,procStart:'g'}},home);
  assert.equal('broker' in cur,false,'--current 不得探测 broker/legacy');
  assert.ok(cur.verdict);


  const {dispatchCommand}=await import('../app/dispatch.js');
  const prevHome=process.env.NXBRIDGE_HOME;
  const origWrite=process.stdout.write.bind(process.stdout);
  const origDesc=Object.getOwnPropertyDescriptor(process.stdout,'isTTY');
  process.env.NXBRIDGE_HOME=home;
  const runCapture=async(cmd:string,args:string[],tty:boolean)=>{
    let out='';
    Object.defineProperty(process.stdout,'isTTY',{value:tty,configurable:true});
    process.stdout.write=((chunk:any)=>{out+=String(chunk);return true;}) as typeof process.stdout.write;
    try{await dispatchCommand(cmd,args);}
    finally{
      process.stdout.write=origWrite;
      if(origDesc)Object.defineProperty(process.stdout,'isTTY',origDesc);
      else delete (process.stdout as any).isTTY;
    }
    return out;
  };
  t.after(()=>{if(prevHome===undefined)delete process.env.NXBRIDGE_HOME;else process.env.NXBRIDGE_HOME=prevHome;});

  const repairTty=await runCapture('repair',[],true);
  assert.match(repairTty,/nxbridge 修复预览：/);
  const repairPipe=await runCapture('repair',[],false);
  assert.ok(JSON.parse(repairPipe).verdict,'非 TTY repair 必须输出带 verdict 的合法 JSON');
  const repairJsonFlag=await runCapture('repair',['--json'],true);
  assert.ok(JSON.parse(repairJsonFlag).verdict,'TTY + --json 必须输出合法 JSON');
  const doctorTty=await runCapture('doctor',[],true);
  assert.match(doctorTty,/nxbridge 诊断结果：/);
  const doctorPipe=JSON.parse(await runCapture('doctor',[],false));
  assert.ok(doctorPipe.verdict&&doctorPipe.broker,'非 TTY doctor 必须输出含 verdict 与 broker 的合法 JSON');


  const {uninstall}=await import('../install/setup.js');
  const uninstallHome=temporary(t);
  await ensureHome(uninstallHome);
  const uninstalled:any=await uninstall(uninstallHome,{},{
    run:async()=>'[]',
    broker:async()=>{const err:any=new Error('ENOENT');err.code='ENOENT';throw err;},
    codexDirectory:temporary(t),
    claudeDirectory:temporary(t),
    binDirectories:[],
    pathValue:'',
    nativeProcesses:async()=>[],
    backgroundPreflight:async()=>{},
  });
  assert.match(uninstalled.notice,/uninstall --purge/);
  assert.doesNotMatch(uninstalled.notice,/直接删除|<入口>/);
});
