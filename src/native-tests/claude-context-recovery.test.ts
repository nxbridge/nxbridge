import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { overrideEnvironment } from '../tests/support/environment.js';
import { temporaryDirectory } from '../tests/support/temporary.js';
import { FakeAdapter } from '../tests/support/fake-adapter.js';
import { Broker, type Adapters } from '../broker/coordinator.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { AgyAdapter } from '../hosts/agy/adapter.js';
import { ClaudeAdapter } from '../hosts/claude/adapter.js';
import { installedCacheDirectories } from '../install/installation.js';
import { CLAUDE_MOD_END_METHOD, CLAUDE_SESSION_END_METHOD } from '../integration/hooks/hook-client.js';
import { ensureHome } from '../ipc/home.js';
import { brokerCall, listenBroker } from '../ipc/ipc.js';
import { resolveCli } from '../process/host-command.js';
import { processIdentity } from '../process/process.js';
import { BridgeError } from '../shared/errors.js';
import { PACKAGE_ROOT } from '../shared/package-location.js';
import { Store } from '../storage/store.js';
import type { Actor, RegisterInput } from '../types.js';
import { readModelBody } from './model-http-fixture.js';
import { setupPublish } from './publish-fixture.js';
import { NativeTerminal } from './terminal-fixture.js';

