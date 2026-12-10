import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { writeConfiguration } from '../config/configuration.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { loadConfig } from '../config/load.js';
import { ClaudeAdapter } from '../hosts/claude/adapter.js';
import { installedCacheDirectories } from '../install/installation.js';
import type { OwnedModRefresh } from '../integration/mod/owned-mod-refresh.js';
import { brokerCall } from '../ipc/ipc.js';
import { MOD_REVISION } from '../mod-revision.js';
import { nativeOwnership } from '../process/owned-native.js';
import { ownedProcessState } from '../process/process-stop.js';
import { processIdentity } from '../process/process.js';
import { PACKAGE_ROOT } from '../shared/package-location.js';
import { delay } from '../shared/time.js';
import { overrideEnvironment } from '../tests/support/environment.js';
import { temporaryDirectory } from '../tests/support/temporary.js';
import type { Endpoint, Message, Pair, Peer } from '../types.js';
import { readModelBody } from './model-http-fixture.js';
import { setupPublish } from './publish-fixture.js';

interface RefreshStatus {
  peers: Peer[];
  endpoints: Endpoint[];
  messages: Message[];
  pairs: Pair[];
}

interface ReloadProgress {
  kind: 'waiting' | 'reserved' | 'deferred' | 'force_required' | 'unavailable' | 'executed' | 'unknown';
  completedAt?: number;
  unknowns?: number;
  text?: string;
}

