import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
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
import {resolveCli} from '../process/host-command.js';
import {processIdentity} from '../process/process.js';
import {Store} from '../storage/store.js';
import {readModelBody} from './model-http-fixture.js';
import {setupPublish} from './publish-fixture.js';
import {NativeTerminal} from './terminal-fixture.js';

test('官方 Claude 默认入站：绕过窗口直接接收已核验的房间欠答提醒',{skip:process.platform!=='win32',timeout:150000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),claudeHome=path.join(root,'claude'),codexHome=path.join(root,'codex');
  for(const directory of [home,claudeHome,codexHome])mkdirSync(directory,{recursive:true});
  const requests:string[]=[],errors:string[]=[];
  const model=http.createServer(async(req,res)=>{
    try{
      const raw=await readModelBody(req);
      if(!req.url?.includes('/v1/messages')||req.url.includes('count_tokens')){
        res.setHeader('content-type','application/json');res.end('{"input_tokens":1,"data":[]}');return;
      }
      const body=JSON.parse(raw.toString()),main=body.tools?.some((tool:{name:string})=>tool.name==='ListAgents');
      if(main)requests.push(JSON.stringify(body.messages));
      const answer=main?'ROOM_NOTICE_LOCAL_DONE':JSON.stringify(body.system).includes('security monitor')?'<severity>0</severity>':'{"state":"done"}';
      const message={id:'msg-'+Date.now(),type:'message',role:'assistant',model:body.model,content:[{type:'text',text:answer}],
        stop_reason:'end_turn',stop_sequence:null,usage:{input_tokens:10,output_tokens:4}};
      if(!body.stream){res.setHeader('content-type','application/json');res.end(JSON.stringify(message));return;}
      res.setHeader('content-type','text/event-stream');
      for(const event of [{type:'message_start',message:{...message,content:[],stop_reason:null}},
        {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
        {type:'content_block_delta',index:0,delta:{type:'text_delta',text:answer}},{type:'content_block_stop',index:0},
        {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{output_tokens:4}},{type:'message_stop'}])
        res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
      res.end();
    }catch(error){errors.push(String(error));if(!res.headersSent)res.statusCode=500;res.end();}
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  const env={NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudeHome,CODEX_HOME:codexHome,ANTHROPIC_API_KEY:'nxbridge-isolated-room-notice',
    ANTHROPIC_BASE_URL:`http://127.0.0.1:${(model.address() as {port:number}).port}`,DISABLE_AUTOUPDATER:'1',
    DISABLE_TELEMETRY:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
  const restore=overrideEnvironment(env),config={...DEFAULT_CONFIG,implicit:'never' as const,compatibilityWake:'strict' as const,claudeHome,codexHome};
  let terminal:NativeTerminal|undefined,store:Store|undefined,broker:Broker|undefined,listener:Awaited<ReturnType<typeof listenBroker>>|undefined,passed=false;
  t.after(async()=>{
    if(!passed)t.diagnostic(JSON.stringify({errors,requests:requests.length,endpoints:store?.endpoints().map(endpoint=>({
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
  const official=resolveCli('claude');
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
  const request=requests.find(item=>item.includes('reply still owed for '+original.id))!;
  assert.doesNotMatch(request,/COUNTERPART_TASK_MUST_NOT_BE_REPLAYED/);
  assert.doesNotMatch(terminal.output,/sender did not attest its permission mode|crossSessionInbound to accept/);
  assert.ok(!observedStages.includes('held'));
  assert.equal(readFileSync(settingsFile,'utf8'),installedSettings);
  assert.deepEqual(errors,[]);
  passed=true;
  t.diagnostic(JSON.stringify({mode:'bypassPermissions',inbound:'default',notice:'contextObserved',observedStages,realModelCalls:0}));
});
