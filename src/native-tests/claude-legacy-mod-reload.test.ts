import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {installedCacheDirectories} from '../install/installation.js';
import {verifyPublish} from '../install/runtime-install.js';
import {formatGlobalStatus} from '../integration/mcp/presentation.js';
import {brokerCall} from '../ipc/ipc.js';
import {MOD_REVISION} from '../mod-revision.js';
import {resolveCli,runCli} from '../process/host-command.js';
import {nativeOwnership,type NativeOwnership} from '../process/owned-native.js';
import {ownedProcessState} from '../process/process-stop.js';
import {processArguments,processIdentity} from '../process/process.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {atomicWriteFile} from '../storage/atomic-file.js';
import {overrideEnvironment} from '../tests/support/environment.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import type {Endpoint,Message,Pair,Peer} from '../types.js';
import {readModelBody} from './model-http-fixture.js';
import {setupPublish} from './publish-fixture.js';

const priorPath=process.env.NXBRIDGE_TEST_PREVIOUS_PUBLISH;
const entry='plugins/claude/hooks/register.js',oldRevision='aaef71bbb8c5dbf8',oldBuild='0.1.2-5bbb7c83c52f',
  oldHash='f660bfc65bbe8ac9374091003987ff0b493dbbfa4715d1dea01636ec910eddaa';
const legacyText='后台 Claude 的旧版插件不报告重载结果，nxbridge 无法安全地自动重启它；它会继续用旧版插件工作，下次启动时自动加载新版。';
const warmup='W2A1_NATIVE_LEGACY_WARMUP';
interface LegacyStatus {
  peers:Peer[];endpoints:Endpoint[];pairs:Pair[];messages:Message[];
  capabilities?:{integrationIssues?:{peerId:string;code:string;state?:string;hold_code?:string;human_message?:string;model_message?:string}[]};
}

async function waitFor<T>(check:()=>Promise<T|undefined>,reason:string,budget:number):Promise<T>{
  const deadline=performance.now()+budget;
  for(;;){
    const found=await check();if(found!==undefined)return found;
    assert.ok(performance.now()<deadline,reason);
    await delay(250);
  }
}

