import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,rmdirSync,writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {stringify} from 'smol-toml';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter,connectAppServer} from '../hosts/codex/adapter.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {captureCodexHookRefresh,publishCodexHookRefresh} from '../hosts/codex/codex-hook-refresh.js';
import {planCodexResume,readSessionProfile} from '../hosts/codex/codex-session-profile.js';
import type {CodexRestartTiming} from '../hosts/codex/codex-restart-timing.js';
import {configClient} from '../hosts/codex/stdio-codex.js';
import {managedRuntimes,runtimeFor} from '../hosts/managed-runtimes.js';
import {ensureHome,removeOwnedSocket} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import type {RpcClient,RpcRequestOptions} from '../ipc/rpc.js';
import {installedCacheDirectories} from '../install/installation.js';
import {preparePlugins} from '../install/setup.js';
import {processIdentity} from '../process/process.js';
import {ownedProcessState} from '../process/process-stop.js';
import {resolveCli,runCli} from '../process/host-command.js';
import {atomicJson,readJson} from '../shared/files.js';
import {BridgeError} from '../shared/errors.js';
import {ownedSocketDirectory} from '../shared/local-paths.js';
import {CLI_PATH,PACKAGE_ROOT} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {Store} from '../storage/store.js';
import {overrideEnvironment} from '../tests/support/environment.js';
import {FakeAdapter} from '../tests/support/fake-adapter.js';
import {releaseNativeTestLaunches} from '../tests/support/native-launch.js';
import {registration} from '../tests/support/registration.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import {readModelBody} from './model-http-fixture.js';

