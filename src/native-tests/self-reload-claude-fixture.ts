import { overrideEnvironment } from '../tests/support/environment.js';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import { temporaryDirectory } from '../tests/support/temporary.js';
import {preparePlugins} from '../install/setup.js';
import {brokerCall,ensureBroker} from '../ipc/ipc.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {resolveCli,runCli} from '../process/host-command.js';
import {processIdentity,type ProcessIdentity} from '../process/process.js';
import {ownedProcessState} from '../process/process-stop.js';
import {MOD_REVISION} from '../mod-revision.js';
import {NativeTerminal} from './terminal-fixture.js';
import {stripVTControlCharacters} from 'node:util';

type Scenario='reload'|'recovery-tool'|'background-shell'|'completed-agent';
type ShellTask={id:string;type:'shell';status:'running'};
const shellLaunchId='native-reload-shell-launch',shellStopId='native-reload-shell-stop',findStopId='native-reload-find-task-stop';
const agentLaunchId='native-reload-agent-launch',agentPrompt='NXBRIDGE_NATIVE_AGENT_FIXTURE_INPUT',agentAnswer='NXBRIDGE_NATIVE_AGENT_FIXTURE_COMPLETED';

export async function verifyClaudeSelfReload(t:TestContext,scenario:Scenario):Promise<void>{
  const recoveryOnly=scenario==='recovery-tool',backgroundShell=scenario==='background-shell',completedAgent=scenario==='completed-agent';
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),claudehome=path.join(root,'claude'),codexhome=path.join(root,'codex');
  for(const directory of [home,claudehome,codexhome])mkdirSync(directory,{recursive:true});
  const shellScript='nxbridge-native-reload-shell.mjs',shellCommand='node '+shellScript;
  const shellPidFile=path.join(root,'shell.pid'),shellStopFile=path.join(root,'shell.stop'),nativeStops=path.join(root,'native-stops.jsonl');
  const observer=path.join(root,'observe-native-stop.mjs');
  let job:ProcessIdentity|undefined,shellTask:ShellTask|undefined,agentRequests=0;
  const stopSnapshots=():{sessionId:string;promptId?:string;tasks:{id:string;type:string;status:string}[]}[]=>existsSync(nativeStops)
    ?readFileSync(nativeStops,'utf8').split('\n').slice(0,-1).map(line=>JSON.parse(line)):[];
  if(backgroundShell){

    writeFileSync(path.join(root,shellScript),`import {existsSync,writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(shellPidFile)},String(process.pid)+'\\n');
const watch=setInterval(()=>{if(existsSync(${JSON.stringify(shellStopFile)}))process.exit(0);},100);
setTimeout(()=>{clearInterval(watch);},140000);
`,'utf8');
  }
  if(backgroundShell||completedAgent){

    writeFileSync(observer,`import {appendFileSync} from 'node:fs';
let raw='';for await(const chunk of process.stdin)raw+=chunk;
const {hook_event_name,session_id,prompt_id,background_tasks}=JSON.parse(raw);
if(hook_event_name==='Stop'&&Array.isArray(background_tasks))appendFileSync(${JSON.stringify(nativeStops)},
  JSON.stringify({sessionId:session_id,promptId:prompt_id,tasks:background_tasks.map(({id,type,status})=>({id,type,status}))})+'\\n');
`,'utf8');
  }
  const requests:any[]=[],errors:string[]=[],discovery:Record<string,string>={};let phase='init',terminal:NativeTerminal|undefined,passed=false;
  const model=http.createServer(async(req,res)=>{try{
    let raw='';for await(const chunk of req)raw+=chunk;
    if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":1,"data":[]}');return;}
    const body=JSON.parse(raw);requests.push({phase,body});
    const tools=body.tools??[];
    for(const name of ['reload_plugins','config','checkpoint','read_messages','recover_partner','choose_partner','set_enabled','answer_question','select_partner']){const tool=tools.find((item:any)=>item.name==='mcp__nxbridge__'+name);discovery[name]=tool?(tool.defer_loading===true?'deferred':'loaded'):(discovery[name]??'absent');}
    const agentChild=completedAgent&&phase==='init'&&/haiku/i.test(body.model)&&JSON.stringify(body.messages).includes(agentPrompt);
    if(agentChild)agentRequests++;
    const text=agentChild?agentAnswer:'SELF_RELOAD_DONE_'+phase,id='reload-'+requests.length;
    const content=(body.messages??[]).flatMap((message:any)=>Array.isArray(message.content)?message.content:[]);
    const searchId='recover-search',previewId='recover-preview',hasResult=(tool_use_id:string)=>content.some((entry:any)=>entry.type==='tool_result'&&entry.tool_use_id===tool_use_id);
    const searchReady=content.some((entry:any)=>entry.type==='tool_result'&&entry.tool_use_id===searchId&&!entry.is_error
      &&entry.content?.some((reference:any)=>reference.type==='tool_reference'&&reference.tool_name==='mcp__nxbridge__recover_partner'));
    const main=tools.some((tool:any)=>tool.name==='ListAgents');
    const control=completedAgent&&!agentChild&&main&&phase==='init'&&!hasResult(agentLaunchId)?{id:agentLaunchId,name:'Agent',
      input:{description:'验收已完成子代理后自动重载',subagent_type:'general-purpose',model:'haiku',prompt:agentPrompt,run_in_background:false}}:
      backgroundShell&&main&&phase==='init'&&!hasResult(shellLaunchId)?{id:shellLaunchId,name:'Bash',
      input:{command:shellCommand,description:'运行用于验证重载的隔离后台任务',run_in_background:true}}:
      backgroundShell&&main&&phase==='stop'&&!hasResult(shellStopId)&&tools.some((tool:any)=>tool.name==='TaskStop')?{id:shellStopId,name:'TaskStop',input:{task_id:shellTask!.id}}:
      backgroundShell&&main&&phase==='stop'&&!hasResult(shellStopId)&&!hasResult(findStopId)?{id:findStopId,name:'ToolSearch',input:{query:'select:TaskStop'}}:
      recoveryOnly&&phase==='after'&&!hasResult(searchId)?{id:searchId,name:'ToolSearch',input:{query:'select:mcp__nxbridge__recover_partner'}}:
      recoveryOnly&&phase==='after'&&searchReady&&!hasResult(previewId)?{id:previewId,name:'mcp__nxbridge__recover_partner',input:{action:'preview'}}:undefined;
    res.writeHead(200,{'content-type':'text/event-stream'});
    const events=[{type:'message_start',message:{id,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}}},{type:'content_block_start',index:0,content_block:control?{type:'tool_use',...control,input:{}}:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:control?{type:'input_json_delta',partial_json:JSON.stringify(control.input)}:{type:'text_delta',text}},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:control?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}},{type:'message_stop'}];
    for(const event of events)res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');res.end();
  }catch(error){errors.push(String(error));res.writeHead(500);res.end(String(error));}});
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const env={ENABLE_TOOL_SEARCH:'true',NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudehome,CODEX_HOME:codexhome,ANTHROPIC_API_KEY:'native-self-reload-local-only',ANTHROPIC_BASE_URL:`http://127.0.0.1:${(model.address() as any).port}`,DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    ...(backgroundShell||completedAgent?{CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:completedAgent?'1':''}:{})},restoreEnvironment=overrideEnvironment(env);
  t.after(async()=>{model.closeAllConnections();try{
    if(backgroundShell)writeFileSync(shellStopFile,'stop','utf8');
    if(!passed)t.diagnostic(JSON.stringify({phase,errors,requests:requests.length,agentRequests,discovery,tools:requests.map(request=>[request.phase,(request.body.tools??[]).filter((tool:any)=>/nxbridge|ToolSearch|Bash|TaskStop|Agent/.test(tool.name)).map((tool:any)=>tool.name.replace('mcp__nxbridge__','')+(tool.defer_loading?'*':''))]),job,shellTask,stopSnapshots:stopSnapshots(),output:terminal?.output.slice(-2500),status:await brokerCall('status',{}, {home,start:false,timeout:2000}).catch(()=>undefined)}));
    await terminal?.close();try{await brokerCall('shutdown',{releaseOwned:false},{home,start:false});}catch{}await temp.cleanup();
  }finally{await new Promise<void>(resolve=>model.close(()=>resolve()));restoreEnvironment();}});
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,implicit:'never',compatibilityWake:'strict',codexHome:codexhome,claudeHome:claudehome}),'utf8');
  writeFileSync(path.join(claudehome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,customApiKeyResponses:{approved:[env.ANTHROPIC_API_KEY.slice(-20)],rejected:[]},projects:{[root.replaceAll('\\','/')]:{hasTrustDialogAccepted:true}}}),'utf8');
  writeFileSync(path.join(claudehome,'settings.json'),JSON.stringify({crossSessionInbound:'accept',env:{ANTHROPIC_API_KEY:env.ANTHROPIC_API_KEY,ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},
    ...(backgroundShell?{permissions:{allow:['Bash('+shellCommand+')']}}:{}),
    ...(backgroundShell||completedAgent?{hooks:{Stop:[{hooks:[{type:'command',command:`node "${observer.replaceAll('\\','/')}"`,timeout:5}]}]}}:{})}),'utf8');
  const marketplace=await preparePlugins(home,{packageRoot:path.join(PACKAGE_ROOT,'publish')}),plugin=path.join(marketplace,'plugins/claude'),registerFile=path.join(plugin,'hooks/register.js'),original=readFileSync(registerFile,'utf8');
  const initialRevision=recoveryOnly?MOD_REVISION:'0000000000000000';
  const published=readFileSync(path.join(PACKAGE_ROOT,'publish/plugins/claude/hooks/register.js'));
  assert.deepEqual(readFileSync(registerFile),published);
  assert.ok(original.includes(MOD_REVISION),'发布 Mod 与测试修订号不一致');
  if(!recoveryOnly)writeFileSync(registerFile,original.replaceAll(MOD_REVISION,initialRevision),'utf8');
  await runCli('claude',['plugin','validate',plugin],{cwd:root,home,timeout:15000});(await ensureBroker(home)).close();const cli=resolveCli('claude');
  terminal=await NativeTerminal.start(root,home,cli.command,[...cli.prefix,'--plugin-dir',plugin,'--model','claude-sonnet-4-6'],root,{...process.env,TERM:'xterm-256color',COLORTERM:'truecolor'});
  const status=()=>brokerCall<any>('status',{}, {home}),wait=(predicate:()=>boolean|Promise<boolean>,reason:string)=>terminal!.wait(predicate,reason,35000);

  await wait(async()=>stripVTControlCharacters(terminal!.output).replace(/\s+/gu,'').includes('forshortcuts')&&(await status()).endpoints.some((endpoint:any)=>endpoint.modRevision===initialRevision&&endpoint.nativeDecision),'原生 Claude 启动未就绪');
  await terminal.prompt('初始化原生自行重载验收');await wait(()=>terminal!.output.includes('SELF_RELOAD_DONE_init'),'初始化轮次未结束');

  const select=requests.find(request=>request.phase==='init'&&request.body.tools?.some((tool:any)=>tool.name==='mcp__nxbridge__select_partner'))?.body.tools.find((tool:any)=>tool.name==='mcp__nxbridge__select_partner');
  assert.ok(select,'新 Claude 进程没有提供 select_partner');
  assert.deepEqual(select.input_schema.properties.model,{type:'string'});
  assert.deepEqual(select.input_schema.properties.effort,{anyOf:[{type:'string'},{type:'number',minimum:0}]});
  assert.equal(select.input_schema.properties.service_tier.type,'string');
  assert.equal(Object.hasOwn(select.input_schema.properties.service_tier,'enum'),false);
  assert.match(select.input_schema.properties.service_tier.description,/forwarded as-is.*ultrafast/);
  assert.equal(select.input_schema.additionalProperties,false);
  t.diagnostic(JSON.stringify({freshSelectPartnerProfile:true,model:select.input_schema.properties.model,effort:select.input_schema.properties.effort,serviceTier:select.input_schema.properties.service_tier}));
  const initial=await status(),c=initial.peers.find((peer:any)=>peer.host==='claude'&&peer.context);assert.ok(c);assert.ok(initial.endpoints.some((endpoint:any)=>endpoint.peerId===c.id&&endpoint.modRevision===initialRevision));
  const runningTasks=()=>stopSnapshots().filter(stop=>stop.sessionId===c.sessionId)
    .flatMap(stop=>stop.tasks.filter((task):task is ShellTask=>task.type==='shell'&&task.status==='running'&&typeof task.id==='string'));
  if(backgroundShell){
    await wait(async()=>{
      shellTask=runningTasks().at(-1);
      const pid=existsSync(shellPidFile)?Number(readFileSync(shellPidFile,'utf8')):0;
      if(!shellTask||!Number.isSafeInteger(pid)||pid<1)return false;
      const confirmed=requests.some(request=>(request.body.messages??[])
        .flatMap((message:any)=>Array.isArray(message.content)?message.content:[])
        .some((entry:any)=>entry.type==='tool_result'&&entry.tool_use_id===shellLaunchId&&!entry.is_error&&
          JSON.stringify(entry.content).includes(shellTask!.id)));
      if(!confirmed)return false;
      const current=await status();
      if(!current.endpoints.some((endpoint:any)=>endpoint.peerId===c.id&&endpoint.active&&endpoint.nativeBackground?.tasks>0))return false;
      job=await processIdentity(pid);
      return true;
    },'没有观察到实际运行的 Bash 子进程和 Stop shell 任务回执');
    assert.equal(await ownedProcessState(job!),'alive');
  }
  if(completedAgent){
    assert.ok(agentRequests>0,'官方 Agent 未发出独立模型请求');
    const parentResult=requests.some(({phase,body})=>phase==='init'&&
      body.tools?.some((tool:any)=>tool.name==='ListAgents')&&(body.messages??[])
        .flatMap((message:any)=>Array.isArray(message.content)?message.content:[])
        .some((entry:any)=>entry.type==='tool_result'&&entry.tool_use_id===agentLaunchId&&!entry.is_error&&
          JSON.stringify(entry.content).includes(agentAnswer)));
    assert.ok(parentResult,'根轮次没有收到真实 Agent 完成结果');
    await wait(async()=>{
      const current=await status();
      return stopSnapshots().some(stop=>stop.sessionId===c.sessionId&&typeof stop.promptId==='string')&&
        current.endpoints.some((endpoint:any)=>endpoint.peerId===c.id&&endpoint.active&&endpoint.modRevision===initialRevision&&
          endpoint.nativeHealth?.state==='ready'&&endpoint.nativeHealth.completion==='completed'&&
          endpoint.nativeBackground?.tasks===0&&endpoint.nativeBackground.crons===0);
    },'Agent 完成后原生会话未发布 Stop 和根轮次的完成状态');
    t.diagnostic(JSON.stringify({actualAgentRequests:agentRequests,rootToolResult:true,nativeStop:true}));
  }

  await wait(async()=>(await status()).endpoints.some((endpoint:any)=>endpoint.peerId===c.id&&endpoint.nativeDecision?.bash==='ask'&&!endpoint.nativeDecision.rule),'普通模式的引擎判定没有登记为 ask');
  const native=await processIdentity(process.pid),x=await brokerCall<any>('register',{host:'codex',sessionId:'self-reload-counterpart',cwd:root,kind:'root',permission:'prompting',endpoint:{mode:'embedded',address:'',epoch:'counterpart',pid:native.pid,procStart:native.startedAt}},{home});await brokerCall('pair',{claude:c.id,codex:x.id},{home});

  if(!recoveryOnly){
    const beforeReload=requests.length;phase='reload';writeFileSync(registerFile,published);
    await wait(async()=>{const current=await status();return current.endpoints.some((endpoint:any)=>endpoint.peerId===c.id&&endpoint.active&&endpoint.modRevision===MOD_REVISION&&endpoint.pid===terminal!.identity.pid&&endpoint.procStart===terminal!.identity.startedAt)&&!current.capabilities.integrationIssues.some((issue:any)=>issue.peerId===c.id&&issue.code==='mod_stale');},'实际插件没有在原进程重载为当前修订号');
    assert.equal(requests.length,beforeReload,'自动重载不应额外调用模型');
    if(job)assert.equal(await ownedProcessState(job),'alive','重载期间不应停止 Bash 子进程');
  }

  t.diagnostic(JSON.stringify({discovery}));
  for(const name of ['answer_question','select_partner'])assert.equal(discovery[name],'loaded',name+' 应常驻');
  assert.equal(discovery.recover_partner,'absent','回收工具不能在首次请求时预加载');
  phase='after';const offset=terminal.output.length;await terminal.prompt('重载后继续原任务');await wait(()=>terminal!.output.slice(offset).includes('SELF_RELOAD_DONE_after'),'重载后原生模型无法继续');
  if(completedAgent)assert.ok(requests.some(({phase,body})=>phase==='after'&&body.tools?.some((tool:any)=>tool.name==='ListAgents')&&
    JSON.stringify(body.messages).includes(agentAnswer)),'重载后的真实根轮次没有保留 Agent 完成结果');
  if(recoveryOnly){
    const learned=requests.filter(request=>request.phase==='after').flatMap(request=>request.body.messages??[])
      .flatMap((message:any)=>Array.isArray(message.content)?message.content:[]);
    assert.ok(learned.some((entry:any)=>entry.type==='tool_result'&&entry.tool_use_id==='recover-search'&&!entry.is_error
      &&entry.content?.some((reference:any)=>reference.type==='tool_reference'&&reference.tool_name==='mcp__nxbridge__recover_partner')));
    assert.ok(learned.some((entry:any)=>entry.type==='tool_result'&&entry.tool_use_id==='recover-preview'&&!entry.is_error&&/incident/.test(JSON.stringify(entry.content))));
  }
  if(job){
    assert.equal(await ownedProcessState(job),'alive','下一真实轮次后，重载前的 Bash 代次必须仍存活');
    phase='stop';
    await terminal.prompt('用 TaskStop 结束本测试后台任务');
    await wait(async()=>{
      const confirmed=requests.filter(request=>request.phase==='stop').some(request=>(request.body.messages??[])
        .flatMap((message:any)=>Array.isArray(message.content)?message.content:[])
        .some((entry:any)=>entry.type==='tool_result'&&entry.tool_use_id===shellStopId&&!entry.is_error));
      return confirmed&&await ownedProcessState(job!)==='dead';
    },'原生 TaskStop 未结束本测试的后台 Bash');
    t.diagnostic(JSON.stringify({shellTask,shellPid:job.pid,shellAliveAcrossReload:true,nativeTaskStop:true}));
  }
  assert.deepEqual(readFileSync(registerFile),published);
  const after=await status();assert.equal(after.peers.find((peer:any)=>peer.id===c.id)?.sessionId,c.sessionId);assert.ok(after.endpoints.some((endpoint:any)=>endpoint.peerId===c.id&&endpoint.active&&endpoint.pid===terminal!.identity.pid));assert.equal(after.messages.length,0);assert.equal(errors.length,0);passed=true;
  t.diagnostic(JSON.stringify({nativePid:terminal.identity.pid,automaticReload:!recoveryOnly,deferredRecovery:recoveryOnly,
    ...(completedAgent?{completedAgent:true}:{}),newRevision:MOD_REVISION,sameSession:true,nextTurn:true,ordinaryMessages:0,realModelCalls:0}));
}