for(const disabled of [false,true])test(`Windows 官方 Claude W2a.1 旧 Mod ${disabled?'禁用斜杠命令仍收信，用户停止后普通恢复':'启用斜杠命令时原进程原会话加载新版'}`,
  {skip:process.platform!=='win32'?'只验收 Windows 官方后台':!priorPath?'须提供真实 W2a.1 发布目录':false,timeout:168000},async t=>{
  const bytes=new Map<string,Buffer>(),prior=verifyPublish(priorPath!,bytes),oldCode=bytes.get(entry);
  assert.equal(prior.buildId,oldBuild);assert.equal(prior.files[entry],oldHash);
  assert.ok(oldCode);assert.ok(oldCode.includes(oldRevision));
  const published=readFileSync(path.join(PACKAGE_ROOT,'publish',entry));
  assert.ok(!published.equals(oldCode)&&published.includes(MOD_REVISION));

  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge');
  const claudeHome=path.join(root,'claude'),codexHome=path.join(root,'codex');
  for(const directory of [home,claudeHome,codexHome])mkdirSync(directory);
  let phase='安装',completed=false,memberId:string|undefined,db:DatabaseSync|undefined,status:LegacyStatus|undefined;
  let requestedReply:{input:string;answer:string;id:string}|undefined;
  const modelErrors:string[]=[],requests:{body:string;completedTool?:string}[]=[];

  const model=http.createServer(async(req,res)=>{
    try{
      const raw=await readModelBody(req);
      if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){
        res.writeHead(200,{'content-type':'application/json'});res.end('{"input_tokens":1,"data":[]}');return;
      }
      const input=JSON.parse(raw.toString()),body=JSON.stringify(input.messages??[]);
      const main=input.tools?.some((tool:{name:string})=>tool.name==='ListAgents');
      const reply=requestedReply;
      const result=reply&&input.messages?.flatMap((message:any)=>Array.isArray(message.content)?message.content:[])
        .find((item:any)=>item.type==='tool_result'&&item.tool_use_id===reply.id);
      if(main)requests.push({body,...(result&&!result.is_error&&reply?{completedTool:reply.id}:{})});
      const useTool=main&&reply&&body.includes(reply.input)&&!result&&input.stream;

      const replyTo=useTool?[...body.slice(0,body.lastIndexOf(reply.input)).matchAll(/\[nxbridge message_id=([a-f0-9-]{36})\b/gi)].at(-1)?.[1]:undefined;
      if(useTool)assert.ok(replyTo,'来信没有在实际 Claude 上下文提供可回复的消息编号');
      const answer=main?'W2A1_NATIVE_LEGACY_DONE':JSON.stringify(input.system).includes('security monitor')?'<severity>0</severity>':'{"state":"done"}';
      const message={id:'msg-'+Date.now(),type:'message',role:'assistant',model:input.model,content:[{type:'text',text:answer}],
        stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:10,output_tokens:1}};
      if(!input.stream){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(message));return;}
      const block=useTool?{type:'tool_use',id:reply.id,name:'SendMessage',input:{}}:{type:'text',text:''};
      const delta=useTool?{type:'input_json_delta',partial_json:JSON.stringify({to:'nxbridge:codex#'+replyTo,message:reply.answer})}:{type:'text_delta',text:answer};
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
  const env={NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudeHome,CODEX_HOME:codexHome,ANTHROPIC_API_KEY:'w2a1-legacy-native-local-only',
    ANTHROPIC_BASE_URL:`http://127.0.0.1:${(model.address() as AddressInfo).port}`,DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
  const restoreEnvironment=overrideEnvironment(env);
  const setting=<T,>(key:string):T|undefined=>{
    const row=db?.prepare('SELECT value FROM settings WHERE key=?').get(key+':'+memberId);
    return row?JSON.parse(String(row.value)) as T:undefined;
  };
  const reload=()=>setting<{targetRevision?:string;attemptedAt?:number;progress?:unknown}>('modReload');
  const stage=(next:string)=>{phase=next;t.diagnostic(next);};
  const member=(view:LegacyStatus)=>view.peers.find(peer=>peer.id===memberId);
  const current=(view:LegacyStatus)=>view.endpoints.find(endpoint=>endpoint.peerId===memberId&&endpoint.active);
  const issue=(view:LegacyStatus)=>view.capabilities?.integrationIssues?.find(row=>row.peerId===memberId&&row.code==='claude_mod_restart');
  t.after(async()=>{
    if(!completed)t.diagnostic(JSON.stringify({phase,reload:reload(),refresh:setting('modReloadRestart'),recovery:setting('managedRecovery'),
      peer:status&&member(status),endpoint:status&&current(status),issue:status&&issue(status),requests:requests.length,modelErrors}));
    try{db?.close();await temp.cleanup();}
    finally{model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));restoreEnvironment();}
  });
  const official=resolveCli('claude'),flag='--disable-slash-commands';
  let claudeCommand=[official.command,...official.prefix];
  if(disabled){
    const launcher=path.join(root,'initial-claude-launch.mjs');

    writeFileSync(launcher,`import{spawn}from'node:child_process';
      const args=process.argv.slice(2);
      if(args.includes('--bg')&&!args.includes('--resume'))args.unshift(${JSON.stringify(flag)});
      const child=spawn(${JSON.stringify(official.command)},[...${JSON.stringify(official.prefix)},...args],{stdio:'inherit',windowsHide:true});
      child.on('exit',code=>process.exit(code??1));child.on('error',()=>process.exit(1));`,'utf8');
    claudeCommand=[process.execPath,launcher];
  }
  writeFileSync(path.join(home,'config.json'),JSON.stringify({...DEFAULT_CONFIG,claudeHome,codexHome,claudeCommand,compatibilityWake:'strict'}),'utf8');
  writeFileSync(path.join(codexHome,'config.toml'),'web_search="disabled"\n[features]\napps=false\nremote_plugin=false\n','utf8');
  const projects=Object.fromEntries([root,realpathSync.native(root)].map(directory=>[directory.replaceAll('\\','/'),{hasTrustDialogAccepted:true}]));
  writeFileSync(path.join(claudeHome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,
    customApiKeyResponses:{approved:[env.ANTHROPIC_API_KEY.slice(-20)],rejected:[]},projects}),'utf8');
  writeFileSync(path.join(claudeHome,'settings.json'),JSON.stringify({autoUpdatesChannel:'stable',skipDangerousModePermissionPrompt:true,
    crossSessionInbound:'accept',permissions:{defaultMode:'default'},
    env:{ANTHROPIC_API_KEY:env.ANTHROPIC_API_KEY,ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}}),'utf8');
  await setupPublish();
  const caches=installedCacheDirectories(claudeHome,'claude');
  assert.equal(caches.length,1);
  const files=[path.join(home,'marketplace',entry),path.join(caches[0]!,'hooks/register.js')];
  for(const file of files){assert.deepEqual(readFileSync(file),published);atomicWriteFile(file,oldCode);}
  const local=await processIdentity(process.pid),sessionId='w2a1-legacy-mod-source';
  const source=await brokerCall<{id:string}>('register',{host:'codex',sessionId,cwd:root,kind:'root',permission:'prompting',
    endpoint:{mode:'embedded',address:'',epoch:sessionId,pid:local.pid,procStart:local.startedAt}},{home});
  db=new DatabaseSync(path.join(home,'nxbridge.db'),{readOnly:true});
  const get=async()=>status=await brokerCall<LegacyStatus>('status',{}, {home,start:false,timeout:5000});
  const send=(message:string,callId:string)=>brokerCall<{message_id:string}>('send',
    {actor:{host:'codex',memberId:source.id,sessionId,callId},message},{home,start:false,timeout:35000});
  stage('启动真实 W2a.1 后台');
  const initial=await send(warmup,'warmup');
  const before=await waitFor(async()=>{
    const view=await get();memberId=view.pairs.find(pair=>pair.codex===source.id&&!pair.archived)?.claude;
    const peer=member(view),ep=current(view),owner=memberId&&nativeOwnership(home,memberId);
    if(!peer?.sessionId||!ep?.bindingEpoch||!owner||!owner.native||!owner.handle)return;
    assert.equal(peer.owner,'nxbridge');assert.equal(ep.modRevision,oldRevision);
    assert.equal(ep.pid,owner.native.pid);assert.equal(ep.procStart,owner.native.startedAt);
    assert.equal(peer.sessionId,owner.sessionId);
    return owner as NativeOwnership&{native:NonNullable<NativeOwnership['native']>;handle:string};
  },'真实旧版后台未登记',30000);
  assert.equal(reload()?.attemptedAt,undefined,'旧插件必须尚未消费重载机会');
  for(const file of files)atomicWriteFile(file,published);
  const argv=await processArguments(await processIdentity(before.native.pid));
  assert.equal(argv.includes(flag),disabled);
  await waitFor(async()=>{
    const view=await get();
    return view.messages.some(message=>message.id===initial.message_id&&message.state==='contextObserved')&&requests.some(row=>row.body.includes(warmup))?true:undefined;
  },'旧后台没有实际读到预热消息',20000);
  const original=async()=>await ownedProcessState(before.native)==='alive';
  const reply=async(input:string,id:string)=>{
    const expected={input,answer:input+'_ACK',id};requestedReply=expected;
    const sent=await send(input,id);
    return waitFor(async()=>{
      const view=await get(),incoming=view.messages.find(message=>message.id===sent.message_id),responses=view.messages.filter(message=>message.body===expected.answer);
      if(!incoming||!['contextObserved','responded'].includes(incoming.state)||!responses.length||
        !requests.some(row=>row.body.includes(sent.message_id)&&row.completedTool===id))return;
      assert.equal(responses.length,1);
      const response=responses[0]!;
      assert.equal(response.from,memberId);assert.equal(response.to,source.id);assert.equal(response.inReplyTo,sent.message_id);
      return response.id;
    },'官方后台未通过 SendMessage 回应原来信',20000);
  };
  const assertNoRefresh=()=>assert.equal(setting('modReloadRestart'),undefined);
  if(disabled){
    stage('核验旧协议回报和继续投递');
    const guidance=await waitFor(async()=>{
      const view=await get(),record=reload(),notice=issue(view);
      if(record?.attemptedAt===undefined||!notice?.human_message?.includes(legacyText))return;
      assert.equal(record.targetRevision,MOD_REVISION);assert.equal(record.progress,undefined);
      assert.equal(current(view)?.modRevision,oldRevision);
      assert.equal(notice.state,undefined);assert.equal(notice.hold_code,undefined);
      assert.match(notice.model_message??'',/keeps working with the old plugin and loads the new version on its next start/);
      assert.ok(formatGlobalStatus(view).includes(legacyText));
      assert.ok(await original());assertNoRefresh();assert.equal(setting('managedRecovery'),undefined);
      return notice.human_message;
    },'没有实际收到旧版尝试报告及可用说明',38000);
    const oldReply=await reply('W2A1_NATIVE_LEGACY_AFTER_ATTEMPT','reply-in-old-mod');
    assert.equal(current(await get())?.modRevision,oldRevision);assert.ok(await original());assertNoRefresh();
    const shownHandle=guidance.match(/claude stop ([a-f0-9-]+)，/i)?.[1];
    assert.equal(shownHandle,before.handle,'只能给出当前绑定的官方后台句柄');
    stage('通过已展示的可选命令结束原后台');
    const output=await runCli('claude',['stop',shownHandle!],{cwd:root,home,timeout:12000});
    t.diagnostic(JSON.stringify({legacyAttempt:reload()?.attemptedAt,oldReply,userStopHandle:shownHandle,stopOutput:output.trim()}));
  }else stage('等待官方旧插件原进程重载新版');

  const after=await waitFor(async()=>{
    const view=await get(),ep=current(view),peer=member(view),owner=memberId&&nativeOwnership(home,memberId);
    if(ep?.modRevision!==MOD_REVISION||!owner||!owner.native||ep.pid!==owner.native.pid||ep.procStart!==owner.native.startedAt)return;
    assert.equal(peer?.sessionId,before.sessionId);assert.equal(owner.sessionId,before.sessionId);
    assert.equal(owner.configHome,before.configHome);
    assert.ok(!issue(view)?.human_message?.includes(legacyText));assert.ok(!formatGlobalStatus(view).includes(legacyText));
    return owner;
  },'未在原会话登记新版 Mod',disabled?42000:43000);
  assert.ok(after.native);
  if(disabled){
    assert.notEqual(after.id,before.id);assert.equal(await ownedProcessState(before.native),'dead');
    assert.equal(await ownedProcessState(after.native),'alive');
    assert.equal(after.handle,before.handle);
    assert.ok((await processArguments(await processIdentity(after.native.pid))).includes(flag));
  }else{
    assert.equal(after.id,before.id);assert.deepEqual(after.native,before.native);assert.ok(await original());
    assert.equal(typeof reload()?.attemptedAt,'number');assert.equal(reload()?.progress,undefined);
    assert.equal(setting('managedRecovery'),undefined);
  }
  assertNoRefresh();
  const linkedReply=await reply('W2A1_NATIVE_LEGACY_AFTER_NEW_MOD','reply-in-new-mod');
  assert.ok(requests.some(row=>row.body.includes('W2A1_NATIVE_LEGACY_AFTER_NEW_MOD')&&row.body.includes(warmup)));
  for(const file of files)assert.deepEqual(readFileSync(file),published);
  assert.deepEqual(modelErrors,[]);
  completed=true;
  t.diagnostic(JSON.stringify({oldBuild,oldHash,oldRevision,newRevision:MOD_REVISION,disabled,sameProcess:!disabled,
    userRequestedStop:disabled,automaticRefreshRestart:false,sameSession:after.sessionId,linkedReply,realModelCalls:0}));
});