test('Windows 官方 Claude 后台：新版 Mod、核验空闲后的原生同会话接续与实际收发',
  {skip:process.platform!=='win32',timeout:168000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge');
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
      const delta=useTool?{type:'input_json_delta',partial_json:JSON.stringify({to:'nxbridge:codex',message:reply})}:{type:'text_delta',text:answer};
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
  let phase='安装',complete=false,peerId:string|undefined,db:DatabaseSync|undefined,status:RefreshStatus|undefined;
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
      t.diagnostic(JSON.stringify({phase,observedReloads,latestReload:reloadProgress(),refresh:refresh(),
        ownership:peerId&&nativeOwnership(home,peerId),
        peers:peers.map(({id,sessionId,owner,state,permission,model,effort,launchFailure})=>({id,sessionId,owner,state,permission,model,effort,launchFailure})),
        endpoints:status?.endpoints.filter(endpoint=>candidates.has(endpoint.peerId)).map(endpoint=>({
          peerId:endpoint.peerId,active:endpoint.active,pid:endpoint.pid,procStart:endpoint.procStart,epoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch,
          modRevision:endpoint.modRevision,modVersion:endpoint.modVersion,pendingContext:endpoint.pendingContext,
          permission:endpoint.nativePermission,decision:endpoint.nativeDecision,inbound:endpoint.nativeInbound,profile:endpoint.nativeProfile,
          background:endpoint.nativeBackground,health:endpoint.nativeHealth&&{
            state:endpoint.nativeHealth.state,tools:endpoint.nativeHealth.tools.length,lastProgressAt:endpoint.nativeHealth.lastProgressAt,
            lastEventAt:endpoint.nativeHealth.lastEventAt,completion:endpoint.nativeHealth.completion,
          },
        })),messages:status?.messages.map(({id,state})=>({id,state})),
        requests:requests.length,warmupObserved:requests.some(item=>item.text.includes(warmup)),modelErrors}));
    }
    try{db?.close();await temp.cleanup();}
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
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,claudeHome,codexHome,compatibilityWake:'strict'}),'utf8');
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
  const registerPath=path.join(cache[0]!,'hooks/register.js'),published=readFileSync(path.join(PACKAGE_ROOT,'publish/plugins/claude/hooks/register.js'));
  assert.deepEqual(readFileSync(registerPath),published);
  const oldRevision='0000000000000000',currentPlugin=published.toString('utf8');
  assert.ok(currentPlugin.includes(MOD_REVISION));

  writeFileSync(registerPath,currentPlugin.replaceAll(MOD_REVISION,oldRevision),'utf8');
  const sourceSession='native-owned-mod-refresh-source',local=await processIdentity(process.pid);
  const source=await brokerCall<{id:string}>('register',{host:'codex',sessionId:sourceSession,cwd:root,kind:'root',permission:'prompting',
    endpoint:{mode:'embedded',address:'',epoch:'native-owned-mod-refresh-source',pid:local.pid,procStart:local.startedAt}},{home});
  db=new DatabaseSync(path.join(home,'nxbridge.db'),{readOnly:true});
  const send=(body:string,callId:string)=>brokerCall<{message_id:string}>('send',
    {actor:{host:'codex',memberId:source.id,sessionId:sourceSession,callId},message:body},{home,start:false,timeout:35000});
  stage('启动真正的旧版后台并完成原生轮次');
  const initial=await send(warmup,'warmup');
  const first=await waitFor(async()=>{
    const view=await getStatus(),pair=view.pairs.find(item=>item.codex===source.id&&!item.archived),peer=view.peers.find(item=>item.id===pair?.claude);
    if(peer)peerId=peer.id;
    const endpoint=view.endpoints.find(item=>item.peerId===peer?.id&&item.active);
    if(peer&&pair&&endpoint?.modRevision===oldRevision&&endpoint.bindingEpoch&&endpoint.nativeDecision?.bash==='allow'&&
      endpoint.nativeInbound?.policy==='accept'&&endpoint.nativeProfile&&idle(endpoint)&&peer.state==='ready'&&
      view.messages.some(item=>item.id===initial.message_id&&item.state==='contextObserved')&&requests.some(item=>item.text.includes(warmup)))
      return {pair,peer,endpoint};
  },'旧版后台未登记原生权限、空闲和真实上下文回执',45000);
  peerId=first.peer.id;
  const before=nativeOwnership(home,peerId);
  assert.ok(before?.native&&before.executable);
  assert.equal(first.peer.owner,'nxbridge');assert.equal(before.sessionId,first.peer.sessionId);
  assert.equal(before.native.pid,first.endpoint.pid);assert.equal(before.native.startedAt,first.endpoint.procStart);
  assert.deepEqual(first.endpoint.nativeProfile?.flag,{model:'opus',effort:'high'});
  assert.equal(first.peer.permission,'bypass');

  writeFileSync(registerPath,published);
  stage('等待官方 Claude 报告真实重载结果');
  const inPlaceEndpoint=(view:RefreshStatus)=>view.endpoints.find(item=>item.peerId===peerId&&item.active&&item.modRevision===MOD_REVISION&&
    item.pid===before.native!.pid&&item.procStart===before.native!.startedAt);
  let completedAt=-1,inPlace=false;
  for(let attempt=0;attempt<4;attempt++){
    const observed=await waitFor(async()=>{
      const progress=reloadProgress();
      if(progress&&progress.kind!=='waiting'&&progress.kind!=='reserved'&&(progress.completedAt??-1)>completedAt)
        return {progress} as const;
      if(inPlaceEndpoint(await getStatus()))return {inPlace:true} as const;
    },'未收到官方宿主的重载结果',attempt===0?38000:14000);
    if('inPlace' in observed){
      inPlace=true;break;
    }
    const progress=observed.progress;
    observedReloads.push(progress);t.diagnostic(JSON.stringify({nativeReload:progress}));
    completedAt=progress.completedAt!;
    if(progress.kind==='unavailable'||progress.kind==='unknown'&&(progress.unknowns??0)>=3)break;
    if(progress.kind==='executed'){
      await waitFor(async()=>inPlaceEndpoint(await getStatus()),'官方 Claude 执行了重载，但未核验到原进程的新版 Mod',10000);
      inPlace=true;break;
    }
    if(attempt<3)await send('OWNED_MOD_REFRESH_RELOAD_TURN_'+attempt,'reload-turn-'+attempt);
  }
  if(inPlace){
    stage('宿主已在原进程重载，单独验证受保护的原生停止与恢复');
    const afterReloadTurn='OWNED_MOD_REFRESH_IN_PLACE_STOP';
    const completed=await send(afterReloadTurn,'in-place-idle');
    const endpoint=await waitFor(async()=>{
      const view=await getStatus(),current=inPlaceEndpoint(view);
      if(current&&idle(current)&&current.nativeBackground!.observedAt>first.endpoint.nativeBackground!.observedAt&&
        view.messages.some(item=>item.id===completed.message_id&&item.state==='contextObserved')&&
        requests.some(item=>item.text.includes(afterReloadTurn)))return current;
    },'原进程未发布重载后的空闲快照',10000);
    const adapter=new ClaudeAdapter(loadConfig(home),home);

    await brokerCall('pause',{pair_id:first.pair.id},{home,start:false});
    try{
      await adapter.preflightRestart(first.peer,endpoint);
      let committed=false;
      await adapter.release(first.peer,async agent=>{
        assert.equal(agent.status,'idle');assert.equal(agent.pid,before.native!.pid);
        await adapter.assertIdleWorkload(first.peer,endpoint);
        return ()=>{assert.equal(nativeOwnership(home,first.peer.id)?.id,before.id);committed=true;};
      });
      assert.ok(committed,'原生适配器没有提交受保护的停止');
      await waitFor(async()=>await ownedProcessState(before.native!)==='dead'?true:undefined,'旧代次未确认退出',10000);
      await adapter.wake(first.peer,undefined,undefined,undefined,{configHome:before.configHome,executable:before.executable,profileId:before.profileId});
      assert.equal(refresh(),undefined,'原进程重载成功时不应产生自动后台重启记录');
    }finally{adapter.close();}
    await brokerCall('resume',{pair_id:first.pair.id},{home,start:false});
  }else{
    const terminal=observedReloads.at(-1);
    assert.ok(terminal?.kind==='unavailable'||terminal?.kind==='unknown'&&(terminal.unknowns??0)>=3,'真实重载未触发重启兜底');
  }
  stage('核验自动停止旧代次并以原会话恢复');
  const updated=await waitFor(async()=>{
    const view=await getStatus(),update=refresh();
    if(update?.phase==='failed')assert.fail(JSON.stringify(update));
    if(!inPlace&&update?.phase!=='ready')return;
    const endpoint=view.endpoints.find(item=>item.peerId===peerId&&item.active);
    return endpoint?.modRevision===MOD_REVISION&&endpoint.bindingEpoch&&endpoint.nativeInbound?.policy==='accept'&&
      (endpoint.pid!==before.native!.pid||endpoint.procStart!==before.native!.startedAt)?{view,endpoint,update}:undefined;
  },'后台未自动恢复并登记当前 Mod',45000);
  const after=nativeOwnership(home,peerId);
  assert.ok(after?.native);
  assert.notEqual(after.id,before.id);
  assert.equal(await ownedProcessState(before.native),'dead');
  assert.equal(await ownedProcessState(after.native),'alive');
  assert.equal(after.sessionId,before.sessionId);
  assert.equal(after.configHome,before.configHome);assert.equal(after.executable,before.executable);assert.equal(after.profileId,before.profileId);
  assert.equal(updated.endpoint.pid,after.native.pid);assert.equal(updated.endpoint.procStart,after.native.startedAt);
  assert.notEqual(updated.endpoint.bindingEpoch,first.endpoint.bindingEpoch);
  assert.ok(!updated.view.endpoints.some(item=>item.peerId===peerId&&item.active&&item.epoch===first.endpoint.epoch));
  if(!inPlace){
    assert.ok(updated.update);
    assert.deepEqual(updated.update.source,{epoch:first.endpoint.epoch,bindingEpoch:first.endpoint.bindingEpoch,pid:before.native.pid,procStart:before.native.startedAt});
    assert.equal(updated.update.committed,true);assert.equal(updated.update.roomId,first.pair.id);
    assert.equal(updated.update.targetRevision,MOD_REVISION);assert.equal(updated.update.nativeLaunchId,after.id);
  }
  const peer=updated.view.peers.find(item=>item.id===peerId);
  assert.equal(peer?.sessionId,first.peer.sessionId);assert.equal(peer?.owner,'nxbridge');assert.equal(peer?.permission,first.peer.permission);
  assert.equal(updated.view.pairs.find(item=>item.id===first.pair.id&&!item.archived)?.claude,peerId);
  assert.equal(updated.endpoint.nativePermission?.mode,first.endpoint.nativePermission?.mode);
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
  assert.ok(requests.some(item=>item.text.includes(incoming)&&item.text.includes(warmup)),'同一会话的原生请求未保留历史');
  assert.ok(requests.every(item=>item.model===first.endpoint.nativeProfile!.model));
  assert.deepEqual(readFileSync(registerPath),published);assert.equal(readFileSync(settingsPath,'utf8'),userSettings);
  assert.deepEqual(modelErrors,[]);
  complete=true;
  t.diagnostic(JSON.stringify({nativeReloads:observedReloads,automaticFallback:!inPlace,guardedNativeStop:true,oldPid:before.native.pid,newPid:after.native.pid,sameSession:after.sessionId,
    revision:MOD_REVISION,permission:peer?.permission,inbound:updated.endpoint.nativeInbound?.policy,incoming:sent.message_id,
    linkedReply:outgoing.id,realModelCalls:0}));
});
