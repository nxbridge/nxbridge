import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {copyFileSync,existsSync,mkdirSync,readFileSync,realpathSync,rmdirSync,writeFileSync} from 'node:fs';
import {overrideEnvironment} from '../tests/support/environment.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import {FakeAdapter} from '../tests/support/fake-adapter.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {resolveCli,runCli} from '../process/host-command.js';
import {processIdentity} from '../process/process.js';
import {sameDirectory} from '../shared/files.js';
import {Store} from '../storage/store.js';
import {readModelBody} from './model-http-fixture.js';
import {setupPublish} from './publish-fixture.js';
import {NativeTerminal} from './terminal-fixture.js';

test('官方 Claude 默认入站：接收房间欠答提醒，删除 shell 目录后仍能发信和读取名册',{skip:process.platform!=='win32',timeout:150000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),claudeHome=path.join(root,'claude'),codexHome=path.join(root,'codex');
  for(const directory of [home,claudeHome,codexHome])mkdirSync(directory,{recursive:true});
  const binarySource=process.env.NXBRIDGE_TEST_CLAUDE_BINARY,privateBinary=binarySource?path.join(root,'claude.exe'):undefined;

  if(privateBinary)copyFileSync(binarySource!,privateBinary);
  const vanished=path.join(root,'removed-shell-directory'),reply='ROOM_NOTICE_NATIVE_REPLY';
  mkdirSync(vanished);
  const tools=[
    {id:'room-notice-cwd',name:'Bash',input:{command:"cd '"+vanished.replaceAll('\\','/').replaceAll("'","'\\''")+"' && pwd -P"}},
    {id:'room-notice-send',name:'SendMessage',input:{to:'nxbridge:codex',message:reply}},
    {id:'room-notice-roster',name:'ListAgents',input:{}},
  ];
  const toolResults=new Map<string,{is_error?:boolean;content:unknown}>(),sendRegistrations:{cwd:string;permission?:string}[]=[];
  let removedShellDirectory=false;
  const requests:string[]=[],errors:string[]=[];
  const model=http.createServer(async(req,res)=>{
    try{
      const raw=await readModelBody(req);
      if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){
        res.setHeader('content-type','application/json');res.end('{"input_tokens":1,"data":[]}');return;
      }
      const body=JSON.parse(raw.toString()),main=body.tools?.some((tool:{name:string})=>tool.name==='ListAgents');
      const text=JSON.stringify(body.messages);
      if(main){
        requests.push(text);
        for(const message of body.messages??[])for(const block of Array.isArray(message.content)?message.content:[])
          if(block.type==='tool_result'&&tools.some(tool=>tool.id===block.tool_use_id))toolResults.set(block.tool_use_id,block);
        if(toolResults.has('room-notice-cwd')&&!removedShellDirectory){
          assert.ok(!toolResults.get('room-notice-cwd')!.is_error,'真实 Bash 没能切换到夹具目录');
          assert.match(JSON.stringify(toolResults.get('room-notice-cwd')!.content),/removed-shell-directory/);

          rmdirSync(vanished);removedShellDirectory=true;
        }
      }
      const tool=main&&text.includes('reply still owed for ')?tools.find(item=>!toolResults.has(item.id)):undefined;
      const answer=main?'ROOM_NOTICE_LOCAL_DONE':JSON.stringify(body.system).includes('security monitor')?'<severity>0</severity>':'{"state":"done"}';
      const content=tool?{type:'tool_use',...tool}:{type:'text',text:answer};
      const message={id:'msg-'+Date.now(),type:'message',role:'assistant',model:body.model,content:[content],
        stop_reason:tool?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:10,output_tokens:4}};
      if(!body.stream){res.setHeader('content-type','application/json');res.end(JSON.stringify(message));return;}
      res.setHeader('content-type','text/event-stream');
      for(const event of [{type:'message_start',message:{...message,content:[],stop_reason:null}},
        {type:'content_block_start',index:0,content_block:tool?{type:'tool_use',id:tool.id,name:tool.name,input:{}}:{type:'text',text:''}},
        {type:'content_block_delta',index:0,delta:tool?{type:'input_json_delta',partial_json:JSON.stringify(tool.input)}:{type:'text_delta',text:answer}},
        {type:'content_block_stop',index:0},{type:'message_delta',delta:{stop_reason:message.stop_reason},usage:{output_tokens:4}},{type:'message_stop'}])
        res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
      res.end();
    }catch(error){errors.push(String(error));if(!res.headersSent)res.statusCode=500;res.end();}
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const env={NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudeHome,CODEX_HOME:codexHome,ANTHROPIC_API_KEY:'nxbridge-isolated-room-notice',
    ...(privateBinary?{NXBRIDGE_TEST_CLAUDE_BINARY:privateBinary}:{}),
    ANTHROPIC_BASE_URL:`http://127.0.0.1:${(model.address() as {port:number}).port}`,DISABLE_AUTOUPDATER:'1',
    DISABLE_TELEMETRY:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
  const restore=overrideEnvironment(env),config={...DEFAULT_CONFIG,implicit:'never' as const,compatibilityWake:'strict' as const,claudeHome,codexHome,
    ...(process.env.NXBRIDGE_TEST_CLAUDE_BINARY?{claudeBinary:process.env.NXBRIDGE_TEST_CLAUDE_BINARY}:{})};
  let terminal:NativeTerminal|undefined,store:Store|undefined,broker:Broker|undefined,listener:Awaited<ReturnType<typeof listenBroker>>|undefined,passed=false;
  t.after(async()=>{
    if(!passed)t.diagnostic(JSON.stringify({errors,requests:requests.length,toolResults:[...toolResults],removedShellDirectory,sendRegistrations,endpoints:store?.endpoints().map(endpoint=>({
      active:endpoint.active,mode:endpoint.mode,modRevision:endpoint.modRevision,bindingEpoch:endpoint.bindingEpoch,permission:endpoint.nativePermission,
      inbound:endpoint.nativeInbound,session:endpoint.nativeSession?.interactive})),terminal:terminal?.output.slice(-2500)}));
    try{try{await terminal?.close();}finally{try{await listener?.close();}finally{await broker?.stop(false);}}}
    finally{store?.close();model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));restore();await temp.cleanup();}
  });
  const projects=Object.fromEntries([root,realpathSync.native(root)].map(dir=>[dir.replaceAll('\\','/'),{hasTrustDialogAccepted:true}]));
  writeFileSync(path.join(home,'config.json'),JSON.stringify(config),'utf8');
  writeFileSync(path.join(codexHome,'config.toml'),'web_search="disabled"\n[features]\napps=false\nremote_plugin=false\n','utf8');
  writeFileSync(path.join(claudeHome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,
    customApiKeyResponses:{approved:[env.ANTHROPIC_API_KEY.slice(-20)],rejected:[]},projects}),'utf8');
  const settingsFile=path.join(claudeHome,'settings.json'),settings=JSON.stringify({autoUpdatesChannel:'stable',skipDangerousModePermissionPrompt:true,
    env:{ANTHROPIC_API_KEY:env.ANTHROPIC_API_KEY,ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}});
  writeFileSync(settingsFile,settings,'utf8');
  await ensureHome(home);
  const db=store=new Store(path.join(home,'nxbridge.db'));
  const coordinator=broker=new Broker(db,config,{claude:new ClaudeAdapter(config,home),codex:new FakeAdapter(),
    agy:new AgyAdapter(home,{},async()=>{throw Error('隔离夹具不启动 AGY');})} as unknown as Adapters,home);
  coordinator.installRoomSupport();
  const observedStages:string[]=[];
  listener=await listenBroker(home,(method,raw)=>{
    if(method==='register'&&(raw as {mod_operation?:string}).mod_operation==='send'){
      const {cwd,permission}=raw as {cwd:string;permission?:string};sendRegistrations.push({cwd,permission});
    }
    if(method==='observe'&&typeof (raw as {message_id?:unknown}).message_id==='string'){
      const {message_id,state}=raw as {message_id:string;state:string};
      if(message_id.startsWith('reply-owed:'))observedStages.push(state);
    }
    return coordinator.dispatch(method,raw);
  });
  await setupPublish();
  const installedSettings=readFileSync(settingsFile,'utf8');
  assert.equal(JSON.parse(installedSettings).crossSessionInbound,undefined);
  await coordinator.start();
  const official=resolveCli('claude',config.claudeBinary);
  const officialVersion=(await runCli('claude',['--version'],{config,cwd:root,home,timeout:10000})).trim();
  t.diagnostic(JSON.stringify({officialVersion,privateBinary:!!privateBinary}));
  terminal=await NativeTerminal.start(root,home,official.command,[...official.prefix,'--model','claude-sonnet-4-6','--permission-mode','bypassPermissions'],
    root,{...process.env,TERM:'xterm-256color',COLORTERM:'truecolor'});
  await terminal.prompt('ROOM_NOTICE_LOCAL_WARMUP');
  const receiver=()=>db.peers().find(peer=>peer.host==='claude'&&peer.state==='ready'&&db.endpoint(peer.id)?.pid===terminal!.identity.pid);
  await terminal.wait(()=>{
    const peer=receiver(),endpoint=peer&&db.endpoint(peer.id),binding=peer&&db.bindings.current(peer.id),permission=endpoint?.nativePermission;
    return requests.some(request=>request.includes('ROOM_NOTICE_LOCAL_WARMUP'))&&endpoint?.nativeInbound?.policy==='default'&&
      permission?.mode==='bypassPermissions'&&permission.permission==='bypass'&&
      (permission.modeObservedAt??0)>=(binding?.activatedAt??Infinity);
  },'没有观察到默认入站及当前绕过窗口的真实证据',35000);
  const claude=receiver()!,local=await processIdentity(process.pid);
  const codex=db.register({host:'codex',sessionId:'room-notice-counterpart',cwd:root,name:'Codex',kind:'root',permission:'prompting',state:'ready',
    endpoint:{mode:'embedded',address:'',epoch:'room-notice-counterpart',pid:local.pid,procStart:local.startedAt}});
  const room=db.rooms.create([claude.id,codex.id]),original=db.rooms.accept({roomId:room.id,senderId:claude.id,expectedRevision:room.revision,
    callId:'native-room-duty',body:'COUNTERPART_TASK_MUST_NOT_BE_REPLAYED',addressees:[{peerId:codex.id,replyRequired:true}]}).message;
  const copy=db.rooms.deliveryFor(original.id,codex.id)!;

  db.rooms.transition(copy,'contextObserved');
  const {replyDuties,runtime}=(coordinator as unknown as {roomServices:RoomServices}).roomServices;
  replyDuties.ended(codex);
  const noticeId='reply-owed:'+copy.membershipId+':'+original.id;
  runtime.poll();
  await terminal.wait(()=>requests.some(request=>request.includes('reply still owed for '+original.id))&&
    coordinator.deliveryHealth.noticeState(room.id,claude.id,noticeId)==='submitted','真实 Claude 未自动消费房间提醒且回报入上下文',25000);
  await terminal.wait(()=>toolResults.has('room-notice-roster')&&db.rooms.history(room.id).some(message=>message.body===reply),
    '删除 shell 目录后，真实 SendMessage 或 ListAgents 没有成功',30000);
  assert.equal(removedShellDirectory,true);assert.equal(existsSync(vanished),false);
  assert.equal(db.rooms.history(room.id).filter(message=>message.body===reply).length,1);
  assert.ok(!toolResults.get('room-notice-send')?.is_error);
  assert.ok(!toolResults.get('room-notice-roster')?.is_error);
  assert.match(JSON.stringify(toolResults.get('room-notice-roster')?.content),/nxbridge:Codex/i);
  assert.ok(sendRegistrations.length>0);
  assert.ok(sendRegistrations.every(registration=>sameDirectory(registration.cwd,root)&&registration.permission==='bypass'));
  const request=requests.find(item=>item.includes('reply still owed for '+original.id))!;
  assert.doesNotMatch(request,/COUNTERPART_TASK_MUST_NOT_BE_REPLAYED/);
  assert.doesNotMatch(terminal.output,/sender did not attest its permission mode|crossSessionInbound to accept/);
  assert.ok(!observedStages.includes('held'));
  assert.equal(readFileSync(settingsFile,'utf8'),installedSettings);
  assert.deepEqual(errors,[]);
  passed=true;
  t.diagnostic(JSON.stringify({officialVersion,mode:'bypassPermissions',inbound:'default',notice:'contextObserved',observedStages,
    removedShellDirectory,send:'saved-once',roster:'available',actorCwd:'original-workspace',realModelCalls:0}));
});