test('官方 Claude：同一会话真实结束并恢复后，在空闲点重新登记且可以收发消息',{skip:process.platform!=='win32',timeout:150000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),claudeHome=path.join(root,'claude'),codexHome=path.join(root,'codex');
  for(const directory of [home,claudeHome,codexHome])mkdirSync(directory,{recursive:true});
  const warmup='NATIVE_RECOVERY_WARMUP',afterResume='NATIVE_RECOVERY_STOP',incoming='NATIVE_RECOVERY_INCOMING',reply='NATIVE_RECOVERY_REPLY',toolId='native-recovery-send';
  const requests:{text:string;result?:{is_error?:boolean}}[]=[],errors:string[]=[];
  const model=http.createServer(async(req,res)=>{
    try{
      const raw=await readModelBody(req);
      if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":1,"data":[]}');return;}
      const body=JSON.parse(raw.toString()),main=body.tools?.some((tool:{name:string})=>tool.name==='ListAgents');
      const text=JSON.stringify(body.messages??[]),result=body.messages?.flatMap((message:any)=>Array.isArray(message.content)?message.content:[])
        .find((block:any)=>block.type==='tool_result'&&block.tool_use_id===toolId);
      if(main)requests.push({text,result});
      const useTool=main&&text.includes(incoming)&&!result&&body.stream;
      const answer=main?(text.includes(afterResume)?'NATIVE_RECOVERY_DONE':'NATIVE_RECOVERY_STARTED'):
        JSON.stringify(body.system).includes('security monitor')?'<severity>0</severity>':'{"state":"done"}';
      const message={id:'msg-'+Date.now(),type:'message',role:'assistant',model:body.model,content:[{type:'text',text:answer}],stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:10,output_tokens:5}};
      if(!body.stream){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(message));return;}
      const block=useTool?{type:'tool_use',id:toolId,name:'SendMessage',input:{}}:{type:'text',text:''};
      const delta=useTool?{type:'input_json_delta',partial_json:JSON.stringify({to:'nxbridge:codex',message:reply})}:{type:'text_delta',text:answer};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const event of [{type:'message_start',message:{...message,content:[],stop_reason:null}},{type:'content_block_start',index:0,content_block:block},
        {type:'content_block_delta',index:0,delta},{type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:useTool?'tool_use':'end_turn'},usage:{output_tokens:5}},
        {type:'message_stop'}])res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
      res.end();
    }catch(error){errors.push(String(error));if(!res.headersSent)res.writeHead(500);res.end(String(error));}
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const env={NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudeHome,CODEX_HOME:codexHome,ANTHROPIC_API_KEY:'nxbridge-isolated-context-recovery',
    ANTHROPIC_BASE_URL:`http://127.0.0.1:${(model.address() as {port:number}).port}`,DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_DISABLE_BACKGROUND_TASKS:'1'};
  const restore=overrideEnvironment(env),config={...DEFAULT_CONFIG,implicit:'never' as const,compatibilityWake:'strict' as const,claudeHome,codexHome};
  let terminal:NativeTerminal|undefined,store:Store|undefined,broker:Broker|undefined,listener:Awaited<ReturnType<typeof listenBroker>>|undefined;
  let phase='安装',passed=false,injectInitialOrder=true,sessionId:string|undefined,successorStartOutput=0;
  const captures:{input:RegisterInput;operation:string;error?:string;accepted?:true}[]=[],lifecycle:{event:string;session?:string;at?:number;accepted?:boolean}[]=[];
  const recovery:{startedAt?:number;completedAt?:number;verified?:boolean}[]=[],reloadMethods:string[]=[];
  const stage=(name:string)=>{phase=name;t.diagnostic(name);};
  t.after(async()=>{
    if(!passed)t.diagnostic(JSON.stringify({phase,errors,lifecycle,recovery,reloadMethods,captures:captures.slice(-20).map(({input,operation,error,accepted})=>({
      operation,error,accepted,sessionId:input.sessionId,boundary:input.boundaryStartedAt,recovery:input.expectedContextRecovery})),
      bindings:store?.bindings.all(),requests:requests.length,terminal:terminal?.output.slice(-2500)}));
    try{try{await terminal?.close();}finally{try{await listener?.close();}finally{await broker?.stop(false);}}}
    finally{store?.close();model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));restore();await temp.cleanup();}
  });
  const projects=Object.fromEntries([root,realpathSync.native(root)].map(dir=>[dir.replaceAll('\\','/'),{hasTrustDialogAccepted:true}]));
  writeFileSync(path.join(home,'config.json'),JSON.stringify(config),'utf8');
  writeFileSync(path.join(codexHome,'config.toml'),'web_search="disabled"\n[features]\napps=false\nremote_plugin=false\n','utf8');
  writeFileSync(path.join(claudeHome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,customApiKeyResponses:{approved:[env.ANTHROPIC_API_KEY.slice(-20)],rejected:[]},projects}),'utf8');
  writeFileSync(path.join(claudeHome,'settings.json'),JSON.stringify({autoUpdatesChannel:'stable',crossSessionInbound:'accept',env:{
    ANTHROPIC_API_KEY:env.ANTHROPIC_API_KEY,ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}),'utf8');
  await ensureHome(home);
  const db=store=new Store(path.join(home,'nxbridge.db'));
  const coordinator=broker=new Broker(db,config,{claude:new ClaudeAdapter(config,home),codex:new FakeAdapter(),
    agy:new AgyAdapter(home,{},async()=>{throw new Error('隔离夹具不启动 AGY');})} as unknown as Adapters,home);
  coordinator.installRoomSupport();
  listener=await listenBroker(home,async(method,raw)=>{
    const input=raw as RegisterInput&{mod_operation?:string;started_at?:number;session_id?:string;completed_at?:number;boundary_started_at?:number;input?:{hook_event_name?:string;session_id?:string}};
    if(method==='mod.reload.attempt')reloadMethods.push(method);
    if(method==='register'&&input.host==='claude'&&input.mod_operation&&input.contextStart){
      const capture={input,operation:input.mod_operation} as typeof captures[number];captures.push(capture);

      if(injectInitialOrder){capture.error='fixture_order';throw new BridgeError('fixture_order','隔离夹具让初次 Mod 登记保持未完成。');}
      try{const result=await coordinator.dispatch(method,raw);capture.accepted=true;return result;}
      catch(error){capture.error=(error as {code?:string}).code;throw error;}
    }
    if(method===CLAUDE_MOD_END_METHOD&&injectInitialOrder){

      throw new BridgeError('fixture_order','隔离夹具让经典结束先到达。');
    }
    if(method===CLAUDE_SESSION_END_METHOD){
      const result=await coordinator.dispatch(method,raw) as {ended:boolean};
      lifecycle.push({event:'end',session:input.session_id,at:input.started_at,accepted:result.ended});return result;
    }
    if(method==='hook.client.claude'&&input.input?.hook_event_name==='SessionStart'){
      const before=db.bindings.all().find(value=>value.active&&value.sessionId===input.input?.session_id);
      const result=await coordinator.dispatch(method,raw);
      const binding=db.bindings.all().find(value=>value.active&&value.sessionId===input.input?.session_id);

      const accepted=!!binding&&!binding.transitioning&&(before?binding.lifecycleBoundaryAt===input.started_at:binding.activatedAt!>=input.started_at!);
      if(accepted&&before?.transitioning)successorStartOutput=terminal?.output.length??0;
      lifecycle.push({event:'start',session:input.input.session_id,at:input.started_at,accepted});return result;
    }
    if(method==='mod.context-recovery.check'){
      const result=await coordinator.dispatch(method,raw) as {binding?:Actor['binding']};
      recovery.push({startedAt:input.boundary_started_at,completedAt:input.completed_at,verified:!!result.binding});return result;
    }
    return coordinator.dispatch(method,raw);
  });
  await setupPublish();await coordinator.start();
  const cache=installedCacheDirectories(claudeHome,'claude');assert.equal(cache.length,1);
  const mod=path.join(cache[0]!,'hooks/register.js'),published=readFileSync(path.join(PACKAGE_ROOT,'publish/plugins/claude/hooks/register.js'));
  assert.deepEqual(readFileSync(mod),published);
  const official=resolveCli('claude');
  terminal=await NativeTerminal.start(root,home,official.command,[...official.prefix,'--model','claude-sonnet-4-6'],root,{...process.env,TERM:'xterm-256color',COLORTERM:'truecolor'});
  const wait=(check:()=>boolean,reason:string)=>terminal!.wait(check,reason,25000);


  const composerReady=(from:number,after=from)=>{
    const marks=[...terminal!.output.slice(from).matchAll(/\x1b\][02];([◐◑✳>*]) [^\x07\x1b]*(?:\x07|\x1b\\)/gu)];
    const last=marks.at(-1);
    return last!==undefined&&from+last.index>=after&&(last[1]==='✳'||last[1]==='*')&&marks.some(mark=>['◐','◑','>'].includes(mark[1]!));
  };
  stage('实际窗口首次登记与历史');
  const warmupOutput=terminal.output.length;
  await terminal.prompt(warmup);
  await wait(()=>terminal!.output.includes('NATIVE_RECOVERY_STARTED')&&captures.some(item=>item.operation==='context-start'&&item.error==='fixture_order')&&
    lifecycle.some(item=>item.event==='start'&&item.accepted===true)&&composerReady(warmupOutput),'初次真实经典登记、Mod 捕获或原生输入就绪未到达');
  const original=captures.find(item=>item.operation==='context-start')!.input;
  sessionId=original.sessionId;
  const claude=db.peersForSession('claude',sessionId).find(peer=>peer.kind==='root')!,bound=db.bindings.current(claude.id)!;
  assert.equal(bound.pid,terminal.identity.pid);assert.equal(claude.owner,'user');
  const pidRecord=()=>JSON.parse(readFileSync(path.join(claudeHome,'sessions',`${bound.pid}.json`),'utf8'));
  assert.equal(pidRecord().sessionId,sessionId);
  stage('实际窗口恢复当前会话');
  const eventsBefore=lifecycle.length,resumeOutput=terminal.output.length;
  await terminal.prompt('/resume '+sessionId);
  await wait(()=>{
    const events=lifecycle.slice(eventsBefore),end=events.findIndex(item=>item.event==='end'&&item.session===sessionId&&item.accepted===true);
    return end>=0&&events.slice(end+1).some(item=>item.event==='start'&&item.session===sessionId&&item.accepted===true);
  },'真实经典结束和同会话后继开始未完成');
  const successor=db.bindings.current(claude.id)!;
  assert.equal(successor.epoch,bound.epoch);assert.equal(successor.pid,bound.pid);assert.equal(successor.procStart,bound.procStart);
  assert.equal(successor.sessionId,sessionId);assert.equal(pidRecord().sessionId,sessionId);
  assert.ok(original.boundaryStartedAt!<successor.contextEndAt!&&successor.contextEndAt!<successor.lifecycleBoundaryAt!);
  assert.ok(successorStartOutput>resumeOutput);
  await wait(()=>composerReady(resumeOutput,successorStartOutput),'同会话恢复完成后输入框未重新就绪');
  injectInitialOrder=false;
  const codexIdentity=await processIdentity(process.pid),codex=db.register({host:'codex',sessionId:'native-context-recovery-counterpart',cwd:root,name:'隔离 Codex 搭档',kind:'root',permission:'prompting',state:'ready',
    endpoint:{mode:'embedded',address:'',epoch:'local-fixture',pid:process.pid,procStart:codexIdentity.startedAt}}),pair=db.pair(claude.id,codex.id);
  const fromCodex:Actor={host:'codex',memberId:codex.id,sessionId:codex.sessionId!,callId:'native-recovery-incoming'};
  stage('真实完成后自动登记');
  await terminal.prompt(afterResume);
  await wait(()=>requests.some(item=>item.text.includes(afterResume)),'恢复后的输入没有进入原生模型轮次');
  await wait(()=>captures.some(item=>item.accepted&&item.input.expectedContextRecovery!==undefined),'新登记未通过实际 IPC 守卫');
  const recovered=captures.find(item=>item.accepted&&item.input.expectedContextRecovery!==undefined)!;
  assert.ok(captures.some(item=>item.error==='stale_context'&&item.input.boundaryStartedAt===original.boundaryStartedAt));
  assert.deepEqual(recovered.input.expectedBinding,{key:bound.key,epoch:bound.epoch});
  const completion=recovery.find(item=>item.verified);
  assert.deepEqual(recovered.input.expectedContextRecovery,{floorAt:successor.contextStartFloorAt,endedAt:successor.contextEndAt,
    startedAt:successor.contextRecoveryStartedAt,completedAt:completion?.completedAt});
  assert.ok(recovery.some(item=>item.verified&&item.startedAt===original.boundaryStartedAt&&item.completedAt!>=successor.lifecycleBoundaryAt!));
  assert.ok(recovered.input.boundaryStartedAt!>successor.lifecycleBoundaryAt!);
  await assert.rejects(coordinator.dispatch('register',original),{code:'stale_context'});
  stage('恢复后原生来信与回信');
  const sent=await brokerCall<{message_id:string}>('send',{actor:fromCodex,message:incoming},{home,start:false});
  await wait(()=>requests.some(item=>item.text.includes(incoming)&&item.result&&!item.result.is_error)&&
    ['contextObserved','responded'].includes(db.message(sent.message_id).state)&&db.messages().some(item=>item.body===reply),'恢复后的真实来信或 SendMessage 回执缺失');
  const outgoing=db.messages().filter(item=>item.body===reply);
  assert.equal(outgoing.length,1);assert.equal(outgoing[0]!.from,claude.id);assert.equal(outgoing[0]!.inReplyTo,sent.message_id);
  assert.equal(db.pairFor(claude.id)?.id,pair.id);assert.deepEqual(reloadMethods,[]);
  assert.doesNotMatch(terminal.output,/Reloaded:|Reloaded on remote/u);
  assert.deepEqual(readFileSync(mod),published);assert.deepEqual(errors,[]);passed=true;
  t.diagnostic(JSON.stringify({officialPid:bound.pid,sessionId,oldCapture:original.boundaryStartedAt,classicEnd:successor.contextEndAt,
    classicStart:successor.lifecycleBoundaryAt,cleanStop:recovery.find(item=>item.verified)?.completedAt,newCapture:recovered.input.boundaryStartedAt,
    incoming:sent.message_id,reply:outgoing[0]!.id,physicalReloads:reloadMethods.length,realModelCalls:0}));
});
