import test from 'node:test';
import assert from 'node:assert/strict';
import { formatGlobalStatus, formatStatus } from '../integration/mcp/presentation.js';
import { codexResumeCommand, hookRefreshIssueMessage, hookRefreshMessage, hookRefreshUnavailableMessage, hookRefreshUnavailableReason, configHomeKey, isStaleUserWindows, mcpCleanupMessage, staleUserWindowsMessage, userWindowReloadText } from '../hosts/codex/codex-hook-text.js';
import { hookPairIssues } from '../broker/pairing/pair-anomalies.js';
import { recordMcpCleanup } from '../broker/health/mcp-cleanup.js';
import { fixture } from './support/broker-fixture.js';
import { homedir } from 'node:os';
import path from 'node:path';

const configIssue={scope:'config',code:'hooks_trust_required',config_home:'/cfg',message:'ai',user_windows:[{name:'甲',session_id:'s-1'},{name:'乙',resume_command:'codex resume s-2'},{name:'丙'}]};
const refresh=(state:string)=>({scope:'runtime',code:'hooks_refresh_pending',peerId:'bg',owner:'nxbridge',config_home:'/cfg',state,retry_command:'nxbridge restart codex --member bg',message:'ai'});

test('全局状态显示配置目录待信任（附用户窗口逐个恢复）和后台待刷新，同一事实只显示一次',()=>{
  const text=formatGlobalStatus({pairs:[],peers:[{id:'bg',name:'后台搭档',host:'codex'}],messages:[],questions:[],capabilities:{integrationIssues:[configIssue,{...configIssue},refresh('waiting_idle'),refresh('waiting_idle')]}});
  assert.equal(text.match(/Codex 配置目录 \/cfg 里 nxbridge 的 hooks 还没信任/g)?.length,1);
  assert.match(text,/先信任 hooks，再把每个窗口退出后恢复原会话/);
  assert.match(text,/「甲」：退出后运行 codex resume s-1；「乙」：退出后运行 codex resume s-2；「丙」：退出后用原会话 ID 恢复。/);
  assert.equal(text.match(/后台 Codex「后台搭档」：/g)?.length,1);assert.match(text,/它空闲后，nxbridge 会按原会话自动重启它/);

  assert.doesNotMatch(formatGlobalStatus({pairs:[],peers:[],messages:[],questions:[],capabilities:{integrationIssues:[{code:'hooks_blocked',peerId:'x'}]}}),/hook/);
});

test('配对状态显示本配对后台的刷新进度；没完成时给出确切命令',()=>{
  const base={paired:true,self:{id:'me',name:'Claude',host:'claude',state:'ready'},partner:{id:'bg',name:'后台搭档',host:'codex',state:'ready'},pending:0,questions:[]};
  assert.match(formatStatus({...base,integrationIssues:[refresh('restarting')]}),/后台 Codex「后台搭档」：正在按原会话重启这个后台 Codex/);
  assert.match(formatStatus({...base,integrationIssues:[refresh('held')]}),/自动重启没能确认完成，已暂停给它投递.*nxbridge restart codex --member bg/);
  assert.doesNotMatch(formatStatus(base),/hooks|自动重启/);
});

test('自动刷新用完重试次数时，状态显示保留原进程和手动命令',()=>{
  const issue={...refresh('held'),state:'held' as const,error_code:'hooks_refresh_retry_limit'};
  const peer={id:'bg',name:'后台搭档',host:'codex',state:'ready'};
  const base={paired:true,self:{id:'me',name:'Claude',host:'claude',state:'ready'},partner:peer,pending:0,questions:[]};
  const room=formatStatus({...base,integrationIssues:[issue]});
  const global=formatGlobalStatus({pairs:[],peers:[peer],messages:[],questions:[],capabilities:{integrationIssues:[issue]}});
  for(const projection of [room,global,hookRefreshIssueMessage(issue,true)]){
    assert.match(projection,/自动刷新几次都没成功，已停止自动重试；它仍在运行原来的版本。.*在 Codex 之外的终端运行 nxbridge restart codex --member bg/);
    assert.doesNotMatch(projection,/暂停给它投递|自动恢复/);
  }
  assert.match(hookRefreshIssueMessage(issue),/automatic retries stopped.*original Codex process keeps running.*nxbridge restart codex --member bg/);
  assert.doesNotMatch(hookRefreshIssueMessage({...issue,retry_command:undefined},true),/在 Codex 之外的终端|nxbridge restart/);
});

