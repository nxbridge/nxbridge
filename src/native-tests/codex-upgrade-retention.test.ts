import { overrideEnvironment } from '../tests/support/environment.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { cpSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import { readModelBody } from './model-http-fixture.js';
import { parse, stringify } from 'smol-toml';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import { sameDirectory } from '../shared/files.js';
import {delay} from '../shared/time.js';
import {loadConfig} from '../config/load.js';
import {resolveCli} from '../process/host-command.js';
import { brokerCall } from '../ipc/ipc.js';
import { configClient } from '../hosts/codex/stdio-codex.js';
import { connectAppServer } from '../hosts/codex/adapter.js';
import { selectHostLaunch } from '../hosts/host-launch.js';
import { managedRuntimes } from '../hosts/managed-runtimes.js';
import { probeProcesses, processIdentity } from '../process/process.js';
import { fileHashes, verifyPublish } from '../install/runtime-install.js';
import { releaseNativeTestLaunches } from '../tests/support/native-launch.js';
import { temporaryDirectory } from '../tests/support/temporary.js';
import { cacheSnapshot, publishEnvironment, seedHistoricalHostConfig } from './publish-fixture.js';
import { NativeTerminal } from './terminal-fixture.js';

const execute=promisify(execFile),previousPublish=process.env.NXBRIDGE_TEST_PREVIOUS_PUBLISH,foreground=process.env.NXBRIDGE_TEST_CODEX_FOREGROUND==='1';
                                                              
                                                                                                        
                                                                                                                                      
                                                          
const publicCache=process.env.NXBRIDGE_TEST_PUBLIC_CACHE_UPGRADE==='fixed';

