import assert from 'node:assert/strict';
import {mkdirSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {stringify} from 'smol-toml';
import {Broker} from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {preparePlugins} from '../install/setup.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {resolveCli} from '../process/host-command.js';
import {releaseRecordedProcesses} from '../process/owned-processes.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {Store} from '../storage/store.js';
import {overrideEnvironment} from '../tests/support/environment.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import type {Actor,BridgeConfig,Peer} from '../types.js';
import {startTerminal,type Terminal} from './portable-terminal-fixture.js';


test('原生 Claude 全部放行启动，首次输入前组房的新后台 Codex 继承完全访问',{timeout:120000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),claudeHome=path.join(root,'claude'),codexHome=path.join(root,'codex');
  const claude=resolveCli('claude',process.env.NXBRIDGE_TEST_CLAUDE_BINARY),codex=resolveCli('codex',process.env.NXBRIDGE_TEST_CODEX_BINARY);
  const env={HOME:root,USERPROFILE:root,NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:claudeHome,CODEX_HOME:codexHome,
    ANTHROPIC_BASE_URL:'http://127.0.0.1:1',ANTHROPIC_API_KEY:'nxbridge-local-room-test',OPENAI_API_KEY:'nxbridge-local-room-test',
    DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'};
  const restore=overrideEnvironment(env);
  let terminal:Terminal|undefined,db:Store|undefined,broker:Broker|undefined,adapter:CodexAdapter|undefined,listener:Awaited<ReturnType<typeof listenBroker>>|undefined;
  t.after(async()=>{
    try{
      try{await terminal?.close();}finally{try{await listener?.close();}finally{await broker?.stop();}}
    }finally{
      try{adapter?.close();assert.deepEqual(await releaseRecordedProcesses(home,()=>true),[]);}
      finally{db?.close();restore();await temp.cleanup();}
    }
  });
  mkdirSync(claudeHome);mkdirSync(codexHome);await ensureHome(home);
  const config:BridgeConfig={...DEFAULT_CONFIG,agyRooms:false,claudeHome,codexHome,claudeBinary:claude.prefix[0]??claude.command,
    codexBinary:codex.prefix[0]??codex.command,partnerProfiles:{codex:{source:'host'}}};
  writeFileSync(path.join(home,'config.json'),JSON.stringify(config),'utf8');
  const projects=Object.fromEntries([root,realpathSync.native(root)].map(dir=>[dir.replaceAll('\\','/'),{hasTrustDialogAccepted:true}]));
  writeFileSync(path.join(claudeHome,'.claude.json'),JSON.stringify({hasCompletedOnboarding:true,
    customApiKeyResponses:{approved:[env.ANTHROPIC_API_KEY.slice(-20)],rejected:[]},projects}),'utf8');
  writeFileSync(path.join(claudeHome,'settings.json'),JSON.stringify({skipDangerousModePermissionPrompt:true}),'utf8');
  writeFileSync(path.join(codexHome,'config.toml'),stringify({sandbox_mode:'read-only',approval_policy:'on-request',
    model_provider:'isolated',model:'gpt-5.1-codex',check_for_update_on_startup:false,analytics:{enabled:false},
    features:{apps:false,remote_plugin:false},model_providers:{isolated:{name:'隔离验收',base_url:'http://127.0.0.1:1/v1',wire_api:'responses',requires_openai_auth:false}}}),'utf8');
  const packageRoot=path.join(PACKAGE_ROOT,'publish'),marketplace=await preparePlugins(home,{packageRoot,hosts:['claude']});

  const plugin=path.join(marketplace,'plugins/claude');
  writeFileSync(path.join(plugin,'runtime.json'),JSON.stringify({node:process.execPath,entry:path.join(packageRoot,'nxbridge.mjs'),home}),'utf8');
  const store=db=new Store(path.join(home,'nxbridge.db'));
  adapter=new CodexAdapter(config,home);
  const service=broker=new Broker(store,config,{claude:new ClaudeAdapter(config,home),codex:adapter,
    agy:new AgyAdapter(home,{},async()=>{throw Error('隔离验收不启动 Gemini');})},home);
  service.installRoomSupport();
  listener=await listenBroker(home,(method,input)=>service.dispatch(method,input));
  await service.start();
  const isolated={...process.env,TERM:'xterm-256color',COLORTERM:'truecolor',...(process.getuid?.()===0?{IS_SANDBOX:'1'}:{})};
  terminal=await startTerminal(root,home,claude.command,[...claude.prefix,'--plugin-dir',plugin,
    '--model','claude-sonnet-4-6','--dangerously-skip-permissions'],root,isolated);
  const origin=()=>store.peers().find(p=>p.host==='claude'&&p.owner==='user'&&store.endpoint(p.id)?.pid===terminal!.identity.pid);
  await terminal.wait(()=>{
    const peer=origin(),ep=peer&&store.endpoint(peer.id);
    return ep?.nativePermission?.mode==='bypassPermissions'&&ep.nativeDecision?.bash==='allow';
  },'未在首次输入前取得 Claude 原生权限',35000);
  const actor=await service.dispatch('room.formation.origin',{member_id:origin()!.id}) as Actor;
  const plan=await service.dispatch('room.formation.prepare',{actor:{...actor,formationCapability:2}}) as {status:string};
  assert.ok(['queued','committed'].includes(plan.status),JSON.stringify(plan));
  const target=()=>store.peers().find(p=>p.host==='codex'&&p.owner==='nxbridge'&&p.sessionId);
  await terminal.wait(()=>!!target(),'房间未创建 Codex 会话',45000);
  const peer=target()!,rpc=await adapter.attach(peer,store.endpoint(peer.id)!);
  const actual=await rpc.request<any>('thread/resume',{threadId:peer.sessionId,excludeTurns:true});
  assert.equal(actual.approvalPolicy,'never');
  assert.equal(actual.sandbox.type,'dangerFullAccess');
  assert.equal(actual.approvalsReviewer,'user');
  const facts=(service.status() as any).peers.find((p:Peer)=>p.id===peer.id).permission_facts;
  assert.equal(facts.class,'bypass');
  assert.equal(facts.sandbox,'danger-full-access');
  assert.equal(facts.autoReview,false);
  assert.equal(facts.launch_restriction,undefined);

  terminal.send('\x1b[Z');
  await terminal.wait(()=>{
    const mode=store.endpoint(actor.memberId!)?.nativePermission?.mode;
    return !!mode&&!['bypass','bypassPermissions','unknown'].includes(mode);
  },'切换模式后未及时更新 Claude 原生权限');
  assert.equal(store.peer(peer.id).permission,'bypass','不追溯修改已创建的后台');
});
