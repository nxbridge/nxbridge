import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {cpSync,existsSync,mkdirSync,readFileSync,realpathSync,rmdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {stringify} from 'smol-toml';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {readCodexThread} from '../hosts/codex/codex-evidence.js';
import {codexHookRefreshRecords} from '../hosts/codex/codex-hook-refresh.js';
import {planCodexResume,readSessionProfile} from '../hosts/codex/codex-session-profile.js';
import {configClient} from '../hosts/codex/stdio-codex.js';
import {managedRuntimes,runtimeFor} from '../hosts/managed-runtimes.js';
import {installedCacheDirectories} from '../install/installation.js';
import {preparePlugins} from '../install/setup.js';
import {commitCache} from '../install/setup-journal.js';
import {ensureHome,removeOwnedSocket} from '../ipc/home.js';
import {brokerCall,listenBroker} from '../ipc/ipc.js';
import {runCli} from '../process/host-command.js';
import {processAncestors,processDescendants,processIdentity,type ProcessIdentity} from '../process/process.js';
import {ownedProcessState} from '../process/process-stop.js';
import {ownedProcesses} from '../process/owned-processes.js';
import {configuredMcpInfrastructure,nxbridgeMcpCommands,nxbridgeRuntimeInfrastructure,ownedWindowsConsoleInfrastructure} from '../process/runtime-workload.js';
import {atomicJson,readJson} from '../shared/files.js';
import {ownedSocketDirectory} from '../shared/local-paths.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {Store} from '../storage/store.js';
import {overrideEnvironment} from '../tests/support/environment.js';
import {FakeAdapter} from '../tests/support/fake-adapter.js';
import {releaseNativeTestLaunches} from '../tests/support/native-launch.js';
import {registration} from '../tests/support/registration.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import {readModelBody} from './model-http-fixture.js';

type NativeHook={pluginId?:string;key:string;currentHash:string;trustStatus:string};
type Issue={code:string;scope:string;peerId?:string;config_home?:string;state?:string};
type Status={capabilities:{integrationIssues:Issue[]}};

test('原生 Codex 插件更新先提示信任，再自动恢复同一后台会话并保留暂停与待发消息',{timeout:170000},async t=>{
  const temp=temporaryDirectory(),cwd=realpathSync.native(temp.directory),home=path.join(cwd,'bridge'),codexHome=path.join(cwd,'codex'),claudeHome=path.join(cwd,'claude');
  for(const directory of [home,codexHome,claudeHome])mkdirSync(directory);
  const restore=overrideEnvironment({NXBRIDGE_HOME:home,CODEX_HOME:codexHome,CLAUDE_CONFIG_DIR:claudeHome,OPENAI_API_KEY:'nxbridge-local-hooks-test'});
  const config={...DEFAULT_CONFIG,codexHome,claudeHome,...(process.env.NXBRIDGE_TEST_CODEX_BINARY?{codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY}:{})};
  let calls=0,modelError:unknown,listener:Awaited<ReturnType<typeof listenBroker>>|undefined,broker:Broker|undefined,store:Store|undefined;
  const model=http.createServer(async(req,res)=>{
    try{
      const body=await readModelBody(req);
      if(!req.url?.includes('/responses')){res.setHeader('content-type','application/json');res.end('{"data":[]}');return;}
      JSON.parse(body.toString());calls++;
      const item={type:'message',id:'hook-refresh-answer',role:'assistant',status:'completed',content:[{type:'output_text',text:'刷新前持久保存的隔离答案'}]};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const event of [{type:'response.created',response:{id:'hook-refresh-response',status:'in_progress',output:[]}},
        {type:'response.output_item.added',output_index:0,item},{type:'response.output_item.done',output_index:0,item},
        {type:'response.completed',response:{id:'hook-refresh-response',status:'completed',output:[item],usage:{input_tokens:10,output_tokens:10,total_tokens:20}}}])
        res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
      res.end();
    }catch(error){modelError=error;res.writeHead(500);res.end(String(error));}
  });
  t.after(async()=>{
    try{
      await broker?.stop(false);await listener?.close();
      const addresses=managedRuntimes(home).map(record=>record.value.endpoint);
      assert.deepEqual(await releaseNativeTestLaunches(home),[]);
      for(const address of addresses)await removeOwnedSocket(home,address);
      const socketRoot=ownedSocketDirectory(home);
      if(socketRoot!==path.join(home,'run')&&existsSync(socketRoot))rmdirSync(socketRoot);
    }
    finally{store?.close();model.closeAllConnections();if(model.listening)await new Promise<void>(resolve=>model.close(()=>resolve()));restore();await temp.cleanup();}
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const configFile=path.join(codexHome,'config.toml'),codex=new CodexAdapter(config,home);
  const wrapper=path.join(cwd,'mcp-wrapper.mjs'),server=path.join(cwd,'mcp-server.mjs'),mcpLog=path.join(cwd,'mcp-processes.jsonl');
  const shimDirectory=path.join(cwd,'MCP shim with spaces'),shim=path.join(shimDirectory,'launch.cmd');
                                                      
  writeFileSync(wrapper,`import{spawn}from'node:child_process';import{appendFileSync}from'node:fs';appendFileSync(process.argv[3],JSON.stringify({role:'wrapper',pid:process.pid,parentPid:process.ppid})+'\\n');const child=spawn(process.execPath,[process.argv[2],process.argv[3]],{stdio:'inherit',windowsHide:true});child.once('exit',code=>{process.exitCode=code??0;});`,'utf8');
  writeFileSync(server,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';appendFileSync(process.argv[2],JSON.stringify({role:'server',pid:process.pid,parentPid:process.ppid})+'\\n');createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.id!==undefined)console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:m.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'isolated-wrapper',version:'1'}}:m.method==='tools/list'?{tools:[]}:m.method==='resources/list'?{resources:[]}:m.method==='resources/templates/list'?{resourceTemplates:[]}:{}}));});`,'utf8');
                                                                             
  if(process.platform==='win32'){mkdirSync(shimDirectory);writeFileSync(shim,'@echo off\r\n"'+process.execPath+'" "'+wrapper+'" %*\r\n','utf8');}
  const wrapperCommand=process.platform==='win32'?{command:shim,args:[server,mcpLog]}:{command:process.execPath,args:[wrapper,server,mcpLog]};
  writeFileSync(configFile,stringify({model:'gpt-5.1-codex',model_provider:'local_hooks_refresh',model_reasoning_effort:'low',sandbox_mode:'read-only',approval_policy:'never',
    web_search:'disabled',check_for_update_on_startup:false,analytics:{enabled:false},projects:{[cwd]:{trust_level:'trusted'}},
    features:{hooks:true,plugins:true,remote_plugin:false,plugin_discovery_prefetch:false,apps:false,daemon_auto_start:false,code_mode:{enabled:false}},
    model_providers:{local_hooks_refresh:{name:'本机插件刷新验收',base_url:'http://127.0.0.1:'+(model.address() as AddressInfo).port+'/v1',wire_api:'responses',requires_openai_auth:false,request_max_retries:0,stream_max_retries:0}},
    mcp_servers:{wrapper_fixture:wrapperCommand},
  }),'utf8');
  await ensureHome(home);atomicJson(path.join(home,'config.json'),config);
  const publish=path.join(PACKAGE_ROOT,'publish'),entry=path.join(publish,'nxbridge.mjs');
  const marketplace=await preparePlugins(home,{packageRoot:publish,launcher:entry});
  const pluginOptions={config,home,cwd,timeout:30000};
  await runCli('codex',['plugin','marketplace','add',marketplace,'--json'],pluginOptions);
  await runCli('codex',['plugin','add','nxbridge@nxbridge-local','--json'],pluginOptions);
  const caches=installedCacheDirectories(codexHome,'codex');assert.equal(caches.length,1);
  const nativeHooks=async(approve=false)=>{
    const client=await configClient(config,home);
    try{
      const result=await client.request<{data:{hooks:NativeHook[]}[]}>('hooks/list',{cwds:[cwd]});
      const hooks=result.data.flatMap(row=>row.hooks).filter(hook=>hook.pluginId==='nxbridge@nxbridge-local');
      assert.ok(hooks.length>0);
                                        
      if(approve)await client.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:Object.fromEntries(hooks.map(hook=>[hook.key,{enabled:true,trusted_hash:hook.currentHash}])),mergeStrategy:'replace'}],filePath:configFile},{mutation:true});
      return hooks;
    }finally{await client.close();}
  };
  const oldHooks=await nativeHooks(true);
  assert.ok((await nativeHooks()).every(hook=>hook.trustStatus==='trusted'||hook.trustStatus==='managed'));
  const owner=await processIdentity(process.pid),db=store=new Store(path.join(home,'nxbridge.db'));
                                               
  const service=broker=new Broker(db,config,{codex,claude:new FakeAdapter()} as unknown as Adapters,home,[],{entry,generation:owner.startedAt,windowsIndependent:true});
  listener=await listenBroker(home,(method,params)=>service.dispatch(method,params));
  const call=<T=any>(method:string,params:unknown={})=>brokerCall<T>(method,params,{home,start:false});
  const placeholder=db.placeholder('codex',cwd);
  service.profiles.set(placeholder,{model:'gpt-5.1-codex',effort:'low',serviceTier:'standard'});
  const input=await codex.create(placeholder,undefined,undefined,'bypass');
  const peer=db.adopt(placeholder.id,input),sessionId=peer.sessionId!;
  const previous=runtimeFor(home,{peerId:placeholder.id})!.value;
  assert.ok(previous.dedicated&&previous.pid&&previous.procStart);
  const mcpProof=async(native:ProcessIdentity,parent:ProcessIdentity)=>{
    try{return{recorded:await nxbridgeRuntimeInfrastructure(home,parent),configured:await configuredMcpInfrastructure(native,[wrapperCommand,...nxbridgeMcpCommands(home,'codex',codexHome)],parent)};}
    catch{return undefined;}
  };
  const partner=db.register(registration('claude','hook-refresh-partner',{cwd,endpoint:{mode:'claude-inbox',address:'fixture-partner',epoch:'fixture',pid:owner.pid,procStart:owner.startedAt}}));
  const pair=db.pair(partner.id,peer.id);
  const rpc=await codex.attach(peer,db.endpoint(peer.id)!);
  const completed=new Set<string>(),hookFailures:unknown[]=[];
  codex.on('native',({message})=>{
    if(message.method==='turn/completed')completed.add(message.params.turn.id);
    if(message.method==='hook/completed'&&message.params.run?.status==='failed')hookFailures.push(message.params.run.entries);
  });
  const turn=await rpc.request<{turn:{id:string}}>('turn/start',{threadId:sessionId,input:[{type:'text',text:'只输出隔离验收答案。'}]},{mutation:true});
  const wait=async(stage:string,predicate:()=>boolean|Promise<boolean>,budget=20000)=>{
    const end=Date.now()+budget;
    while(!await predicate()){
      if(Date.now()>=end){
        const events=db.events(0,10000).filter(event=>typeof event.type==='string'&&event.type!=='codex.restart.timing'&&/restart|hooks|failed/.test(event.type)).slice(-12);
        const last=events.findLast(event=>event.type==='codex.restart.result')?.data as {error?:{restartBlocker?:{pid:number;procStart:string}}}|undefined;
        const blocker=last?.error?.restartBlocker;
                                                 
        const observed=blocker?await processAncestors(blocker.pid,6,3000).catch(()=>[]):[];
        const chain=observed[0]?.startedAt===blocker?.procStart?observed:[];
        const nativeIndex=chain.findIndex(process=>process.pid===previous.pid&&process.startedAt===previous.procStart),parent=chain[1];
        const mcpParent=parent&&nativeIndex===2?await mcpProof(chain[nativeIndex]!,parent):undefined;
        t.diagnostic(JSON.stringify({stage,calls,modelError:String(modelError??''),hookFailures:hookFailures.slice(-6),peer:db.peer(peer.id),pair:db.pairFor(peer.id),
          blockerAncestry:chain.length?chain.slice(0,nativeIndex>=0?nativeIndex+1:2):undefined,mcpParent,events}));
        throw Error('隔离插件刷新等待超时：'+stage);
      }
      await delay(100);
    }
  };
  await wait('原生轮次结束',()=>completed.has(turn.turn.id),30000);
  const before=await readCodexThread(rpc,sessionId),transcript=before.path!;
  await wait('原生答案落盘',()=>readFileSync(transcript,'utf8').includes('刷新前持久保存的隔离答案'));
  const profile=planCodexResume(sessionId,await readSessionProfile(transcript,sessionId),cwd,{exact:true}),history=readFileSync(transcript);
  await call('pause',{pair_id:pair.id});
                                        
  db.updatePeer(peer.id,{state:'paused',pauseReason:'interrupted'});
  const message=await call<{message_id:string}>('send',{actor:{host:'claude',sessionId:partner.sessionId,callId:'queued-before-hooks-refresh'},message:'刷新期间继续保留这条来信'});
  const queued=db.message(message.message_id);assert.equal(queued.state,'accepted');assert.equal(queued.attempts,0);
  const observedMcp=()=>existsSync(mcpLog)?readFileSync(mcpLog,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line) as {role:string;pid:number;parentPid:number}):[];
  const wrapperNodes:ReturnType<typeof observedMcp>=[],wrappers:ProcessIdentity[]=[];
  for(const value of observedMcp().filter(value=>value.role==='wrapper')){
    const chain=await processAncestors(value.pid,4).catch(()=>[]),index=chain.findIndex(parent=>parent.pid===previous.pid&&parent.startedAt===previous.procStart);
    if(index>0){wrapperNodes.push(value);wrappers.push(chain[index-1]!);}
  }
  assert.ok(wrappers.length>0,'原线程应实际加载包装器 MCP');
  if(process.platform==='win32')assert.ok(wrappers.every(root=>root.name.toLowerCase()==='cmd.exe'),'Windows 夹具必须实际覆盖 Rust 创建的 cmd 批处理根');
  const oldMcp=await Promise.all([...wrappers.map(root=>root.pid),...observedMcp().filter(value=>wrapperNodes.some(root=>root.pid===value.pid||root.pid===value.parentPid)).map(value=>value.pid)].map(pid=>processIdentity(pid).catch(()=>undefined)));
  const oldMcpIdentities=oldMcp.filter((value):value is ProcessIdentity=>!!value);
  assert.ok(oldMcpIdentities.some(value=>wrappers.some(root=>root.pid===value.pid)),'停止前应存在原生宿主直接创建的包装器代次');
  await service.start();

  const failedHooksBeforeUpdate=hookFailures.length,payload=path.join(home,'next-codex-plugin');cpSync(caches[0]!,payload,{recursive:true});
  const hooksFile=path.join(payload,'hooks','hooks.json'),definition=readJson<{hooks:{SessionEnd:{hooks:{timeout:number}[]}[]}}>(hooksFile);
  definition.hooks.SessionEnd[0]!.hooks[0]!.timeout++;atomicJson(hooksFile,definition);
  await commitCache(home,'codex',codexHome,payload,caches[0]!);
  assert.deepEqual(codexHookRefreshRecords(home).flatMap(record=>record.value.runtimes.map(runtime=>runtime.id)),[previous.id]);
  const issues=async()=>(await call<Status>('status')).capabilities.integrationIssues;
  await wait('配置目录的主动信任提示',async()=>(await issues()).some(issue=>issue.code==='hooks_trust_required'&&issue.scope==='config'&&path.resolve(issue.config_home!)===path.resolve(codexHome)));
  assert.equal(runtimeFor(home,{peerId:peer.id})!.value.id,previous.id);
  assert.equal(db.events(0,10000).filter(event=>event.type==='codex.restart.requested').length,0);
  assert.equal(service.pairAnomalies.evidence(db.peer(peer.id)).hookError,undefined);
  assert.equal(hookFailures.length,failedHooksBeforeUpdate,'主动信任提示不应依赖失败的原生 hook');
  assert.equal(calls,1);
  if(process.platform==='win32'){
                                                
    const container=ownedProcesses(home).records.find(record=>record.windowsJob&&record.proof.launchId===previous.id);
    if(container){
      const native=await processIdentity(previous.pid),members=await processDescendants(container.identity,container);
      const consoles=[];
      for(const parent of members.filter(member=>member.parentPid===native.pid)){
        const child=members.find(member=>ownedWindowsConsoleInfrastructure(member,{inWindowsJob:true,nativeChain:[parent]}));
        if(!child)continue;
        const proof=await mcpProof(native,parent);
        if(proof?.configured||proof?.recorded)consoles.push({pid:child.pid,procStart:child.startedAt,parentPid:parent.pid,parentProcStart:parent.startedAt,proof});
      }
      t.diagnostic(JSON.stringify({verifiedMcpConsoleInfrastructure:consoles}));
    }
  }
  const updatedHooks=await nativeHooks(true);
  assert.ok(updatedHooks.some(hook=>hook.trustStatus==='modified'||hook.trustStatus==='untrusted'));
  assert.ok(updatedHooks.some(hook=>oldHooks.some(old=>old.key===hook.key&&old.currentHash!==hook.currentHash)));

  await wait('信任后的自动同会话重启',()=>db.events(0,10000).some(event=>event.type==='codex.hooks.refreshed'),45000);
  const replacement=runtimeFor(home,{peerId:peer.id})!.value;
  assert.ok(replacement.pid&&replacement.procStart);assert.notEqual(replacement.id,previous.id);
  assert.notEqual(replacement.pid,previous.pid);assert.equal(await ownedProcessState({pid:previous.pid,startedAt:previous.procStart}),'dead');
  const endpoint=db.endpoint(peer.id)!;assert.equal(endpoint.runtimeId,replacement.id);
  const after=await readCodexThread(await codex.connect(endpoint.address),sessionId);
  assert.equal(after.id,sessionId);assert.ok(after.path);
  assert.equal(realpathSync.native(after.path),realpathSync.native(transcript));
  assert.ok(readFileSync(transcript).subarray(0,history.length).equals(history),'原会话历史前缀应继续保留');
  assert.deepEqual(planCodexResume(sessionId,await readSessionProfile(transcript,sessionId),cwd,{exact:true}).args,profile.args);
  assert.equal(db.peer(peer.id).owner,'nxbridge');assert.equal(db.peer(peer.id).state,'paused');assert.equal(db.peer(peer.id).pauseReason,'interrupted');
  assert.equal(db.pairFor(peer.id)?.id,pair.id);assert.equal(db.pairFor(peer.id)?.paused,true);assert.deepEqual(db.message(queued.id),queued);
  await wait('刷新标记结清',()=>codexHookRefreshRecords(home).length===0);
  const restartRequests=()=>db.events(0,10000).filter(event=>event.type==='codex.restart.requested').map(event=>(event.data as {requestId:string}).requestId);
  const requests=restartRequests();await delay(5500);
  const events=db.events(0,10000);
  assert.ok((await Promise.all(oldMcpIdentities.map(ownedProcessState))).every(state=>state==='dead'),'旧 MCP 包装器及服务器代次应一并结束');
  if(process.platform!=='win32'){
    const cleanup=events.filter(event=>event.type==='codex.restart.timing').flatMap(event=>(event.data as {mcpCleanup?:{root:{pid:number};survivors:unknown[];outcome:string}[]}).mcpCleanup??[]);
    assert.ok(cleanup.some(value=>wrappers.some(root=>root.pid===value.root.pid)),'原生 MCP 的独立进程组应有明确回收凭据');
    assert.ok(cleanup.every(value=>value.survivors.length===0),JSON.stringify(cleanup));
    t.diagnostic(JSON.stringify({mcpGroupCleanup:cleanup}));
  }
  assert.deepEqual(restartRequests(),requests,'刷新完成后下一次巡检不能再次请求重启');
  const results=requests.map(id=>db.restartRequest(id));
  assert.equal(results.filter(result=>(result?.response as {restarted?:boolean}|undefined)?.restarted===true).length,1);
                                         
  assert.ok(results.every(result=>(result?.response as {restarted?:boolean}|undefined)?.restarted===true||result?.error?.restartPhase==='before_stop'));
  assert.equal(events.filter(event=>event.type==='codex.restarted').length,1);
  assert.ok(!(await issues()).some(issue=>issue.code==='hooks_trust_required'||issue.code==='hooks_refresh_pending'));
  assert.equal(runtimeFor(home,{peerId:peer.id})!.value.id,replacement.id);assert.equal(calls,1);assert.equal(modelError,undefined);
  t.diagnostic(JSON.stringify({proactiveTrustWarning:true,oldPid:previous.pid,newPid:replacement.pid,sameSession:true,historyRetained:true,
    profileRetained:true,memberAndPairPaused:true,messageRetained:true,restarts:1,restartRequests:requests.length,mockModelCalls:calls,realModelCalls:0}));
});