test('全局状态说明自动回收已放弃的旧成员：还在运行的写进程号和重新核验命令，只有记录的不说进程已结束',()=>{
  const base={pairs:[],messages:[],questions:[],peers:[{id:'old',name:'旧搭档',host:'codex'}]};
  const alive=formatGlobalStatus({...base,capabilities:{retirements:[{peerId:'old',attempts:3,exhausted:true,state:'alive',processes:[{pid:4242},{pid:4243}],action:'nxbridge retire --member old'}]}});
  assert.match(alive,/已不在协作里的后台 Codex「旧搭档」还在运行（进程 4242、4243），nxbridge 没能确认可以安全结束它，所以保留着没动。不再需要它的话，运行 nxbridge retire --member old 可以让 nxbridge 重新核验后回收，核验不通过仍会保留，不会强行结束。/);
  assert.doesNotMatch(alive,/详情见 nxbridge doctor/);
  const unknown=formatGlobalStatus({...base,capabilities:{retirements:[{peerId:'gone',attempts:3,exhausted:true,state:'unknown',processes:[],action:'nxbridge retire --member gone'}]}});
  assert.match(unknown,/已不在协作里的后台成员「gone」的回收还没核实完，nxbridge 保留着记录、没有结束任何进程。运行 nxbridge retire --member gone/);
  assert.doesNotMatch(unknown,/详情见 nxbridge doctor/);

  const evidence=formatGlobalStatus({...base,capabilities:{retirements:[{peerId:'old',attempts:3,exhausted:true,state:'unknown',processes:[]}]}});
  assert.match(evidence,/已不在协作里的后台 Codex「旧搭档」的回收还没核实完，nxbridge 保留着记录、没有结束任何进程。它缺少能核验的启动证据，nxbridge 不会强行处理；原会话重新出现或确认已经退出后，这条记录会自动清掉。/);
  assert.doesNotMatch(evidence,/nxbridge doctor/);
  const named=formatGlobalStatus({...base,peers:[{id:'old',name:'Codex',host:'codex'}],capabilities:{retirements:[{peerId:'old',attempts:3,exhausted:true,processes:[],action:'nxbridge retire --member old'}]}});
  assert.doesNotMatch(named,/Codex「Codex/);
  assert.doesNotMatch(formatGlobalStatus({...base,capabilities:{retirements:[{peerId:'old',attempts:1,exhausted:false,processes:[{pid:4242}]}]}}),/回收|已不在协作里/);
});

test('意外中断留下没写完的会话记录时，配对状态说明已跳过、按最后完整记录接着跑，不承诺找回',()=>{
  const base={paired:true,self:{id:'me',name:'Claude',host:'claude',state:'ready'},pending:0,questions:[]};
  const one=formatStatus({...base,partner:{id:'bg',name:'后台搭档',host:'codex',state:'ready',hosting:{history_recovery:{fragments:1,bytes:2032}}}});
  assert.match(one,/后台 Codex 的会话记录里有一段是以前意外中断（比如机器重启或进程被结束）时没写完的内容，恢复时和 Codex 自己一样跳过了；会话按最后一份完整的记录接着跑，当时还没保存好的进度可能已经丢了。/);
  assert.match(formatStatus({...base,partner:{id:'bg',name:'后台搭档',host:'codex',state:'ready',hosting:{history_recovery:{fragments:3,bytes:9}}}}),/有 3 段是以前意外中断/);
  assert.doesNotMatch(formatStatus({...base,partner:{id:'bg',name:'后台搭档',host:'codex',state:'ready',hosting:{history_recovery:{fragments:0,bytes:0}}}}),/意外中断/);
});

