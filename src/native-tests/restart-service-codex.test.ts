import { overrideEnvironment } from '../tests/support/environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readModelBody } from './model-http-fixture.js';
import { CodexAdapter, connectAppServer } from '../hosts/codex/adapter.js';
import { verifyDedicatedCodex } from '../hosts/codex/codex-isolation.js';
import { planCodexResume, readSessionProfile, withPersistedCodexPermission } from '../hosts/codex/codex-session-profile.js';
import {restartRequestText} from '../hosts/codex/codex-restart-text.js';
import { brokerCall } from '../ipc/ipc.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {atomicJson,readJson} from '../shared/files.js';
import {delay} from '../shared/time.js';
import {ensureHome,removeOwnedSocket,socketDirectory} from '../ipc/home.js';
import { selectHostLaunch } from '../hosts/host-launch.js';
import { neutralEnvironment } from '../process/environment.js';
import { ownedSocketDirectory } from '../shared/local-paths.js';
import { liveProcess, nativeDescendant } from '../process/process.js';
import { declareOwnedNative } from '../process/owned-processes.js';
import { launchIndependentWindows } from '../process/windows/windows-background.js';
import { stopOwnedProcess } from '../process/process-stop.js';
import { Store } from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { managedMarker } from '../install/installation.js';
import { registration } from '../tests/support/registration.js';
import { temporaryDirectory } from '../tests/support/temporary.js';
import { releaseNativeTestLaunches } from '../tests/support/native-launch.js';
import { randomUUID } from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import { managedRuntimeToken, managedRuntimes, runtimeFor, saveManagedRuntime } from '../hosts/managed-runtimes.js';

const execute=promisify(execFile);