for(const scenario of [{name:'零延迟卸载',unloadDelaySecs:0,loaded:false},{name:'非零延迟仍加载',unloadDelaySecs:900,loaded:true}])
test('空闲自有根线程无订阅时可显式重启及刷新 hooks：'+scenario.name,{timeout:170000},async t=>{
  const temp=temporaryDirectory(),cwd=temp.directory,home=path.join(cwd,'bridge'),codexHome=path.join(cwd,'codex');
  mkdirSync(codexHome);
  const restore=overrideEnvironment({NXBRIDGE_HOME:home,CODEX_HOME:codexHome,CLAUDE_CONFIG_DIR:path.join(cwd,'claude'),OPENAI_API_KEY:'isolated-idle-restart'});
  const launcher=path.join(cwd,'keep-loaded-codex.mjs'),official=resolveCli('codex',process.env.NXBRIDGE_TEST_CODEX_BINARY);
  if(scenario.loaded){


    writeFileSync(launcher,`import{spawn}from'node:child_process';
const args=process.argv.slice(2);for(let i=args.length-1;i>0;i--)if(args[i]==='thread_unload_delay_secs=0'&&args[i-1]==='-c')args.splice(i-1,2);
const child=spawn(${JSON.stringify(official.command)},${JSON.stringify(official.prefix)}.concat(args),{stdio:'inherit',windowsHide:true});
child.once('error',error=>{console.error(error);process.exitCode=1;});child.once('exit',code=>{process.exitCode=code??1;});
`,'utf8');
  }
  const config={...DEFAULT_CONFIG,codexHome,...(scenario.loaded?{codexCommand:[process.execPath,launcher]}:
    process.env.NXBRIDGE_TEST_CODEX_BINARY?{codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY}:{})};
  const adapter=new CodexAdapter(config,home),store=new Store(':memory:');
  const agy=new AgyAdapter(home,{},async()=>{throw new Error('此测试不启动 AGY。');});
  const owner=await processIdentity(process.pid);
  const broker=new Broker(store,config,{codex:adapter,claude:new FakeAdapter(),agy} as unknown as Adapters,home,[],
    {entry:CLI_PATH,generation:owner.startedAt,windowsIndependent:true});
  broker.installRoomSupport();
  const clients:RpcClient[]=[],addresses=new Set<string>(),requests:any[]=[];
  let listener:Awaited<ReturnType<typeof listenBroker>>|undefined;
  let modelError:unknown;
  const model=http.createServer(async(req,res)=>{
    try{
      const body=await readModelBody(req);
      if(!req.url?.includes('/responses')){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');return;}
      requests.push(JSON.parse(body.toString('utf8')));
      const id='idle-restart-'+requests.length,item={type:'message',id:'answer-'+id,role:'assistant',status:'completed',content:[{type:'output_text',text:'隔离持久答案 '+requests.length}]};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const event of [{type:'response.created',response:{id,status:'in_progress',output:[]}},
        {type:'response.output_item.added',output_index:0,item},{type:'response.output_item.done',output_index:0,item},
        {type:'response.completed',response:{id,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:10,total_tokens:20}}}])
        res.write('data: '+JSON.stringify(event)+'\n\n');
      res.end();
    }catch(error){modelError=error;res.writeHead(500);res.end(String(error));}
  });
  t.after(async()=>{
    for(const client of clients)client.close();
    try{
      await broker.stop(false);await listener?.close();adapter.close();
      for(const {value} of managedRuntimes(home))addresses.add(value.endpoint);
      assert.deepEqual(await releaseNativeTestLaunches(home),[]);
      for(const address of addresses)await removeOwnedSocket(home,address);
      const sockets=ownedSocketDirectory(home);
      if(sockets!==path.join(home,'run')&&existsSync(sockets))rmdirSync(sockets);
    }finally{
      store.close();model.closeAllConnections();if(model.listening)await new Promise<void>(resolve=>model.close(()=>resolve()));
      restore();await temp.cleanup();
    }
  });
  const wait=async(stage:string,check:()=>boolean|Promise<boolean>,budget=25000)=>{
    const until=performance.now()+budget;
    while(!await check()){
      if(modelError)throw modelError;
      if(performance.now()>=until){
        const hooks=(broker as unknown as {codexHooks:{configIssues():unknown;runtimeIssues():unknown}}).codexHooks;
        t.diagnostic(JSON.stringify({stage,peers:store.peers().map(peer=>({id:peer.id,owner:peer.owner,state:peer.state,pauseReason:peer.pauseReason})),
          endpoints:store.endpoints().map(endpoint=>({peerId:endpoint.peerId,active:endpoint.active,mode:endpoint.mode,interactive:endpoint.nativeSession?.interactive})),
          configIssues:hooks.configIssues(),runtimeIssues:hooks.runtimeIssues(),events:store.events(0,10000).filter(event=>/hooks|restart|failed/.test(String(event.type))).slice(-8)}));
        assert.fail('隔离空闲重启超时：'+stage);
      }
      await delay(50);
    }
  };
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const marker=path.join(cwd,'mcp-version'),mcp=path.join(cwd,'idle-mcp.mjs');
  writeFileSync(marker,'IDLE_MCP_0','utf8');
  writeFileSync(mcp,`import{readFileSync}from'node:fs';
import{McpServer}from ${JSON.stringify(pathToFileURL(path.join(PACKAGE_ROOT,'node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js')).href)};
import{StdioServerTransport}from ${JSON.stringify(pathToFileURL(path.join(PACKAGE_ROOT,'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')).href)};
const marker=readFileSync(process.argv[2],'utf8');const server=new McpServer({name:'idle-restart',version:'1.0.0'},{instructions:marker+'_INSTRUCTIONS'});
server.registerTool('version',{description:marker+'_TOOL',inputSchema:{}},async()=>({content:[{type:'text',text:marker}]}));
await server.connect(new StdioServerTransport());
`,'utf8');
  const writeConfig=(modelName='gpt-5.1-codex',effort='low')=>{
    const text=stringify({model:modelName,model_reasoning_effort:effort,model_provider:'idle_restart',thread_unload_delay_secs:scenario.unloadDelaySecs,
      approval_policy:'never',sandbox_mode:'read-only',web_search:'disabled',check_for_update_on_startup:false,analytics:{enabled:false},
      features:{hooks:true,apps:false,plugins:true,remote_plugin:false,plugin_discovery_prefetch:false,daemon_auto_start:false,
        code_mode:{enabled:false},non_prefixed_mcp_tool_names:{enabled:true,server_names:['idle_probe']}},
      model_providers:{idle_restart:{name:'隔离空闲重启',base_url:`http://127.0.0.1:${(model.address() as {port:number}).port}/v1`,wire_api:'responses',requires_openai_auth:false,request_max_retries:0,stream_max_retries:0}},
      mcp_servers:{idle_probe:{command:process.execPath,args:[mcp,marker]}},
    });
    writeFileSync(path.join(codexHome,'config.toml'),text,'utf8');return text;
  };
  writeConfig();await ensureHome(home);atomicJson(path.join(home,'config.json'),config);
  listener=await listenBroker(home,(method,params)=>broker.dispatch(method,params));
  const marketplace=await preparePlugins(home,{packageRoot:path.join(PACKAGE_ROOT,'publish'),launcher:CLI_PATH});
  const pluginOptions={config,home,cwd,timeout:30000};
  await runCli('codex',['plugin','marketplace','add',marketplace,'--json'],pluginOptions);
  await runCli('codex',['plugin','add','nxbridge@nxbridge-local','--json'],pluginOptions);
  const cached=installedCacheDirectories(codexHome,'codex');assert.equal(cached.length,1);
  const trustHooks=async()=>{
    const client=await configClient(config,home);
    try{
      const listed=await client.request('hooks/list',{cwds:[cwd]});
      const hooks=(listed.data??[]).flatMap((row:{hooks:any[]})=>row.hooks).filter((hook:any)=>hook.pluginId==='nxbridge@nxbridge-local');
      assert.ok(hooks.length>0);

      await client.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:Object.fromEntries(hooks.map((hook:any)=>[hook.key,{enabled:true,trusted_hash:hook.currentHash}])),mergeStrategy:'replace'}],filePath:path.join(codexHome,'config.toml')},{mutation:true});
    }finally{await client.close();}
    const verified=await configClient(config,home);
    try{
      const listed=await verified.request('hooks/list',{cwds:[cwd]}),own=(listed.data??[]).flatMap((row:{hooks:any[]})=>row.hooks).filter((hook:any)=>hook.pluginId==='nxbridge@nxbridge-local'&&hook.enabled!==false);
      assert.ok(own.length>0&&own.every((hook:any)=>hook.trustStatus==='trusted'||hook.trustStatus==='managed'),'新的原生控制进程必须确认隔离 hooks 已可信');
    }finally{await verified.close();}
  };
  await trustHooks();
  const placeholder=store.placeholder('codex',cwd);
  broker.profiles.set(placeholder,{model:'gpt-5.1-codex',effort:'low',serviceTier:'standard'});

  const peer=store.adopt(placeholder.id,await adapter.create(placeholder,undefined,undefined,'prompting'));
  assert.equal(store.peer(peer.id).owner,'nxbridge');
  const partner=store.register(registration('claude','idle-restart-counterpart',{cwd})),room=store.rooms.create([partner.id,peer.id]);
  let endpoint=store.endpoint(peer.id)!,rpc=await adapter.attach(store.peer(peer.id),endpoint);
  addresses.add(endpoint.address);
  const runTurn=async(text:string)=>{
    const expected=requests.length+1,completed=new Set<string>();
    const onNative=(message:{method?:string;params?:any})=>{if(message.method==='turn/completed')completed.add(message.params.turn.id);};
    rpc.on('notification',onNative);
    try{
      const result=await rpc.request('turn/start',{threadId:peer.sessionId,input:[{type:'text',text}]},{mutation:true});
      await wait('原生轮次结束',()=>requests.length===expected&&completed.has(result.turn.id)&&
        (store.peer(peer.id).state==='ready'||store.peer(peer.id).state==='paused'&&store.peer(peer.id).pauseReason==='interrupted'));
    }finally{rpc.off('notification',onNative);}
  };
  await runTurn('生成初始持久答案。');await broker.pump();
  const original=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false}),file=original.thread.path;
  let originalProfile=await readSessionProfile(file,peer.sessionId!);
  await wait('原生设置与答案落盘',async()=>{
    originalProfile=await readSessionProfile(file,peer.sessionId!);
    return originalProfile.verified&&originalProfile.complete&&readFileSync(file,'utf8').includes('隔离持久答案 1');
  });
  const originalPlan=planCodexResume(peer.sessionId!,originalProfile,cwd,{exact:true});
  const history=readFileSync(file),initialSettings=originalProfile.settings;
  assert.equal(initialSettings.model,'gpt-5.1-codex');assert.equal(initialSettings.reasoningEffort,'low');
  const trace:{method:string;threadId?:string}[]=[];
  for(const [index,kind] of ['explicit','hooks_refresh'].entries())await t.test(kind==='explicit'?'显式重启':
    scenario.loaded?'真实 hooks 自动调度保留暂停与失败退避':'真实 hooks 自动调度与失败退避',{timeout:95000},async()=>{
    const paused=scenario.loaded&&kind==='hooks_refresh';
    endpoint=store.endpoint(peer.id)!;rpc=await adapter.connect(endpoint.address);
    const before=runtimeFor(home,{peerId:peer.id})!.value,beforeCalls=requests.length;
    let maintenanceFailureFact=false;
    const observer=await connectAppServer(endpoint.address,config,undefined,home,{readOnly:true});clients.push(observer);
    const loaded=async()=>(await observer.request('thread/loaded/list',{limit:100})).data.includes(peer.sessionId);
    assert.equal((await observer.request('config/read',{cwd})).config.thread_unload_delay_secs,scenario.unloadDelaySecs);
    if(adapter.hasSubscription(store.peer(peer.id),endpoint))await adapter.release(store.peer(peer.id),endpoint);
    await wait(scenario.loaded?'退订后根线程继续加载':'根线程真正卸载',async()=>await loaded()===scenario.loaded);
    if(paused){
      store.rooms.setPaused(room.id,true);store.updatePeer(peer.id,{state:'paused',pauseReason:'interrupted'});
    }
    assert.equal(adapter.hasSubscription(store.peer(peer.id),endpoint),false);
    if(scenario.loaded)await assert.rejects(rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false}),
      {code:'owned_subscription_waiting'},'维护接回之前必须真的没有物理订阅，暂停投递本身不能代替真实退订');
    const request=rpc.request.bind(rpc),traced=t.mock.method(rpc,'request',(method:string,params?:{threadId?:string},options?:RpcRequestOptions)=>{
      trace.push({method,threadId:params?.threadId});return request(method,params,options);
    });
    try{
      trace.length=0;
      for(let pass=0;pass<3;pass++)await broker.pump();
      assert.equal(await loaded(),scenario.loaded);assert.equal(adapter.hasSubscription(store.peer(peer.id),endpoint),false);
      assert.equal(trace.filter(call=>call.method==='thread/resume').length,0,'纯空闲巡检不能冷恢复原线程');
      assert.equal(requests.length,beforeCalls);assert.deepEqual(store.rooms.history(room.id),[]);
      assert.equal(store.restartUnsettled(peer.id),undefined);assert.equal(store.rooms.pendingGroupActivity(peer.id).length,0);
      const nextMarker='IDLE_MCP_'+(index+1);writeFileSync(marker,nextMarker,'utf8');
      if(kind==='hooks_refresh'){
        const hooksFile=path.join(cached[0]!,'hooks','hooks.json'),definition=readJson<{hooks:{SessionEnd:{hooks:{timeout:number}[]}[]}}>(hooksFile);
        definition.hooks.SessionEnd[0]!.hooks[0]!.timeout++;atomicJson(hooksFile,definition);
        await trustHooks();
        publishCodexHookRefresh(home,captureCodexHookRefresh(home,codexHome,randomUUID()));
      }
      const changedConfig=readFileSync(path.join(codexHome,'config.toml'),'utf8');
      if(kind==='explicit'){
        const result=await broker.dispatch('codex.restart',{peer_id:peer.id}) as {restarted:boolean;session_id:string;pid:number;old_pid:number};
        assert.equal(result.restarted,true);assert.equal(result.session_id,peer.sessionId);assert.equal(result.old_pid,before.pid);
      }else{
        let aborted=false,abortedAt=0;
        const attach=adapter.attach.bind(adapter),readiness=adapter.hookRestartReadiness.bind(adapter),attempts=t.mock.method(adapter,'restart');
        const readinessChecks:{ready:boolean;subscribed:boolean}[]=[];
        const checked=t.mock.method(adapter,'hookRestartReadiness',async(...args:Parameters<typeof adapter.hookRestartReadiness>)=>{
          const subscribed=adapter.hasSubscription(args[0],args[1]),result=await readiness(...args);
          readinessChecks.push({ready:result.ready,subscribed});return result;
        });
        const abortOnce=t.mock.method(adapter,'attach',async(...args:Parameters<typeof adapter.attach>)=>{
          const connected=await attach(...args);
          if(!aborted&&args[0].id===peer.id&&args[1].runtimeId===before.id){
            assert.equal(adapter.hasSubscription(store.peer(peer.id),args[1]),!paused,'暂停房间仍须禁止正常投递');
            if(paused){

              const current=await connected.request('thread/read',{threadId:peer.sessionId,includeTurns:false});
              assert.equal(current.thread.id,peer.sessionId);assert.notEqual(current.thread.status?.type,'notLoaded');
            }
            assert.equal(await loaded(),true,'真实恢复回执后线程必须仍由原连接保持订阅');
            aborted=true;abortedAt=performance.now();
            throw new BridgeError('history_not_persisted','隔离测试：真实接回后的一次停止前核验失败');
          }
          return connected;
        });
        try{
          await wait('实际 hooks 接回后中止',async()=>{
            await broker.pump();
            return aborted&&store.events(0,10000).some(event=>event.type==='codex.hooks.refresh_held'&&
              (event.data as {runtimeId:string;error:string}).runtimeId===before.id&&String((event.data as {error:string}).error).includes('隔离测试'));
          });
          const failed=store.events(0,10000).filter(event=>event.type==='codex.restart.result').map(event=>event.data as
            {error?:{message?:string;restartPhase?:string;restartMaintenanceResumeSubmitted?:boolean}}).findLast(value=>value.error?.message?.includes('隔离测试'));
          assert.equal(failed?.error?.restartPhase,'before_stop');
          assert.equal(failed?.error?.restartMaintenanceResumeSubmitted,true,'实际原生维护恢复的提交凭证必须经重启协议落盘');
          maintenanceFailureFact=true;
          assert.equal(attempts.mock.callCount(),1);assert.equal(runtimeFor(home,{peerId:peer.id})!.value.id,before.id);
          const resumes=trace.filter(call=>call.method==='thread/resume').length;
          for(let pass=0;pass<3&&performance.now()-abortedAt<1500;pass++){await broker.pump();await delay(50);}
          assert.ok(performance.now()-abortedAt<5000,'冷却期内的核验必须在首次五秒退避之前完成');
          assert.equal(attempts.mock.callCount(),1,'接回带来的自身进度不能绕过自动刷新冷却期');
          assert.equal(trace.filter(call=>call.method==='thread/resume').length,resumes);
          assert.equal(await ownedProcessState({pid:before.pid!,startedAt:before.procStart!}),'alive');
          await wait('实际 hooks 调度完成同会话重启',async()=>{
            await broker.pump();
            return runtimeFor(home,{peerId:peer.id})?.value.id!==before.id&&
              store.events(0,10000).some(event=>event.type==='codex.hooks.refreshed'&&(event.data as {runtimeId:string}).runtimeId===before.id);
          },50000);
          assert.deepEqual(readinessChecks[0],{ready:true,subscribed:false},'实际调度必须先准入未订阅的空闲根线程，再开始重启');
          assert.equal(attempts.mock.callCount(),2,'一次中止后只按已有冷却安排重试');
        }finally{abortOnce.mock.restore();checked.mock.restore();attempts.mock.restore();}
      }
      assert.equal(await ownedProcessState({pid:before.pid!,startedAt:before.procStart!}),'dead');
      endpoint=store.endpoint(peer.id)!;addresses.add(endpoint.address);rpc=await adapter.connect(endpoint.address);
      const after=runtimeFor(home,{peerId:peer.id})!.value;
      assert.notEqual(after.id,before.id);assert.notEqual(after.pid,before.pid);assert.notEqual(after.procStart,before.procStart);assert.equal(after.sessionId,peer.sessionId);
      assert.equal(store.peer(peer.id).owner,'nxbridge');assert.equal(store.peer(peer.id).sessionId,peer.sessionId);
      if(paused){
        assert.equal(store.peer(peer.id).state,'paused');assert.equal(store.peer(peer.id).pauseReason,'interrupted');
        assert.equal(store.rooms.room(room.id)?.paused,true);
      }
      assert.equal(adapter.hasSubscription(store.peer(peer.id),endpoint),!paused,'只有未暂停的房间才恢复正常投递许可');
      if(paused){
        const current=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});
        assert.equal(current.thread.id,peer.sessionId);assert.notEqual(current.thread.status?.type,'notLoaded');
      }
      const timing=store.events(0,10000).filter(event=>event.type==='codex.restart.timing').map(event=>event.data as CodexRestartTiming)
        .findLast(value=>value.target?.runtimeId===before.id&&value.outcome==='complete');
      assert.ok(timing);
      for(const stage of ['connect_old','profile_snapshot','stop_process']){
        assert.ok(timing.stages[stage],stage);assert.equal(timing.stages[stage]!.failed,undefined,stage);
      }
      assert.ok(timing.stages.connect_old!.lastAtMs<=timing.stages.profile_snapshot!.firstAtMs);
      assert.ok(timing.stages.profile_snapshot!.lastAtMs<=timing.stages.stop_process!.firstAtMs);
      assert.equal(requests.length,beforeCalls,'接回、准备和重启都不能启动模型轮次');
      assert.ok(readFileSync(file).subarray(0,history.length).equals(history));
      assert.deepEqual(planCodexResume(peer.sessionId!,await readSessionProfile(file,peer.sessionId!),cwd,{exact:true}).args,originalPlan.args);
      assert.equal(readFileSync(path.join(codexHome,'config.toml'),'utf8'),changedConfig);
      await wait('新 MCP 目录',async()=>JSON.stringify(await rpc.request('mcpServerStatus/list',{threadId:peer.sessionId,limit:100})).includes(nextMarker+'_TOOL'));
      await runTurn('重启后只输出隔离答案。');
      assert.equal(requests.at(-1).model,initialSettings.model);assert.equal(requests.at(-1).reasoning.effort,initialSettings.reasoningEffort);
      assert.ok(JSON.stringify(requests.at(-1)).includes(nextMarker+'_TOOL'));
      t.diagnostic(JSON.stringify({kind,sameSession:true,zeroPending:true,loadedBefore:scenario.loaded,unloadDelaySecs:scenario.unloadDelaySecs,oldPid:before.pid,newPid:after.pid,
        oldNativeResumes:trace.filter(call=>call.method==='thread/resume').length,maintenanceFailureFact,modelCallsFromRestart:0,freshMcp:nextMarker}));
    }finally{traced.mock.restore();observer.close();}
  });
});