test('原来的设置恢复不了时给出换搭档的退路，写明会作废还没发出的消息',()=>{
  const exit={kind:'pair',command:'nxbridge unpair --member bg'} as const;
  const human=hookRefreshMessage('held',exit,true);
  assert.match(human,/核实原启动结果或原因修好后会自动恢复。不想等的话，运行 nxbridge unpair --member bg 解除这个配对、不再等它：原会话和历史都保留；还没发出的消息会作废（记录保留），发送结果不明的标成待核对；可安全回收的自有后台可能被结束，无法核实的进程会保留。之后可以再选新的搭档。/);
  assert.doesNotMatch(human,/等它空闲后/);
  const ai=hookRefreshMessage('held',exit);assert.match(ai,/auto-resumes once launch outcome is verified or cause fixed.*nxbridge unpair --member bg.*Don't run it yourself/);assert.doesNotMatch(ai,/\p{Script=Han}/u);
  assert.doesNotMatch(hookRefreshIssueMessage({state:'held',exit_command:exit.command},true),/nxbridge unpair/);
  assert.match(hookRefreshMessage('held','nxbridge restart codex --member x',true),/核实结果或原因修好后会自动恢复。等它空闲后在 Codex 之外的终端运行 nxbridge restart codex --member x/);
});

test('提示文字：没有用户窗口时不附恢复说明；AI 文字不含中文',()=>{
  assert.equal(userWindowReloadText([]),undefined);
  for(const state of ['waiting_idle','restarting','blocked','held','bootstrap_required','service_outdated'] as const)assert.doesNotMatch(hookRefreshMessage(state,'cmd',false,{pid:7,image:'C:\\x\\git.exe'}),/\p{Script=Han}/u);
});

test('Codex 记录还没结束的后台终端任务挡住重启：只说记录、写出等了多久，不给命令、不说等进程退出',()=>{
  const now=Date.UTC(2026,11,4,2,30);
  const work={kind:'child_terminal',thread_id:'t1',child_peer:'c1',child_name:'实验子代理',process_id:'opaque-proc-1',command_name:'unshare',first_observed_at:now-6*3600_000-5*60_000,verdict:'unverified' as const};
  const human=hookRefreshMessage('blocked','',true,undefined,undefined,work,now);
  assert.match(human,/要等子代理「实验子代理」的后台终端任务 unshare 结束才能自动重启：Codex 记录它还没结束（nxbridge 已经等了 6 小时）.*核实不了.*不会去结束它.*投递不受影响/);
  assert.doesNotMatch(human,/opaque-proc-1|运行 |进程/);
  const ai=hookRefreshMessage('blocked','',false,undefined,undefined,work,now);
  assert.match(ai,/waits for child 实验子代理 bg terminal unshare to end: codex says not exited, OS liveness unverified, blocking 6h; nxbridge never ends it/);
  assert.doesNotMatch(ai.replace('实验子代理',''),/\p{Script=Han}/u);
  const many=hookRefreshMessage('waiting_idle','',true,undefined,undefined,{...work,kind:'root_terminal',child_peer:undefined,child_name:undefined,count:{observed:3,complete:false,scope:'thread'},first_observed_at:now-30_000},now);
  assert.match(many,/要等自己的至少 3 个后台终端任务（其中一个是 unshare）结束.*记录它们还没结束（nxbridge 已经等了一会儿）.*不会去结束它们/);
  assert.match(hookRefreshMessage('blocked','',false,undefined,undefined,{...work,count:{observed:2,complete:true,scope:'thread'},first_observed_at:now-3*86400_000},now),/bg terminals \(2\) unshare.*blocking 3d/);
  assert.match(hookRefreshMessage('restarting','',true,undefined,undefined,work,now),/正在按原会话重启/);
  assert.match(hookRefreshMessage('blocked','',true,undefined,'排队输入',{...work,kind:'queue'},now),/没法确认这个后台 Codex 能安全重启（排队输入）/);
  const shown=formatStatus({paired:true,self:{id:'me',name:'Claude',host:'claude',state:'ready'},partner:{id:'bg',name:'后台搭档',host:'codex',state:'ready'},pending:0,questions:[],integrationIssues:[{...refresh('blocked'),retry_command:undefined,work_blocker:work}]});
  assert.match(shown,/后台终端任务 unshare 结束才能自动重启/);
  assert.match(formatStatus({paired:true,self:{id:'me',name:'Claude',host:'claude',state:'ready'},partner:{id:'bg',name:'后台搭档',host:'codex',state:'ready'},pending:0,questions:[],integrationIssues:[{...refresh('blocked'),work_blocker:{thread_id:'t1'}}]}),/没法确认这个后台 Codex 能安全重启/);
});

test('被进程挡住时写出进程号和程序名，一直不退出才需要手动命令；独立后台没启动时先 bootstrap',()=>{
  const base={paired:true,self:{id:'me',name:'Claude',host:'claude',state:'ready'},partner:{id:'bg',name:'后台搭档',host:'codex',state:'ready'},pending:0,questions:[]};
  const blocked=formatStatus({...base,integrationIssues:[{...refresh('blocked'),blocker:{pid:4242,image:'C:\\Program Files\\nodejs\\node.exe'}}]});
  assert.match(blocked,/要等进程 4242（node\.exe）退出才能自动重启，退出后 nxbridge 会自己重试.*nxbridge restart codex --member bg/);
  assert.match(hookRefreshMessage('blocked','cmd',false,{pid:9,image:'/usr/bin/git'}),/waits for PID 9 \(git\) to exit.*run cmd outside codex when idle \(that process may be stopped too\)/);
  assert.match(blocked,/可以停掉的进程.*（这个进程可能会被一并结束）/);

  assert.match(hookRefreshMessage('blocked','cmd',true),/没法确认这个后台 Codex 能安全重启.*投递不受影响.*运行 cmd/);assert.doesNotMatch(hookRefreshMessage('blocked','cmd',true),/等.*进程.*退出/);
  assert.match(hookRefreshMessage('blocked','cmd'),/not attempted: could not verify it is idle\/safe/);

  const reasoned=hookRefreshMessage('blocked','',true,undefined,'消息 m1 仍为 unknown');
  assert.match(reasoned,/没法确认这个后台 Codex 能安全重启（消息 m1 仍为 unknown）/);assert.doesNotMatch(reasoned,/运行|restart/);
  assert.doesNotMatch(hookRefreshMessage('blocked','',false,undefined,'x'),/tell user|run /);

  assert.doesNotMatch(hookRefreshMessage('blocked','',true,{pid:5}),/运行/);
  assert.match(hookRefreshMessage('held','',true),/运行 nxbridge status 查看详情/);assert.match(hookRefreshMessage('held',''),/check nxbridge status for details/);
  assert.match(hookRefreshMessage('service_outdated','',true),/运行一次 nxbridge update/);assert.match(hookRefreshMessage('bootstrap_required','',true),/运行一次 nxbridge bootstrap/);
  const waiting=formatStatus({...base,integrationIssues:[{scope:'runtime',code:'hooks_refresh_pending',peerId:'bg',state:'waiting_idle',message:'ai'}]});
  assert.doesNotMatch(waiting,/--member/);
  const shown=formatStatus({...base,integrationIssues:[{scope:'runtime',code:'hooks_refresh_pending',peerId:'bg',state:'blocked',error:'消息 m1 仍为 unknown',message:'ai'}]});
  assert.match(shown,/（消息 m1 仍为 unknown）/);assert.doesNotMatch(shown,/nxbridge restart codex --member bg/);
  const bootstrap=formatStatus({...base,integrationIssues:[{...refresh('bootstrap_required'),retry_command:'nxbridge bootstrap'}]});
  assert.match(bootstrap,/独立后台还没启动，没法自动重启：在普通 PowerShell 运行一次 nxbridge bootstrap/);
});

test('配对通知档位：等待和重启中只进状态，被挡住或要 bootstrap 被动告知，没完成按请求叫醒一次',()=>{
  const issues=hookPairIssues([{code:'hooks_trust_required',message:'t'},...['waiting_idle','restarting','blocked','bootstrap_required','service_outdated'].map(state=>({code:'hooks_refresh_pending',message:state,state})),{code:'hooks_refresh_pending',message:'h',state:'held',request_id:'r1'}]);
  assert.deepEqual(issues.map(issue=>[issue.kind,issue.tier,issue.factKey,issue.terminal]),[
    ['hooks_trust_required',undefined,undefined,undefined],
    ['hooks_refresh_pending',1,'waiting_idle',undefined],['hooks_refresh_pending',1,'restarting',undefined],
    ['hooks_refresh_pending',3,'blocked',undefined],['hooks_refresh_pending',3,'bootstrap_required',undefined],['hooks_refresh_pending',3,'service_outdated',undefined],
    ['hooks_refresh_pending',4,'held:r1',true]]);

  const quarantined=hookPairIssues([{code:'hooks_refresh_pending',message:'q',state:'held',request_id:'r2',quarantined:true}])[0]!;
  assert.deepEqual([quarantined.tier,quarantined.terminal,quarantined.factKey],[3,undefined,'quarantine:r2']);
  assert.ok((issues[3]!.settleMs??0)>=60_000);assert.equal(issues[4]!.settleMs,undefined);
  assert.match(hookRefreshMessage('service_outdated','nxbridge bootstrap',true),/后台服务还是旧版本.*普通终端运行一次 nxbridge bootstrap 让新版接手.*更新本身报错.*nxbridge doctor/);
});

test('恢复命令：默认配置目录不加前缀；其他目录按平台带上 CODEX_HOME 并转义引号',()=>{
  assert.equal(codexResumeCommand('s1'),'codex resume s1');
  assert.equal(codexResumeCommand('s1',path.join(homedir(),'.codex')),'codex resume s1');
  assert.equal(codexResumeCommand('s1',"C:\\Users\\example1'k\\cx",'win32'),"$env:CODEX_HOME='C:\\Users\\example1''k\\cx'; codex resume s1");
  assert.equal(codexResumeCommand('s1',"/srv/o'k",'linux'),"CODEX_HOME='/srv/o'\\''k' codex resume s1");
});

test('刷新记录读不了：标记文件坏了只停用自动重启；重启记录坏了说明原内容另存、暂停投递和去哪找命令；都不叫人删文件',()=>{
  const unavailable=(reason:string,file:string)=>({scope:'config',code:'hooks_refresh_unavailable',reason,file,message:'ai'});
  const text=formatGlobalStatus({pairs:[],peers:[],messages:[],questions:[],capabilities:{integrationIssues:[unavailable('records_invalid','/h/marks/a.json'),unavailable('records_invalid','/h/marks/a.json'),unavailable('attempts_invalid','/h/diag/attempts.raw')]}});
  assert.equal(text.match(/读不了 Codex 插件刷新记录（\/h\/marks\/a\.json）/g)?.length,1);assert.match(text,/自动重启已停用，记录原样保留，消息投递不受影响/);
  assert.match(text,/自动重启记录损坏，原内容保留在 \/h\/diag\/attempts\.raw。为安全已暂停给相关后台 Codex 投递/);
  assert.doesNotMatch(text,/删除|删掉/);
  assert.match(hookRefreshUnavailableMessage('attempts_invalid','/h/nxbridge.db',true,'diag:1'),/原内容保留在 \/h\/nxbridge\.db（记录 diag:1）/);
  for(const reason of ['records_invalid','attempts_invalid'] as const)assert.doesNotMatch(hookRefreshUnavailableMessage(reason,'/f'),/\p{Script=Han}/u);
});

test('重启后旧 MCP 服务进程还在：写出进程号和程序名，说明可以自己结束，同一后台只显示一次',()=>{
  const row={code:'mcp_cleanup_incomplete',peerId:'bg',processes:[{pid:11,image:'/usr/bin/node'},{pid:12}]};
  const text=formatGlobalStatus({pairs:[],peers:[{id:'bg',name:'后台搭档',host:'codex'}],messages:[],questions:[],capabilities:{integrationIssues:[row,{...row}]}});
  assert.equal(text.match(/后台 Codex「后台搭档」：后台 Codex 重启后，旧的 MCP 服务进程 11（node）、12 退出尚未确认（可能还在运行）/g)?.length,1);
  assert.match(text,/不需要的话可以自己结束，确认退出后这条提示会自动消失/);
  assert.match(mcpCleanupMessage(row.processes),/exit of old MCP process\(es\) 11 \(node\), 12 not confirmed \(may still run\); nxbridge could not safely end them; info only/);
  assert.doesNotMatch(mcpCleanupMessage(row.processes),/\p{Script=Han}/u);
});

test('重启后旧 MCP 进程记录只进状态：配对问题第 1 档、不排队给模型，状态行带进程号',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);
  recordMcpCleanup(f.store,f.x,[{pid:4242,procStart:'p',image:'/usr/bin/node'}]);
  f.broker.pairAnomalies.observe(pair,f.store.peer(f.x.id));
  const issue=f.broker.pairAnomalies.issues(f.x.id).find(issue=>issue.kind==='mcp_cleanup_incomplete')!;
  assert.equal(issue.tier,1);assert.match(issue.message,/4242 \(node\)/);
  assert.equal(f.broker.deliveryHealth.peek(pair.id,f.c.id).some((notice:any)=>String(notice.kind??'').includes('mcp_cleanup')),false);
  const row=(f.broker.status() as any).capabilities.integrationIssues.find((issue:any)=>issue.code==='mcp_cleanup_incomplete');
  assert.deepEqual(row.processes,[{pid:4242,image:'/usr/bin/node'}]);
});

