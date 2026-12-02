import test from 'node:test';
import assert from 'node:assert/strict';
import { formatGlobalStatus, formatStatus } from '../integration/mcp/presentation.js';
import { codexResumeCommand, hookRefreshMessage, hookRefreshUnavailableMessage, mcpCleanupMessage, userWindowReloadText } from '../hosts/codex/codex-hook-text.js';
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
  assert.equal(text.match(/后台 Codex「后台搭档」：/g)?.length,1);assert.match(text,/等 hooks 已信任、它空闲时，nxbridge 会按原会话自动重启它/);
                                      
  assert.doesNotMatch(formatGlobalStatus({pairs:[],peers:[],messages:[],questions:[],capabilities:{integrationIssues:[{code:'hooks_blocked',peerId:'x'}]}}),/hook/);
});

test('配对状态显示本配对后台的刷新进度；没完成时给出确切命令',()=>{
  const base={paired:true,self:{id:'me',name:'Claude',host:'claude',state:'ready'},partner:{id:'bg',name:'后台搭档',host:'codex',state:'ready'},pending:0,questions:[]};
  assert.match(formatStatus({...base,integrationIssues:[refresh('restarting')]}),/后台 Codex「后台搭档」：正在按原会话重启这个后台 Codex/);
  assert.match(formatStatus({...base,integrationIssues:[refresh('held')]}),/自动重启没能确认完成，已暂停给它投递.*nxbridge restart codex --member bg/);
  assert.doesNotMatch(formatStatus(base),/hooks|自动重启/);
});

test('提示文字：没有用户窗口时不附恢复说明；AI 文字不含中文',()=>{
  assert.equal(userWindowReloadText([]),undefined);
  for(const state of ['waiting_idle','restarting','blocked','held','bootstrap_required','service_outdated'] as const)assert.doesNotMatch(hookRefreshMessage(state,'cmd',false,{pid:7,image:'C:\\x\\git.exe'}),/\p{Script=Han}/u);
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
  assert.match(hookRefreshMessage('held','',true),/运行 nxbridge status 查看要执行的命令/);assert.match(hookRefreshMessage('held',''),/check nxbridge status for the command/);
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
  assert.equal(codexResumeCommand('s1',"C:\\Users\\o'k\\cx",'win32'),"$env:CODEX_HOME='C:\\Users\\o''k\\cx'; codex resume s1");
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