test('实际旧版 Codex 原线程升级后 MCP 连续，hooks 原生重审后同线程恢复',{skip:!previousPublish||foreground&&process.platform!=='win32',timeout:170000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),codexhome=path.join(root,'codex'),claudehome=path.join(root,'claude'),bin=path.join(root,'bin'),old=path.join(root,'old');
  for(const directory of [home,codexhome,claudehome,bin,old])mkdirSync(directory,{recursive:true});
  const manifest=verifyPublish(previousPublish!);assert.equal(manifest.version,publicCache?'0.1.1':'0.1.0');
  if(publicCache){assert.ok(!foreground,'公开升级验收应通过隔离 App Server 运行');assert.equal(manifest.buildId,'0.1.1-965cfcc58ae0');}
  for(const relative of [...Object.keys(manifest.files),'publish.json']){const target=path.join(old,relative);mkdirSync(path.dirname(target),{recursive:true});cpSync(path.join(previousPublish!,relative),target);}
  const overrides={NXBRIDGE_HOME:home,CODEX_HOME:codexhome,CLAUDE_CONFIG_DIR:claudehome,OPENAI_API_KEY:'local-upgrade-only'},restoreEnvironment=overrideEnvironment(overrides);
  const requests:any[]=[],errors:string[]=[],hookRuns:any[]=[],completed=new Set<string>();let phase=0,passed=false,hold=false,busyEntered:(()=>void)|undefined,busyRelease:(()=>void)|undefined,client:Awaited<ReturnType<typeof connectAppServer>>|undefined,terminal:NativeTerminal|undefined;
  let busyGate:Promise<void>|undefined;
  const model=http.createServer(async(req,res)=>{try{
    const raw=await readModelBody(req);
    if(!req.url?.includes('/responses')){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');return;}
    const body=JSON.parse(raw.toString('utf8'));requests.push(body);if(hold){hold=false;busyEntered?.();await busyGate;}const id='retained-status-'+phase,done=(body.input??[]).some((value:any)=>value.type==='function_call_output'&&value.call_id===id);
    let spec:any;for(const tool of body.tools??[]){if(tool.type==='namespace'&&tool.name==='claude'){const inner=tool.tools.find((value:any)=>value.name==='status');if(inner)spec={...inner,namespace:tool.name};}else if(tool.type!=='namespace'&&/^(?:status|(?:mcp__)?claude(?:__|[._])status)$/.test(tool.name))spec=tool;}
    const item=done||!spec?{type:'message',id:'done-'+phase,role:'assistant',status:'completed',content:[{type:'output_text',text:'RETAINED_CODEX_DONE_'+phase}]}:{type:'function_call',id,call_id:id,name:spec.name,...(spec.namespace?{namespace:spec.namespace}:{}),arguments:'{}'};
    res.writeHead(200,{'content-type':'text/event-stream'});for(const event of [{type:'response.created',response:{id:'response-'+requests.length,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item},{type:'response.output_item.done',output_index:0,item},{type:'response.completed',response:{id:'response-'+requests.length,status:'completed',output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}])res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');res.end();
  }catch(error){errors.push(String(error));res.writeHead(500);res.end(String(error));}});
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{try{if(!passed){let status,events;try{status=await brokerCall('status',{}, {home,start:false});events=await brokerCall('events',{}, {home,start:false});}catch{}t.diagnostic(JSON.stringify({phase,foreground,status,events,hookRuns,lastInputs:requests.at(-1)?.input?.slice(-6),terminal:stripVTControlCharacters(terminal?.output??'').slice(-3500),brokerLog:existsSync(path.join(home,'run','broker.log'))?readFileSync(path.join(home,'run','broker.log'),'utf8').slice(-3000):undefined}));}client?.close();await terminal?.close();await temp.cleanup();}finally{model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));restoreEnvironment();}});
  const nativeCli=resolveCli('codex',process.env.NXBRIDGE_TEST_CODEX_BINARY);
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,codexHome:codexhome,claudeHome:claudehome,codexCommand:[nativeCli.command,...nativeCli.prefix],implicit:'never'}),'utf8');
  writeFileSync(path.join(codexhome,'config.toml'),stringify({model:'gpt-5.1-codex',model_provider:'upgrade_local',web_search:'disabled',approval_policy:'never',sandbox_mode:'read-only',suppress_unstable_features_warning:true,check_for_update_on_startup:false,projects:{[root]:{trust_level:'trusted'}},features:{hooks:true,apps:false,remote_plugin:false,code_mode:false},model_providers:{upgrade_local:{name:'本地升级连续性验收',base_url:`http://127.0.0.1:${(model.address() as any).port}/v1`,wire_api:'responses',requires_openai_auth:false}}}),'utf8');
  const env=publishEnvironment(home,bin),run=async(entry:string,args:string[],cwd?:string)=>JSON.parse((await execute(process.execPath,[entry,...args],{cwd,env,windowsHide:true,timeout:75000,maxBuffer:8*1024*1024})).stdout);
  if(publicCache)seedHistoricalHostConfig(home);
  const delivery=process.env.NXBRIDGE_TEST_CACHE_UPGRADE_PUBLISH??path.join(PACKAGE_ROOT,'publish');
  const upgrade=()=>run(path.join(delivery,'nxbridge.mjs'),['update','--from',delivery,'--bin-dir',bin]);
  const cache=path.join(codexhome,'plugins','cache','nxbridge-local','nxbridge');
  const targetVersion=verifyPublish(delivery).version;
  const oldCache=path.join(cache,manifest.version),freshCache=path.join(cache,targetVersion);
  const beforeCache=()=>fileHashes(oldCache);
  const nativeTrustState=()=>((parse(readFileSync(path.join(codexhome,'config.toml'),'utf8')) as any).hooks?.state);
  const advertisedVersion=()=>JSON.parse(readFileSync(path.join(home,'marketplace','plugins','codex','.codex-plugin','plugin.json'),'utf8')).version;
  const openControl=()=>{const config=loadConfig(home),launch=selectHostLaunch('codex',config,{home,cwd:root});return configClient(config,home,{...launch,env:{...launch.env,...overrides}});};
  const runTracedDoctor=async()=>{
    const trace=path.join(root,'doctor-codex.jsonl'),wrapper=path.join(root,'doctor-codex.cjs'),override=path.join(home,'config.toml');
                                                     
    writeFileSync(wrapper,String.raw`
const { spawn } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const log = value => appendFileSync(${JSON.stringify(trace)}, JSON.stringify(value)+'\n');
const child = spawn(${JSON.stringify(nativeCli.command)}, [...${JSON.stringify(nativeCli.prefix)}, ...args], {env:{...process.env,...${JSON.stringify(overrides)}},windowsHide:true});
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
if(args.includes('app-server')){
  let pending = '';
  process.stdin.setEncoding('utf8').on('data', chunk=>{
    const lines=(pending+chunk).split('\n');pending=lines.pop();
    for(const line of lines)try{const message=JSON.parse(line);if(typeof message.method==='string')log({method:message.method});}catch{}
  });
  child.stdin.on('error',()=>{});process.stdin.pipe(child.stdin);
}else{log({cli:args});child.stdin.end();}
child.on('error', error=>{process.stderr.write(String(error));process.exitCode=1;process.stdin.pause();});
child.on('close', (code,signal)=>{process.exitCode=code??(signal?1:0);process.stdin.pause();});
`,'utf8');
    writeFileSync(override,stringify({hosts:{codex:{command:[wrapper]}}}),{encoding:'utf8',flag:'wx'});
    try{
      const result=await run(path.join(home,'bin','nxbridge.cjs'),['doctor'],root);
      const calls=readFileSync(trace,'utf8').trim().split('\n').map(line=>JSON.parse(line) as {method?:string;cli?:string[]});
      assert.ok(calls.some(call=>call.method==='hooks/list'),JSON.stringify(calls));
      assert.ok(calls.every(call=>call.method!=='plugin/list'),JSON.stringify(calls));
      assert.ok(calls.some(call=>call.cli?.join(' ')==='plugin list --json --marketplace nxbridge-local'),JSON.stringify(calls));
      return result;
    }finally{unlinkSync(override);}
  };
  const openManaged=async()=>{
    const {endpoint}=await brokerCall<{endpoint:string}>('codex.endpoint',{}, {home});
    const native=await connectAppServer(endpoint,loadConfig(home),undefined,home);
    native.on('notification',message=>{if(message.method==='turn/completed')completed.add(message.params.turn.id);if(message.method==='hook/completed')hookRuns.push({phase,...message.params.run});});
    return native;
  };
  await run(path.join(old,'nxbridge.mjs'),['setup','--bin-dir',bin]);
  const control=await openControl();try{const hooks=(await control.request('hooks/list',{cwds:[root]})).data.flatMap((value:any)=>value.hooks??[]).filter((value:any)=>value.pluginId==='nxbridge@nxbridge-local');assert.equal(hooks.length,9);await control.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:Object.fromEntries(hooks.map((hook:any)=>[hook.key,{enabled:true,trusted_hash:hook.currentHash}])),mergeStrategy:'replace'}],filePath:path.join(codexhome,'config.toml')},{mutation:true});}finally{await control.close();}
  let identity,thread:{id:string}|undefined;
  if(foreground){const cli=resolveCli('codex');terminal=await NativeTerminal.start(root,home,cli.command,[...cli.prefix,'--no-daemon','--no-alt-screen'],root,{...env,TERM:'xterm-256color',COLORTERM:'truecolor'});identity=terminal.identity;}
  else{client=await openManaged();const record=managedRuntimes(home).find(({value})=>value.pid)?.value;assert.ok(record?.pid&&record.procStart,'未取得旧版自有 App Server 的原生进程证据：'+JSON.stringify(managedRuntimes(home)));identity=await processIdentity(record.pid);thread=(await client.request('thread/start',{cwd:root,approvalPolicy:'never',sandbox:'read-only'})).thread;}
  const turn=async()=>{const first=requests.length,text='在原线程检查搭档状态 '+phase;if(terminal){const offset=terminal.output.length;await terminal.prompt(text);await terminal.wait(()=>{const output=stripVTControlCharacters(terminal!.output.slice(offset)),marker='RETAINED_CODEX_DONE_'+phase,end=output.indexOf(marker);return end!==-1&&output.slice(end+marker.length).includes('Worked for');},'旧版原生前台轮次未完成',25000);assert.doesNotMatch(stripVTControlCharacters(terminal.output.slice(offset)),/Cannot find module.*bridge|ENOENT.*bridge/);}else{const result=await client!.request('turn/start',{threadId:thread!.id,input:[{type:'text',text}]});const end=Date.now()+25000;while(!completed.has(result.turn.id)){assert.ok(Date.now()<end,'原生轮次未完成：'+JSON.stringify(requests.slice(first).map(body=>body.input?.slice(-4))));await delay(50);}}const output=requests.slice(first).flatMap(body=>body.input??[]).find((value:any)=>value.type==='function_call_output'&&value.call_id==='retained-status-'+phase);assert.ok(output,'原线程未调用原生 MCP');assert.match(JSON.stringify(output.output),/paired/);assert.doesNotMatch(JSON.stringify(requests.slice(first)),/Cannot find module.*bridge|ENOENT.*bridge/);};
  await turn();
  const before=await brokerCall('status',{}, {home}),member=before.peers.find((peer:any)=>peer.host==='codex'&&(!thread||peer.sessionId===thread.id));assert.ok(member);thread??={id:member.sessionId};
  let busyTurn:string|undefined;
  if(client){
    const entered=new Promise<void>(resolve=>busyEntered=resolve);busyGate=new Promise<void>(resolve=>busyRelease=resolve);hold=true;
    busyTurn=(await client.request('turn/start',{threadId:thread!.id,input:[{type:'text',text:'这一轮跨越升级，完成时仍需执行原来的 hook'}]})).turn.id;
    await entered;
  }
  let updated:any;
  const originalFiles=publicCache?beforeCache():undefined,originalTrust=publicCache?nativeTrustState():undefined,preUpgradeHookCount=hookRuns.length;
  const approvalHold=(run:any)=>run.status==='failed'&&run.entries.some((entry:any)=>entry.kind==='error'&&entry.text==='plugin contents changed; hook approval required');
  try{
    updated=await upgrade();
    if(publicCache){
      assert.equal(updated.updates.find((value:any)=>value.host==='codex').mode,'file-sync-fallback');
      assert.equal((await processIdentity(identity.pid)).startedAt,identity.startedAt);
      assert.notDeepEqual(beforeCache(),originalFiles,'文件同步应实际更新旧路径中的插件载荷');
      assert.deepEqual(nativeTrustState(),originalTrust,'更新不得改写原生钩子的信任记录');
      assert.equal(JSON.parse(readFileSync(path.join(oldCache,'.codex-plugin','plugin.json'),'utf8')).version,targetVersion);
      assert.equal(advertisedVersion(),manifest.version,'活动缓存仍是旧目录时，市场源必须公布同一个版本');
      const postSync=cacheSnapshot(oldCache);
      const diagnose=await runTracedDoctor();
      const afterDoctor=existsSync(path.join(oldCache,'bridge.cjs'));
      assert.ok(afterDoctor,'完整 doctor 刷新删除了仍被旧线程使用的 hook 路径');
      assert.equal(diagnose.codexCapabilities?.hooks?.length,9,JSON.stringify(diagnose.codexCapabilities));
      assert.deepEqual(diagnose.codexCapabilities?.errors,{});
      assert.ok(diagnose.codexCapabilities.plugin.some((entry:any)=>entry.version===manifest.version&&entry.installed===true));
      assert.deepEqual(cacheSnapshot(oldCache),postSync,'完整诊断不得重写仍被使用的缓存文件');
      const fresh=await openControl();
      try{
        await fresh.request('thread/start',{cwd:root,approvalPolicy:'never',sandbox:'read-only',ephemeral:true});
        await fresh.request('plugin/list',{cwds:[root]});
        await fresh.request('plugin/list',{cwds:[root],forceRefetch:true});
      }finally{await fresh.close();}
      const oldStillExists=existsSync(path.join(oldCache,'bridge.cjs'));
      t.diagnostic(JSON.stringify({publicCache,codex:updated.versions.find((value:any)=>value.host==='codex')?.version,afterDoctor,oldStillExists,newCacheExists:existsSync(freshCache),oldPid:identity.pid,realModelCalls:0}));
      assert.ok(oldStillExists,'新原生进程刷新删除了仍被旧线程使用的 hook 路径');
      assert.equal(existsSync(freshCache),false,'有原线程仍运行时须保留原生活动缓存登记');
      assert.equal(advertisedVersion(),manifest.version);
      assert.deepEqual(nativeTrustState(),originalTrust);
      assert.deepEqual(cacheSnapshot(oldCache),postSync,'新原生进程启动与刷新应完整保留已同步的缓存文件');
    }
  }finally{busyRelease?.();}
  assert.equal(updated.installed,true);
  if(busyTurn){
    const end=Date.now()+25000;while(!completed.has(busyTurn)){assert.ok(Date.now()<end,'跨升级的原生轮次没有完成');await delay(50);}
    const runs=(publicCache?hookRuns.slice(preUpgradeHookCount):hookRuns).filter(run=>run.phase===0&&run.source==='plugin');
    assert.ok(runs.some(run=>run.eventName==='stop'),'跨升级的忙碌轮次未报告 Stop hook');
    for(const run of runs){assert.ok(existsSync(run.sourcePath),'忙碌原线程仍引用已删除的旧缓存：'+JSON.stringify(run));if(publicCache)assert.ok(approvalHold(run),JSON.stringify(run));else assert.equal(run.status,'completed',JSON.stringify(run));}
  }
  assert.equal((await processIdentity(identity.pid)).startedAt,identity.startedAt);phase++;await turn();
  if(!foreground){
    const initial=(publicCache?hookRuns.slice(0,preUpgradeHookCount):hookRuns).filter(run=>run.phase===0&&run.source==='plugin'),changed=hookRuns.filter(run=>run.phase===1&&run.source==='plugin');
    assert.ok(initial.some(run=>run.eventName==='userPromptSubmit'));assert.ok(initial.every(run=>run.status==='completed'),JSON.stringify(initial));
    assert.ok(changed.some(run=>run.eventName==='userPromptSubmit'));
    for(const run of changed){assert.ok(existsSync(run.sourcePath),'原线程 hook 指向已删除的缓存：'+JSON.stringify(run));assert.ok(approvalHold(run),JSON.stringify(run));}
  }
  const after=await brokerCall('status',{}, {home});assert.ok(after.peers.some((peer:any)=>peer.id===member.id&&peer.sessionId===thread!.id));
  const inspector=client??await configClient(loadConfig(home),home);let hooks:any[];try{
    const list=async()=>(await inspector.request('hooks/list',{cwds:[root]})).data.flatMap((value:any)=>value.hooks??[]).filter((value:any)=>value.pluginId==='nxbridge@nxbridge-local');
    hooks=await list();assert.equal(hooks.length,9);assert.ok(hooks.every(hook=>hook.trustStatus==='modified'&&existsSync(hook.sourcePath)),JSON.stringify(hooks));
                                          
    if(terminal){const offset=terminal.output.length;await terminal.prompt('/hooks');await terminal.wait(()=>stripVTControlCharacters(terminal!.output.slice(offset)).includes('trust all'),'原生 hooks 重审界面未显示');terminal.send('t');await terminal.wait(async()=>{hooks=await list();return hooks.every(hook=>hook.trustStatus==='trusted');},'原生 hooks 批准未写入隔离配置');terminal.send('\x1b');}
    else await inspector.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:Object.fromEntries(hooks.map(hook=>[hook.key,{trusted_hash:hook.currentHash}])),mergeStrategy:'upsert'}],filePath:path.join(codexhome,'config.toml'),reloadUserConfig:true},{mutation:true});
    const observed=after.capabilities.hookObserved?.at??0;phase++;await turn();
    const resumed=await brokerCall('status',{}, {home});assert.ok(resumed.capabilities.hookObserved?.at>observed,'原线程重审后没有实际执行插件 hook');assert.equal(resumed.capabilities.hookObserved.event,'Stop');
    assert.ok(resumed.peers.some((peer:any)=>peer.id===member.id&&peer.sessionId===thread!.id));assert.equal((await processIdentity(identity.pid)).startedAt,identity.startedAt);
    if(!foreground){const runs=hookRuns.filter(run=>run.phase===2&&run.source==='plugin');assert.ok(runs.some(run=>run.eventName==='userPromptSubmit'));assert.ok(runs.every(run=>run.status==='completed'),JSON.stringify(runs));}
    hooks=await list();assert.ok(hooks.every(hook=>hook.trustStatus==='trusted'),JSON.stringify(hooks));
  }finally{if(inspector!==client)inspector.close();}
  assert.equal(hooks.length,9);for(const hook of hooks)assert.ok(hook.trustStatus!=='trusted'||existsSync(hook.sourcePath),'旧原生线程仍信任已被删除的缓存：'+JSON.stringify(hook));
  if(publicCache){
    client?.close();client=undefined;
    assert.deepEqual(await releaseNativeTestLaunches(home),[],'原生旧代次应可按原归属退出');
    assert.equal((await probeProcesses([{pid:identity.pid,procStart:identity.startedAt}]))[0],'dead');
    const aligned=await upgrade();assert.equal(aligned.updates.find((value:any)=>value.host==='codex').mode,'official-update');
    await upgrade();assert.ok(existsSync(freshCache));assert.equal(existsSync(oldCache),false,'旧原生代次退出后应可清除旧缓存');
    client=await openManaged();
    const replacement=managedRuntimes(home).find(({value})=>value.pid&&value.procStart&&(value.pid!==identity.pid||value.procStart!==identity.startedAt))?.value;
    assert.ok(replacement,'冷恢复应启动新原生代次');
    assert.equal((await client.request('thread/resume',{threadId:thread.id,excludeTurns:true})).thread.id,thread.id);
    const currentHooks=async()=>(await client!.request('hooks/list',{cwds:[root]})).data.flatMap((value:any)=>value.hooks??[]).filter((value:any)=>value.pluginId==='nxbridge@nxbridge-local');
    const reloaded=await currentHooks();assert.equal(reloaded.length,9);
    assert.ok(reloaded.every((hook:any)=>existsSync(hook.sourcePath)&&sameDirectory(path.dirname(path.dirname(hook.sourcePath)),freshCache)),JSON.stringify(reloaded));
    if(reloaded.some((hook:any)=>hook.trustStatus!=='trusted'))await client.request('config/batchWrite',{edits:[{keyPath:'hooks.state',value:Object.fromEntries(reloaded.map((hook:any)=>[hook.key,{trusted_hash:hook.currentHash}])),mergeStrategy:'upsert'}],filePath:path.join(codexhome,'config.toml'),reloadUserConfig:true},{mutation:true});
    phase++;await turn();
    const completed=hookRuns.filter(run=>run.phase===phase&&run.source==='plugin');
    assert.ok(completed.some(run=>run.eventName==='stop'&&run.status==='completed'),JSON.stringify(completed));
    assert.doesNotMatch(JSON.stringify(completed),/Cannot find module.*bridge|ENOENT.*bridge/);
    const state=await brokerCall('status',{}, {home});assert.ok(state.peers.some((peer:any)=>peer.id===member.id&&peer.sessionId===thread.id));
    hooks=await currentHooks();
    t.diagnostic(JSON.stringify({coldResumed:thread.id,newPid:replacement.pid,oldCachePruned:true,cacheVersion:targetVersion,completedHooks:completed.length,realModelCalls:0}));
  }
  assert.equal(errors.length,0);passed=true;t.diagnostic(JSON.stringify({foreground,thread:thread.id,pid:identity.pid,generation:identity.startedAt,originalThreadMcp:true,hooks:hooks.map((hook:any)=>({trust:hook.trustStatus,pathExists:existsSync(hook.sourcePath),source:hook.sourcePath})),realModelCalls:0}));
});