test('插件更新前就开着的用户窗口：按恢复方式给出办法，推断的说“可能”，和待信任提示不重复列窗口',()=>{
  const windows=[
    {name:'甲',cwd:'/w/a',session_id:'s-1',certainty:'confirmed' as const,recovery:'resume_window' as const,resume_command:'codex resume s-1'},
    {name:'乙',certainty:'possible' as const,recovery:'unload_then_resume' as const,resume_command:'codex resume s-2'},
    {name:'丙',session_id:'s-3',pid:77,certainty:'possible' as const,recovery:'reload_backend_then_resume' as const},
  ];
  const human=staleUserWindowsMessage('/cfg','trusted',windows,true);
  assert.match(human,/配置目录 \/cfg 下，你自己开的 3 个 Codex 窗口在插件更新或信任之前就已打开.*在窗口里再信任一次也没用.*nxbridge 不会动这些窗口/);
  assert.match(human,/- 「甲」（\/w\/a）还在用旧版 hooks：等它空闲后退出，再运行 codex resume s-1。/);
  assert.match(human,/- 「乙」可能还在用旧版 hooks（没报这个错就不用管）：退出这个窗口，等 Codex 共用后台卸载这个会话（.*）后再运行 codex resume s-2，一般就不再报错；恢复后还报错说明还没卸载.*这条提示要等这个后台进程结束才会消失/);
  assert.match(human,/由你重启这个后台，再按会话 ID s-3 恢复（后台进程结束后这条提示自动消失）/);
  assert.match(human,/- 「丙」可能还在用旧版 hooks（没报这个错就不用管）：它在 Codex 的共用后台（后台进程 77）里运行，后台本身重新加载或重启后才会用上新插件，nxbridge 不会替你操作：.*由你重启这个后台，再按会话 ID s-3 恢复/);
  assert.match(human,/要它空闲、且没有别的窗口或程序还连着/);
  assert.doesNotMatch(human,/先在 \/hooks 里信任/);assert.match(staleUserWindowsMessage('/cfg','required',windows,true),/先在 \/hooks 里信任 nxbridge，再按下面处理/);
  const ai=staleUserWindowsMessage('/cfg','required',windows);

  assert.doesNotMatch(ai.replace(/[甲乙丙]/g,''),/\p{Script=Han}/u);
  assert.match(ai,/re-trust hooks in \/hooks first.*possible = inferred.*don't run yourself: 甲 \(\/w\/a\): when idle exit, then run codex resume s-1; 乙 \[possible\]: exit it; codex shared backend unloads the session only when idle with no other client attached.*丙 \[possible\]: runs in codex shared backend \(backend pid 77\).*nxbridge won't do it/);
  const group={scope:'config',code:'hooks_restart_required',owner:'user',tier:1,config_home:'/cfg',trust:'required',user_windows:windows,message:'ai'};
  const text=formatGlobalStatus({pairs:[],peers:[],messages:[],questions:[],capabilities:{integrationIssues:[configIssue,group,{...group}]}});
  assert.equal(text.match(/你自己开的 3 个 Codex 窗口/g)?.length,1);assert.doesNotMatch(text,/「丙」：退出后用原会话 ID 恢复/);
  assert.match(text,/Codex 配置目录 \/cfg 里 nxbridge 的 hooks 还没信任/);
  assert.equal(isStaleUserWindows({scope:'runtime',code:'hooks_restart_required',user_windows:windows}),false);

  const variant=formatGlobalStatus({pairs:[],peers:[],messages:[],questions:[],capabilities:{integrationIssues:[configIssue,{...group,config_home:'/cfg/'}]}});
  assert.equal(variant.match(/你自己开的 3 个 Codex 窗口/g)?.length,1);assert.doesNotMatch(variant,/「丙」：退出后用原会话 ID 恢复/);
  assert.equal(configHomeKey('C:'+String.fromCharCode(92)+'Users','win32'),configHomeKey('c:'+String.fromCharCode(92)+'users','win32'));
});

