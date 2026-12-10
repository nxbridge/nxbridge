import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {stripVTControlCharacters} from 'node:util';
import { writeConfiguration } from '../config/configuration.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { loadConfig } from '../config/load.js';
import { ClaudeAdapter } from '../hosts/claude/adapter.js';
import { claudeChild } from '../hosts/claude/claude-child.js';
import { installedCacheDirectories } from '../install/installation.js';
import {verifyPublish} from '../install/runtime-install.js';
import {MOD_RELOAD_UNKNOWN_LIMIT,type ReloadUpdate} from '../integration/mod/mod-reload.js';
import type { OwnedModRefresh } from '../integration/mod/owned-mod-refresh.js';
import { brokerCall } from '../ipc/ipc.js';
import { MOD_REVISION } from '../mod-revision.js';
import { nativeOwnership } from '../process/owned-native.js';
import {ownedProcesses} from '../process/owned-processes.js';
import type {SessionRecord} from '../hosts/claude/claude-inbox.js';
import { ownedProcessState } from '../process/process-stop.js';
import {claudeBackgroundHost, processArguments, processIdentity } from '../process/process.js';
import {sessionEvidenceFile} from '../hosts/session-launch.js';
import { resolveCli } from '../process/host-command.js';
import { PACKAGE_ROOT } from '../shared/package-location.js';
import {readJson,sameDirectory} from '../shared/files.js';
import { delay } from '../shared/time.js';
import { atomicWriteFile } from '../storage/atomic-file.js';
import { overrideEnvironment } from '../tests/support/environment.js';
import { temporaryDirectory } from '../tests/support/temporary.js';
import type { Endpoint, Message, Pair, Peer } from '../types.js';
import { readModelBody } from './model-http-fixture.js';
import { setupPublish } from './publish-fixture.js';
import {NativeTerminal} from './terminal-fixture.js';

interface RefreshStatus {
  peers: Peer[];
  endpoints: Endpoint[];
  messages: Message[];
  pairs: Pair[];
}

interface ReloadProgress {
  kind: Exclude<ReloadUpdate['kind'],'reserve'|'blocked'>|'reserved';
  completedAt?: number;
  unknowns?: number;
  text?: string;
}