test('显式独立引导后重启托管会话，旧 MCP 竞争不改变协调器且完成结果明确',{skip:process.platform!=='win32',timeout:180000},async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),codexhome=path.join(temp.directory,'codex');
  const entry=path.join(PACKAGE_ROOT,'publish','nxbridge.mjs');
  mkdirSync(codexhome,{recursive:true});
  const env={NXBRIDGE_HOME:home,CODEX_HOME:codexhome,CLAUDE_CONFIG_DIR:path.join(temp.directory,'claude'),LOCALAPPDATA:path.dirname(temp.directory),OPENAI_API_KEY:'nxbridge-local-service-test'};
  const restoreEnvironment=overrideEnvironment(env);
  const config={...DEFAULT_CONFIG,codexHome:codexhome,...(process.env.NXBRIDGE_TEST_CODEX_BINARY?{codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY}:{})};
  const adapter=new CodexAdapter(config,home),pids=new Set<number>(),addresses=new Set<string>();let count=0,modelError='';
  adapter.modelProfile=()=>({serviceTier:'standard'});
  const wait=async(predicate:()=>boolean|Promise<boolean>)=>{const end=Date.now()+20000;while(!await predicate()){if(Date.now()>end)throw Error('隔离服务重启等待超时：'+modelError);await delay(50);}};
  const model=http.createServer(async(req,res)=>{
    try{
      const raw=await readModelBody(req);
      if(!req.url?.includes('/responses')){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');return;}
      const body=JSON.parse(raw.toString()),last=body.input?.at?.(-1);

      if(!(last?.type==='function_call_output'&&last.name==='receive_messages'&&/"notices":\[\{/.test(last.output??'')&&!/"messages":\[\{/.test(last.output??'')))count++;
      const item={type:'message',id:'service-final',role:'assistant',status:'completed',content:[{type:'output_text',text:'隔离服务重启的持久答案'}]};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const event of [{type:'response.created',response:{id:'service-response-'+count,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response:{id:'service-response-'+count,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:10,total_tokens:20}}}])res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    }catch(error){modelError=String(error);res.writeHead(500);res.end(modelError);}
  });
  const runtimeId=randomUUID(),legacyFile=path.join(temp.directory,'legacy-mcp.json'),attempts=path.join(temp.directory,'legacy-attempts');
  t.after(async()=>{
    if(existsSync(legacyFile)){const legacy=readJson<{pid:number;generation:string}>(legacyFile);await stopOwnedProcess({pid:legacy.pid,startedAt:legacy.generation});}
    try{await brokerCall('shutdown',{releaseOwned:false},{home,start:false});}catch{}
    adapter.close();for(const {value:saved} of managedRuntimes(home)){if(saved.pid)pids.add(saved.pid);addresses.add(saved.endpoint);}
    assert.deepEqual(await releaseNativeTestLaunches(home),[]);await wait(()=>[...pids].every(pid=>!liveProcess(pid)));
    for(const address of addresses)await removeOwnedSocket(home,address);
    const socketRoot=[...addresses][0];if(socketRoot){const directory=path.dirname(socketRoot.slice(7));if(path.resolve(directory)!==path.resolve(path.join(home,'run')))rmdirSync(directory);}
    model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));
    restoreEnvironment();
    await temp.cleanup();
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const threadUnloadDelaySecs=0;
  writeFileSync(path.join(codexhome,'config.toml'),`model_provider="service_test"\nmodel="gpt-5.1-codex"\nmodel_reasoning_effort="high"\nthread_unload_delay_secs=${threadUnloadDelaySecs}\nweb_search="disabled"\nsandbox_mode="danger-full-access"\napproval_policy="never"\n[model_providers.service_test]\nname="隔离服务重启"\nbase_url="http://127.0.0.1:${(model.address() as AddressInfo).port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\n[features]\napps=false\nremote_plugin=false\n[features.code_mode]\nenabled=false\n[analytics]\nenabled=false\n`,'utf8');
  await ensureHome(home);atomicJson(path.join(home,'config.json'),config);
  mkdirSync(path.join(home,'bin'),{recursive:true});
  atomicJson(path.join(home,'bin','runtime.json'),{owner:managedMarker(home),entry,node:process.execPath,home});
  const address='unix://'+path.join(await socketDirectory(home),'service-initial.sock');
  addresses.add(address);
  const launch=selectHostLaunch('codex',config,{home,cwd:temp.directory}),at=Date.now();
  const wrapper=await launchIndependentWindows({home,executable:launch.executable.command,args:[...launch.executable.prefix,'--no-daemon','app-server','--listen',address],cwd:launch.cwd,env:launch.env,logfile:path.join(home,'run','service-initial.log'),role:'codex-runtime',launchId:runtimeId,configHome:codexhome});
  pids.add(wrapper.identity.pid);
  await wait(async()=>{try{await adapter.connect(address);return true;}catch{return false;}});
  const native=await nativeDescendant(wrapper.identity.pid,'codex',at,undefined,wrapper);await verifyDedicatedCodex(address,native);await declareOwnedNative(wrapper,native);pids.add(native.pid);
  const store=new Store(path.join(home,'nxbridge.db'));
  let peer,partner;
  try{
    const placeholder=store.placeholder('codex',temp.directory);
    saveManagedRuntime(home,{id:runtimeId,peerId:placeholder.id,owner:managedMarker(home),kind:'owned',state:'ready',createdAt:at,dedicated:true,threadUnloadDelaySecs,endpoint:address,pid:native.pid,procStart:native.startedAt,configHome:codexhome,executable:launch.executable.command});
    peer=store.adopt(placeholder.id,await adapter.create(placeholder));
    partner=store.register(registration('claude','service-fixture'));
  }finally{store.close();}
  const rpc=await adapter.connect(address);let complete=false;
  rpc.on('notification',message=>{if(message.method==='turn/completed')complete=true;});
  await rpc.request('turn/start',{threadId:peer.sessionId,input:[{type:'text',text:'启动隔离 broker 后结束。'}]},{mutation:true});
  await wait(()=>complete);

  const starter=path.join(temp.directory,'start-broker.mjs');
  writeFileSync(starter,"import {spawn} from 'node:child_process';const child=spawn(process.execPath,['--no-warnings',"+JSON.stringify(entry)+",'service'],{detached:true,windowsHide:true,stdio:'ignore',env:{...process.env,NXBRIDGE_SERVICE_ORIGIN:'[]'}});child.unref();",'utf8');
  const terminal=await rpc.request('command/exec',{command:[process.execPath,'--no-warnings',starter],cwd:temp.directory,timeoutMs:20000,sandboxPolicy:{type:'dangerFullAccess'}},{timeout:25000,mutation:true});
  assert.equal(terminal.exitCode,0,JSON.stringify(terminal));
  await wait(async()=>{try{await brokerCall('ping',{}, {home,start:false});return true;}catch{return false;}});
  const before=await brokerCall('ping',{}, {home,start:false});
  assert.deepEqual(before.origin,[],'祖先记录缺失不能作为脱离目标宿主的证据');

  const legacyScript=path.join(temp.directory,'legacy-mcp.mjs');
  writeFileSync(legacyScript,`import{writeFileSync,appendFileSync}from'node:fs';import{ensureBroker,connectBroker}from${JSON.stringify(pathToFileURL(path.join(PACKAGE_ROOT,'dist','ipc','ipc.js')).href)};import{processIdentity}from${JSON.stringify(pathToFileURL(path.join(PACKAGE_ROOT,'dist','process','process.js')).href)};writeFileSync(${JSON.stringify(legacyFile)},JSON.stringify({pid:process.pid,generation:(await processIdentity(process.pid)).startedAt}));let busy=false;setInterval(async()=>{if(busy)return;busy=true;try{const c=await connectBroker(${JSON.stringify(home)},100);try{await c.request('ping',{}, {timeout:100});}finally{c.close();}}catch{appendFileSync(${JSON.stringify(attempts)},'attempt\\n');try{const c=await ensureBroker(${JSON.stringify(home)});c.close();}catch{}}finally{busy=false;}},20);`,'utf8');
  const legacyStarter=path.join(temp.directory,'start-legacy.mjs');
  writeFileSync(legacyStarter,`import{spawn}from'node:child_process';const c=spawn(process.execPath,['--no-warnings',${JSON.stringify(legacyScript)}],{detached:true,windowsHide:true,stdio:'ignore'});c.unref();`,'utf8');
  const legacyLaunch=await rpc.request('command/exec',{command:[process.execPath,'--no-warnings',legacyStarter],cwd:temp.directory,timeoutMs:20000,sandboxPolicy:{type:'dangerFullAccess'}},{timeout:25000,mutation:true});
  assert.equal(legacyLaunch.exitCode,0,JSON.stringify(legacyLaunch));await wait(()=>existsSync(legacyFile));
  const {thread:originalThread}=await rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false});
  const readProfile=async(file:string)=>withPersistedCodexPermission(await readSessionProfile(file,peer.sessionId!));
  const originalPlan=planCodexResume(peer.sessionId!,await readProfile(originalThread.path),peer.cwd,{exact:true});

  const observer=await connectAppServer(address,config,undefined,home,{readOnly:true});
  try{
    const loaded=async()=>(await observer.request('thread/loaded/list',{})).data.includes(peer.sessionId);
    assert.ok(await loaded());
    await rpc.request('thread/unsubscribe',{threadId:peer.sessionId});
    adapter.close();
    await wait(async()=>!await loaded());
  }finally{observer.close();}
  const statusForPeer=async()=>(await brokerCall('status',{}, {home,start:false})).peers.find((value:any)=>value.id===peer.id);
  const waitSubscribed=async(stage:string)=>{
    let current:Awaited<ReturnType<typeof statusForPeer>>;
    try{
      await wait(async()=>{
        current=await statusForPeer();
        return current?.state==='ready'&&current.owner==='nxbridge'&&current.sessionId===peer.sessionId&&
          current.hosting?.holder?.pid===native.pid&&current.hosting.holder.generation===native.startedAt&&!current.hosting.delivery_hold;
      });
    }catch(error){
      t.diagnostic(JSON.stringify({stage,state:current?.state,hold:current?.hosting?.delivery_hold,recovery:current?.recovery}));
      throw error;
    }
    return current;
  };
  await brokerCall('pair',{claude:partner.id,codex:peer.id},{home,start:false});
  const initial=await waitSubscribed('原协调器已订阅');
  const bootstrap=await execute(process.execPath,['--no-warnings',entry,'bootstrap'],{env:process.env,windowsHide:true,timeout:90000});assert.match(bootstrap.stdout,/独立运行/);
  const independent=await brokerCall('ping',{}, {home,start:false});assert.notEqual(independent.pid,before.pid);if(process.platform==='win32')assert.equal(independent.runtime.windowsIndependent,true);
  const inherited=await waitSubscribed('独立协调器已订阅');
  assert.equal(inherited.hosting.pair_id,initial.hosting.pair_id);
  assert.deepEqual(inherited.hosting.policy,initial.hosting.policy);
  let result;
  try{result=await execute(process.execPath,['--no-warnings',entry,'restart','codex','--member',peer.id],{env:process.env,windowsHide:true,timeout:90000});}
  catch(error){

    const evidence=new DatabaseSync(path.join(home,'nxbridge.db'),{readOnly:true,timeout:1000});
    try{
      const events=evidence.prepare("SELECT seq,type,data FROM events WHERE type LIKE '%restart%' OR type LIKE '%recover%' OR type LIKE '%subscription%' ORDER BY seq DESC LIMIT 24").all().map(row=>({...row,data:JSON.parse(row.data as string)}));
      const endpoints=evidence.prepare('SELECT data FROM endpoints WHERE peer_id=?').all(peer.id).map(row=>JSON.parse(row.data as string));
      t.diagnostic(JSON.stringify({serviceRestartFailure:{events,endpoints}}));
    }finally{evidence.close();}
    throw error;
  }
  assert.match(result.stdout,/Codex 已用新运行时恢复原会话/);
  const requestId=/^重启请求 ([\da-f-]{36}) /i.exec(result.stderr)?.[1];
  assert.ok(requestId);assert.equal(result.stderr,restartRequestText(requestId)+'\n');
  const receipt=await execute(process.execPath,['--no-warnings',entry,'restart','codex','--result',requestId],{env:process.env,windowsHide:true,timeout:90000});
  assert.equal(receipt.stdout,result.stdout);assert.equal(receipt.stderr,'');
  const after=runtimeFor(home,{peerId:peer.id})!.value;assert.ok(after.pid);pids.add(after.pid);assert.notEqual(after.pid,native.pid);
  const service=await brokerCall('ping',{}, {home,start:false});assert.equal(service.pid,independent.pid);assert.equal(service.origin.some((value:any)=>value.pid===native.pid),false);
  assert.ok(existsSync(attempts)&&readFileSync(attempts,'utf8').includes('attempt'),'旧客户端必须实际经历断连并尝试抢启服务');
  const oldFile=address.slice(7),oldDirectory=path.dirname(oldFile),socketRemains=readdirSync(oldDirectory).includes(path.basename(oldFile));
  if(socketRemains){
    const environment=neutralEnvironment().env;
    t.diagnostic(JSON.stringify({oldAddress:address,newAddress:after.endpoint,oldProcessAlive:liveProcess(native.pid),
      registeredSocketDirectory:ownedSocketDirectory(home),runnerTemp:process.env.TEMP,serviceTemp:environment.TEMP,restartOutput:result.stdout}));
  }
  assert.equal(socketRemains,false,'确认旧进程退出后应清理自有 socket');
  const verified=new Store(path.join(home,'nxbridge.db'));
  try{assert.ok(verified.events(0,10000).some(event=>event.type==='codex.restarted'));}finally{verified.close();}
  const check=await connectAppServer(after.endpoint,config,managedRuntimeToken(home,after.endpoint),home,{readOnly:true});
  try{
    const {thread}=await check.request('thread/read',{threadId:peer.sessionId,includeTurns:true}),current=await statusForPeer();
    assert.equal(thread.id,peer.sessionId);
    assert.ok(thread.turns.some((turn:any)=>turn.status==='completed'&&JSON.stringify(turn).includes('隔离服务重启的持久答案')));
    assert.equal(current.owner,'nxbridge');
    assert.deepEqual(current.hosting.policy,initial.hosting.policy);
    assert.equal(current.hosting.pair_id,initial.hosting.pair_id);
    const restoredPlan=planCodexResume(peer.sessionId!,await readProfile(thread.path),peer.cwd,{exact:true});
    assert.deepEqual(restoredPlan.args,originalPlan.args);
    t.diagnostic(JSON.stringify({sameSession:true,historyRetained:true,policy:current.hosting.policy,owner:current.owner,fakeModelCalls:count,realModelCalls:0}));
  }finally{check.close();}
  assert.equal(count,1,'冷恢复不能触发额外模型请求');assert.ok(before.pid);
});