test('用户旧窗口记录读不了：只说列不出窗口，不说后台自动重启坏了',()=>{
  const human=hookRefreshUnavailableMessage('user_records_invalid','/u.json',true),ai=hookRefreshUnavailableMessage('user_records_invalid','/u.json');
  assert.match(human,/你自己的 Codex 窗口.*读不了（\/u\.json）.*后台 Codex 的自动重启和消息投递不受影响/);assert.doesNotMatch(human,/已停用|暂停/);
  assert.match(ai,/bg auto-restart \+ delivery unaffected/);assert.doesNotMatch(ai,/\p{Script=Han}/u);
  const text=formatGlobalStatus({pairs:[],peers:[],messages:[],questions:[],capabilities:{integrationIssues:[{scope:'config',code:'hooks_refresh_unavailable',owner:'user',tier:1,reason:'user_records_invalid',file:'/u.json',message:'ai'}]}});
  assert.match(text,/旧窗口清单可能不全/);assert.doesNotMatch(text,/列不出/);

  const quarantined=hookRefreshUnavailableMessage('user_records_quarantined','/q.json',true);
  assert.match(quarantined,/另存到了 \/q\.json，旧窗口清单可能漏掉个别窗口.*确认不需要这个文件后把它删掉，这条提示就会消失/);
  assert.match(hookRefreshUnavailableMessage('user_records_quarantined','/q.json'),/set aside at \/q\.json.*don't delete it yourself/);
  const busy=hookRefreshUnavailableMessage('user_records_busy','/u.json',true);
  assert.match(busy,/被占用了较长时间.*占用解除后会自动恢复/);assert.doesNotMatch(busy,/读不了|损坏/);
  for(const reason of ['user_records_quarantined','user_records_busy'] as const){assert.equal(hookRefreshUnavailableReason(reason),reason);assert.doesNotMatch(hookRefreshUnavailableMessage(reason,'/f'),/\p{Script=Han}/u);}
  assert.equal(hookRefreshUnavailableReason('other'),'records_invalid');
});