test('Windows 官方 Claude 后台：原生重载无法完成时协调器自动接续原会话并实际收发',
  {skip:process.platform!=='win32',timeout:168000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge');
  const priorDirectory=process.env.NXBRIDGE_TEST_PREVIOUS_PUBLISH;
  const relativeMod='plugins/claude/hooks/register.js';
  const priorContents=new Map<string,Buffer>(),prior=priorDirectory?verifyPublish(priorDirectory,priorContents):undefined;
  const priorCode=priorContents.get(relativeMod);
  const claudeHome=path.join(root,'claude'),codexHome=path.join(root,'codex');
  for(const directory of [home,claudeHome,codexHome])mkdirSync(directory);
  const warmup='OWNED_MOD_REFRESH_WARMUP',incoming='OWNED_MOD_REFRESH_INCOMING',reply='OWNED_MOD_REFRESH_REPLY';
  const replyTool='owned-mod-refresh-reply';
  const requests:{text:string;model:string;result?:{is_error?:boolean}}[]=[],modelErrors:string[]=[];
  const model=http.createServer(async(req,res)=>{
    try{
      const raw=await readModelBody(req);
      if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){
        res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":1,"data":[]}');return;
      }
      const body=JSON.parse(raw.toString()),main=body.tools?.some((tool:{name:string})=>tool.name==='ListAgents');
      const text=JSON.stringify(body.messages??[]),result=body.messages?.flatMap((item:any)=>Array.isArray(item.content)?item.content:[])
        .find((item:any)=>item.type==='tool_result'&&item.tool_use_id===replyTool);
      if(main)requests.push({text,model:body.model,result});
      const useTool=main&&text.includes(incoming)&&!result&&body.stream;
      const answer=main?'OWNED_MOD_REFRESH_DONE':JSON.stringify(body.system).includes('security monitor')?'<severity>0</severity>':'{"state":"done"}';
      const message={id:'msg-'+Date.now(),type:'message',role:'assistant',model:body.model,content:[{type:'text',text:answer}],
        stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:10,output_tokens:1}};
      if(!body.stream){
        res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(message));return;
      }
      const block=useTool?{type:'tool_use',id:replyTool,name:'SendMessage',input:{}}:{type:'text',text:''};

      const replyTo=useTool?[...text.slice(0,text.lastIndexOf(incoming)).matchAll(/\[nxbridge message_id=([a-f0-9-]{36})\b/gi)].at(-1)?.[1]:undefined;
      if(useTool)assert.ok(replyTo,'真实来信上下文缺少可关联的消息编号');
      const delta=useTool?{type:'input_json_delta',partial_json:JSON.stringify({to:'nxbridge:codex#'+replyTo,message:reply})}:{type:'text_delta',text:answer};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const event of [
        {type:'message_start',message:{...message,content:[],stop_reason:null}},
        {type:'content_block_start',index:0,content_block:block},{type:'content_block_delta',index:0,delta},
        {type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:useTool?'tool_use':'end_turn'},usage:{output_tokens:5}},
        {type:'message_stop'},
      ])res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
      res.end();
    }catch(error){
      modelErrors.push(String(error));if(!res.headersSent)res.writeHead(500);res.end(String(error));
    }
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const env={NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudeHome,CODEX_HOME:codexHome,ANTHROPIC_API_KEY:'owned-mod-refresh-local-only',
    ANTHROPIC_BASE_URL:`http://127.0.0.1:${(model.address() as AddressInfo).port}`,DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
  const restoreEnvironment=overrideEnvironment(env);
  let phase='安装',complete=false,peerId:string|undefined,db:DatabaseSync|undefined,status:RefreshStatus|undefined,attachment:NativeTerminal|undefined;
  const pluginFiles:{source:string;file:string;oldRevision:string}[]=[];
  let oldModRevision:string|undefined;
  const observedReloads:ReloadProgress[]=[];
  const readSetting=<T,>(key:string):T|undefined=>{
    const row=db?.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row?JSON.parse(String(row.value)) as T:undefined;
  };
  const refresh=()=>readSetting<OwnedModRefresh>('modReloadRestart:'+peerId);
  const reloadProgress=()=>readSetting<{progress?:ReloadProgress}>('modReload:'+peerId)?.progress;
  t.after(async()=>{
    if(!complete){

      const peers=status?.peers.filter(peer=>peer.host==='claude')??[];
      const candidates=new Set(peers.map(peer=>peer.id));
      const pluginRevisions=pluginFiles.map(({source,file})=>{
        const content=existsSync(file)?readFileSync(file,'utf8'):undefined;
        return {source,revision:[MOD_REVISION,oldModRevision,...pluginFiles.map(plugin=>plugin.oldRevision)].find(revision=>revision&&content?.includes(revision))};
      });
      const adapter=new ClaudeAdapter(loadConfig(home),home);
      const owner=peerId&&nativeOwnership(home,peerId);
      let nativeAgents,ownedGenerations;
      try{
        if(owner&&typeof owner==='object')nativeAgents=(await adapter.list(owner.sessionId,owner.configHome,3000))
          .filter(agent=>agent.sessionId===owner.sessionId||agent.id===owner.handle)
          .map(({id,sessionId,pid,status,kind})=>({id,sessionId,pid,status,kind}));
        if(owner&&typeof owner==='object')ownedGenerations=await Promise.all(ownedProcesses(home).records
          .filter(record=>record.peerId===owner.peerId&&record.proof.launchId===owner.id)
          .map(async ({identity,role,windowsJob,posixGroup})=>{
            let hostFlags:string[]|undefined;
            try{hostFlags=(await processArguments(identity,2000)).filter(arg=>/^--(?:bg-pty-host|bg-spare|resume|session-id|bg)(?:=|$)/.test(arg)).map(arg=>arg.split('=',1)[0]!);}catch{}
            return {pid:identity.pid,parentPid:identity.parentPid,procStart:identity.startedAt,role,windowsJob:!!windowsJob,posixGroup:!!posixGroup,hostFlags};
          }));
      }catch(error){nativeAgents={error:String(error)};}finally{adapter.close();}
      t.diagnostic(JSON.stringify({phase,pluginRevisions,observedReloads,latestReload:reloadProgress(),refresh:refresh(),
        ownership:owner,child:peerId&&claudeChild(home,peerId),nativeAgents,ownedGenerations,
        peers:peers.map(({id,sessionId,owner,state,permission,model,effort,launchFailure})=>({id,sessionId,owner,state,permission,model,effort,launchFailure})),
        endpoints:status?.endpoints.filter(endpoint=>candidates.has(endpoint.peerId)).map(endpoint=>({
          peerId:endpoint.peerId,active:endpoint.active,pid:endpoint.pid,procStart:endpoint.procStart,epoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch,
          modRevision:endpoint.modRevision,modVersion:endpoint.modVersion,pendingContext:endpoint.pendingContext,
          configHome:endpoint.configHome,nativeSession:endpoint.nativeSession,managedSessionId:endpoint.managedSessionId,
          permission:endpoint.nativePermission,decision:endpoint.nativeDecision,inbound:endpoint.nativeInbound,profile:endpoint.nativeProfile,
          background:endpoint.nativeBackground,health:endpoint.nativeHealth&&{
            state:endpoint.nativeHealth.state,tools:endpoint.nativeHealth.tools.length,lastProgressAt:endpoint.nativeHealth.lastProgressAt,
            lastEventAt:endpoint.nativeHealth.lastEventAt,completion:endpoint.nativeHealth.completion,
          },
        })),messages:status?.messages.map(({id,state})=>({id,state})),
        requests:requests.length,warmupObserved:requests.some(item=>item.text.includes(warmup)),modelErrors}));
    }
    try{db?.close();try{await attachment?.close();}finally{await temp.cleanup();}}
    finally{model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));restoreEnvironment();}
  });
  const stage=(name:string)=>{phase=name;t.diagnostic(name);};
  const getStatus=async()=>status=await brokerCall<RefreshStatus>('status',{}, {home,start:false,timeout:5000});
  const idle=(endpoint:Endpoint)=>endpoint.nativeHealth?.state==='ready'&&endpoint.nativeHealth.tools.length===0&&
    endpoint.nativeBackground?.tasks===0&&endpoint.nativeBackground.crons===0&&endpoint.nativeBackground.observedAt>=endpoint.nativeHealth.lastProgressAt;
  const waitFor=async<T,>(predicate:()=>T|undefined|Promise<T|undefined>,reason:string,ms:number):Promise<T>=>{
    const deadline=performance.now()+ms;
    for(;;){
      const value=await predicate();
      if(value!==undefined)return value;
      assert.ok(performance.now()<deadline,reason);
      await delay(250);
    }
  };
  const official=resolveCli('claude'),launcher=path.join(root,'claude-launcher.mjs'),claudeCommand=[process.execPath,launcher];


  writeFileSync(launcher,`import{spawn}from'node:child_process';
    const args=process.argv.slice(2);
    if(args.includes('--bg')&&!args.includes('--resume'))args.unshift('--disable-slash-commands');
    const child=spawn(${JSON.stringify(official.command)},[...${JSON.stringify(official.prefix)},...args],{stdio:'inherit',windowsHide:true});
    child.on('exit',code=>process.exit(code??1));child.on('error',()=>process.exit(1));`,'utf8');
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,claudeHome,codexHome,claudeCommand,compatibilityWake:'strict'}),'utf8');
  writeConfiguration(home,[{key:'partners.claude.model',value:'opus'},{key:'partners.claude.effort',value:'high'}],'setup');
  writeFileSync(path.join(codexHome,'config.toml'),'web_search="disabled"\n[features]\napps=false\nremote_plugin=false\n','utf8');
  const projects=Object.fromEntries([root,realpathSync.native(root)].map(directory=>[directory.replaceAll('\\','/'),{hasTrustDialogAccepted:true}]));
  writeFileSync(path.join(claudeHome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,
    customApiKeyResponses:{approved:[env.ANTHROPIC_API_KEY.slice(-20)],rejected:[]},projects}),'utf8');
  const settingsPath=path.join(claudeHome,'settings.json');

  writeFileSync(settingsPath,JSON.stringify({autoUpdatesChannel:'stable',skipDangerousModePermissionPrompt:true,
    crossSessionInbound:'accept',permissions:{defaultMode:'default'},
    env:{ANTHROPIC_API_KEY:env.ANTHROPIC_API_KEY,ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}),'utf8');
  await setupPublish();
  const userSettings=readFileSync(settingsPath,'utf8'),cache=installedCacheDirectories(claudeHome,'claude');
  assert.equal(cache.length,1);
  const published=readFileSync(path.join(PACKAGE_ROOT,'publish',relativeMod)),currentPlugin=published.toString('utf8');
  if(prior){
    assert.ok(priorCode&&!priorCode.equals(published),'必须提供真正不同的历史 Mod');
    assert.deepEqual(priorContents.get('plugins/claude/hooks/hooks.json'),readFileSync(path.join(PACKAGE_ROOT,'publish/plugins/claude/hooks/hooks.json')),
      '历史 Mod 的加载声明必须与夹具中的现行入口兼容');
  }
  pluginFiles.push(
    {source:'本地市场源',file:path.join(home,'marketplace/plugins/claude/hooks/register.js'),oldRevision:'0000000000000001'},
    {source:'官方安装缓存',file:path.join(cache[0]!,'hooks/register.js'),oldRevision:'0000000000000002'},
  );
  assert.ok(currentPlugin.includes(MOD_REVISION));
  for(const {file} of pluginFiles)assert.deepEqual(readFileSync(file),published);

  for(const item of pluginFiles)atomicWriteFile(item.file,priorCode??Buffer.from(currentPlugin.replaceAll(MOD_REVISION,item.oldRevision),'utf8'));
  const sourceSession='native-owned-mod-refresh-source',local=await processIdentity(process.pid);
  const source=await brokerCall<{id:string}>('register',{host:'codex',sessionId:sourceSession,cwd:root,kind:'root',permission:'prompting',
    endpoint:{mode:'embedded',address:'',epoch:'native-owned-mod-refresh-source',pid:local.pid,procStart:local.startedAt}},{home});
  db=new DatabaseSync(path.join(home,'nxbridge.db'),{readOnly:true});
  const send=(body:string,callId:string)=>brokerCall<{message_id:string}>('send',
    {actor:{host:'codex',memberId:source.id,sessionId:sourceSession,callId},message:body},{home,start:false,timeout:35000});
  stage(prior?'启动历史发布 Mod 的后台并完成原生轮次':'启动合成过期修订的后台并完成原生轮次');
  const initial=await send(warmup,'warmup');
  const first=await waitFor(async()=>{
    const view=await getStatus(),pair=view.pairs.find(item=>item.codex===source.id&&!item.archived),peer=view.peers.find(item=>item.id===pair?.claude);
    if(peer)peerId=peer.id;
    const endpoint=view.endpoints.find(item=>item.peerId===peer?.id&&item.active);
    if(peer&&pair&&endpoint&&endpoint.bindingEpoch&&endpoint.nativeDecision?.bash==='allow'&&
      endpoint.nativeInbound?.policy==='accept'&&endpoint.nativeProfile&&idle(endpoint)&&peer.state==='ready'&&
      view.messages.some(item=>item.id===initial.message_id&&item.state==='contextObserved')&&requests.some(item=>item.text.includes(warmup))){
      const revision=endpoint.modRevision;
      assert.ok(revision&&revision!==MOD_REVISION,'已完成真实轮次的后台没有加载过期模块');
      if(priorCode)assert.ok(/^[a-f0-9]{16}$/.test(revision)&&priorCode.includes(revision),'原生 Mod 修订号必须来自历史发布字节');
      else assert.ok(pluginFiles.some(plugin=>plugin.oldRevision===revision),'原生修订号必须来自任一隔离入口');
      return {pair,peer,endpoint,revision};
    }
  },'旧版后台未登记原生权限、空闲和真实上下文回执',45000);
  peerId=first.peer.id;
  oldModRevision=first.revision;
  const before=nativeOwnership(home,peerId);
  assert.ok(before?.native&&before.executable);
  const originalNative=await processIdentity(before.native.pid),originalArguments=await processArguments(originalNative);
  assert.ok(originalArguments.includes('--disable-slash-commands'),'原宿主必须实际收到禁用命令参数');
  assert.equal(first.peer.owner,'nxbridge');assert.equal(before.sessionId,first.peer.sessionId);
  assert.equal(before.native.pid,first.endpoint.pid);assert.equal(before.native.startedAt,first.endpoint.procStart);
  assert.deepEqual(first.endpoint.nativeProfile?.flag,{model:'opus',effort:'high'});
  assert.equal(first.peer.permission,'bypass');
  t.diagnostic(JSON.stringify({oldModRevision:first.revision,oldBytesOrigin:prior?'校验过的历史发布':'合成过期修订',
    oldBuild:prior?.buildId,oldEntrySha256:prior?.files[relativeMod]}));
  const nativeRecord=()=>{try{return readJson<SessionRecord>(path.join(before.configHome,'sessions',before.native!.pid+'.json'));}catch{return;}};
  const exactNative=()=>{const value=nativeRecord();return value?.pid===before.native!.pid&&value.sessionId===before.sessionId&&
    (value.procStartFt??value.procStart)===before.native!.startedAt&&value.kind==='bg'?value:undefined;};
  await waitFor(()=>exactNative()?.unwatched===true?true:undefined,'未核验无人附加的原生后台',10000);
  stage('让真实终端附加同一原生后台');
  assert.ok(before.handle);
  const originalController=await claudeBackgroundHost(originalNative,before.sessionId);
  assert.ok(originalController&&originalController.pid===originalNative.parentPid,'原后台缺少同一 SID 的专属 PTY');
  attachment=await NativeTerminal.start(root,home,official.command,[...official.prefix,'attach',before.handle],root,
    {...process.env,TERM:'xterm-256color',COLORTERM:'truecolor'});
  await attachment.wait(()=>stripVTControlCharacters(attachment!.output).includes(initial.message_id),'附加终端未显示原会话历史',12000);
  await waitFor(()=>{const value=exactNative();return value&&value.unwatched!==true?true:undefined;},'原生后台没有登记真实附加',10000);

  for(const {file} of pluginFiles)atomicWriteFile(file,published);
  stage('等待官方 Claude 报告真实重载结果');
  const inPlaceEndpoint=(view:RefreshStatus)=>view.endpoints.find(item=>item.peerId===peerId&&item.active&&item.modRevision===MOD_REVISION&&
    item.pid===before.native!.pid&&item.procStart===before.native!.startedAt);
  let completedAt=-1;
  const nativeRefusal=/(?:no command named \/reload-plugins in this session|\/reload-plugins runs in the attached session)$/;
  for(let attempt=0;attempt<MOD_RELOAD_UNKNOWN_LIMIT;attempt++){
    const observed=await waitFor(async()=>{
      const progress=reloadProgress();
      if(progress&&progress.kind!=='waiting'&&progress.kind!=='reserved'&&(progress.completedAt??-1)>completedAt)
        return {progress} as const;
      if(inPlaceEndpoint(await getStatus()))return {inPlace:true} as const;
    },'未收到官方宿主的重载结果',attempt===0?38000:20000);
    if('inPlace' in observed)assert.fail('官方宿主已在原进程加载新版，未触发此用例要核验的协调器重启兜底');
    const progress=observed.progress;
    observedReloads.push(progress);t.diagnostic(JSON.stringify({nativeReload:progress}));
    completedAt=progress.completedAt!;
    if(progress.kind==='unavailable'||progress.kind==='unknown'&&(progress.unknowns??0)>=MOD_RELOAD_UNKNOWN_LIMIT)break;
    if(progress.kind==='executed'){
      await waitFor(async()=>inPlaceEndpoint(await getStatus()),'官方 Claude 执行了重载，但未核验到原进程的新版 Mod',10000);
      assert.fail('官方宿主已在原进程加载新版，未触发此用例要核验的协调器重启兜底');
    }
    assert.equal(progress.kind,'unknown');
    assert.match(progress.text??'',nativeRefusal);
    if(attempt<MOD_RELOAD_UNKNOWN_LIMIT-1)await send('OWNED_MOD_REFRESH_RELOAD_TURN_'+attempt,'reload-turn-'+attempt);
  }
  const terminal=observedReloads.at(-1);
  assert.ok(terminal?.kind==='unavailable'||prior&&terminal?.kind==='unknown'&&terminal.unknowns===MOD_RELOAD_UNKNOWN_LIMIT,
    '只接受宿主明确拒绝，或历史 Mod 已经达到真实拒绝的重试上限');
  assert.match(terminal.text??'',nativeRefusal);
  stage('核验附加期间保留原进程和旧 Mod');
  await waitFor(async()=>{
    const view=await getStatus(),update=refresh(),value=exactNative();
    if(update?.phase!=='waiting'||update.code!=='claude_attachment_unverified'||!value||value.unwatched===true)return;
    assert.equal(update.committed,undefined);
    assert.ok(view.endpoints.some(item=>item.peerId===peerId&&item.active&&item.epoch===first.endpoint.epoch&&item.modRevision===first.revision));
    assert.equal(await ownedProcessState(before.native!),'alive');
    return true;
  },'已附加的真实后台没有报告等待，或旧代次已被停止',12000);
  attachment.send('\x1a');await attachment.close();attachment=undefined;
  await waitFor(()=>exactNative()?.unwatched===true?true:undefined,'真实终端脱离后没有登记无人附加',10000);
  stage('核验自动停止旧代次并以原会话恢复');
  const updated=await waitFor(async()=>{
    const view=await getStatus(),update=refresh();
    if(update?.phase==='failed')assert.fail(JSON.stringify(update));
    if(update?.phase!=='ready')return;
    const endpoint=view.endpoints.find(item=>item.peerId===peerId&&item.active);
    return endpoint?.modRevision===MOD_REVISION&&endpoint.bindingEpoch&&endpoint.nativeInbound?.policy==='accept'&&
      (endpoint.pid!==before.native!.pid||endpoint.procStart!==before.native!.startedAt)?{view,endpoint,update}:undefined;
  },'后台未自动恢复并登记当前 Mod',45000);
  const after=nativeOwnership(home,peerId);
  assert.ok(after?.native);
  const resumedNative=await processIdentity(after.native.pid),resumedArguments=await processArguments(resumedNative);
  assert.ok(resumedArguments.includes('--disable-slash-commands'),'接续宿主必须保留禁用命令参数');
  assert.notEqual(after.id,before.id);
  assert.equal(await ownedProcessState(before.native),'dead');
  assert.equal(await ownedProcessState(originalController),'dead','旧代次的专属 PTY 必须一并退出');
  assert.equal(await ownedProcessState(after.native),'alive');
  assert.equal(after.sessionId,before.sessionId);
  assert.equal(after.handle,before.handle);
  assert.equal(after.configHome,before.configHome);assert.equal(after.executable,before.executable);assert.equal(after.profileId,before.profileId);
  assert.equal(updated.endpoint.pid,after.native.pid);assert.equal(updated.endpoint.procStart,after.native.startedAt);
  assert.notEqual(updated.endpoint.bindingEpoch,first.endpoint.bindingEpoch);
  assert.ok(!updated.view.endpoints.some(item=>item.peerId===peerId&&item.active&&item.epoch===first.endpoint.epoch));
  assert.deepEqual(updated.update.source,{epoch:first.endpoint.epoch,bindingEpoch:first.endpoint.bindingEpoch,pid:before.native.pid,procStart:before.native.startedAt});
  assert.equal(updated.update.committed,true);assert.equal(updated.update.roomId,first.pair.id);
  assert.equal(updated.update.targetRevision,MOD_REVISION);
  assert.equal(updated.update.nativeLaunchId,undefined);assert.equal(updated.update.workerLaunchId,undefined);
  assert.equal(updated.update.launchPendingSince,undefined);assert.equal(updated.update.launchOutcomeUnknown,undefined);
  const peer=updated.view.peers.find(item=>item.id===peerId);
  const resumedController=await claudeBackgroundHost(resumedNative);
  assert.ok(peer&&resumedController&&resumedController.pid===resumedNative.parentPid,'恢复后缺少同一会话的新专属 PTY');
  const controllerArgs=await processArguments(resumedController);
  const resumeArg=controllerArgs.flatMap((arg,i)=>arg==='--resume'?[controllerArgs[i+1]]:
    arg.startsWith('--resume=')?[arg.slice(9)]:[])[0];
  const history=after.sessionId&&sessionEvidenceFile('claude',after.configHome,after.sessionId);
  t.diagnostic(JSON.stringify({resumedControllerSelector:{isSessionId:resumeArg===after.sessionId,
    isAbsolute:!!resumeArg&&path.isAbsolute(resumeArg),isHistory:!!resumeArg&&!!history&&sameDirectory(resumeArg,history),
    isEndpointTranscript:!!resumeArg&&!!updated.endpoint.nativeSession?.transcriptPath&&sameDirectory(resumeArg,updated.endpoint.nativeSession.transcriptPath)}}));
  const workloadAdapter=new ClaudeAdapter(loadConfig(home),home);
  try{await workloadAdapter.assertIdleWorkload(peer,updated.endpoint);}finally{workloadAdapter.close();}
  assert.equal(peer?.sessionId,first.peer.sessionId);assert.equal(peer?.owner,'nxbridge');assert.equal(peer?.permission,first.peer.permission);
  assert.equal(updated.view.pairs.find(item=>item.id===first.pair.id&&!item.archived)?.claude,peerId);
  assert.equal(updated.endpoint.nativeDecision?.bash,first.endpoint.nativeDecision?.bash);
  assert.equal(updated.endpoint.nativeInbound?.policy,first.endpoint.nativeInbound?.policy);
  assert.deepEqual(updated.endpoint.nativeProfile?.flag,first.endpoint.nativeProfile?.flag);
  stage('新版 Mod 通过原生会话收件并关联回信');
  const sent=await send(incoming,'after-refresh');
  const outgoing=await waitFor(async()=>{
    const view=await getStatus(),message=view.messages.find(item=>item.id===sent.message_id),replies=view.messages.filter(item=>item.body===reply);
    if(message&&['contextObserved','responded'].includes(message.state)&&replies.length&&
      requests.some(item=>item.text.includes(sent.message_id)&&item.result&&!item.result.is_error)){
      assert.equal(replies.length,1);return replies[0]!;
    }
  },'官方 Claude 未收到新消息或实际 SendMessage 工具未返回',20000);
  assert.equal(outgoing.from,peerId);assert.equal(outgoing.to,source.id);assert.equal(outgoing.inReplyTo,sent.message_id);
  assert.equal((await getStatus()).endpoints.find(item=>item.peerId===peerId&&item.active)?.nativePermission?.mode,first.endpoint.nativePermission?.mode);
  assert.ok(requests.some(item=>item.text.includes(incoming)&&item.text.includes(warmup)),'同一会话的原生请求未保留历史');
  assert.ok(requests.every(item=>item.model===first.endpoint.nativeProfile!.model));
  for(const {file} of pluginFiles)assert.deepEqual(readFileSync(file),published);
  assert.equal(readFileSync(settingsPath,'utf8'),userSettings);
  assert.deepEqual(modelErrors,[]);
  complete=true;
  t.diagnostic(JSON.stringify({nativeReloads:observedReloads,automaticFallback:true,guardedNativeStop:true,preservedWhileAttached:true,oldPid:before.native.pid,newPid:after.native.pid,sameSession:after.sessionId,
    oldController:originalController.pid,newController:resumedController.pid,revision:MOD_REVISION,permission:peer?.permission,inbound:updated.endpoint.nativeInbound?.policy,incoming:sent.message_id,
    linkedReply:outgoing.id,originalNativeFlag:originalArguments.includes('--disable-slash-commands'),resumedNativeFlag:resumedArguments.includes('--disable-slash-commands'),realModelCalls:0}));
});
