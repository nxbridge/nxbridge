import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import {stringify} from 'smol-toml';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter,connectAppServer} from '../hosts/codex/adapter.js';
import {codexServerVersion} from '../hosts/codex/codex-client-identity.js';
import {profileVersionSupported} from '../hosts/host-version.js';
import {installShim,planShim} from '../install/installation.js';
import {preparePlugins} from '../install/setup.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import type {RpcMessage} from '../ipc/rpc.js';
import {runCli} from '../process/host-command.js';
import {windowsHookIdentityHelper} from '../process/windows/windows-hook-identity.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {overrideEnvironment} from '../tests/support/environment.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import {releaseNativeTestLaunches} from '../tests/support/native-launch.js';

test('原生 Codex 同一宿主跨会话复用发布版 MCP，卸载一个会话后其他会话仍能调用',{timeout:90000},async t=>{
  const temp=temporaryDirectory(),cwd=temp.directory,home=path.join(cwd,'bridge'),codexHome=path.join(cwd,'codex');
  const restore=overrideEnvironment({NXBRIDGE_HOME:home,CODEX_HOME:codexHome});
  const config={...DEFAULT_CONFIG,codexHome,codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY};
  const adapter=new CodexAdapter(config,home);
  let window:Awaited<ReturnType<typeof connectAppServer>>|undefined,listener:Awaited<ReturnType<typeof listenBroker>>|undefined;
  t.after(async()=>{
    try{
      window?.close();adapter.close();
      try{assert.deepEqual(await releaseNativeTestLaunches(home),[]);}
      finally{await listener?.close();}
    }finally{restore();await temp.cleanup();}
  });
  mkdirSync(codexHome);await ensureHome(home);
  if(process.platform==='win32')await windowsHookIdentityHelper(home);
  const threads=new Set<string>(),bridges=new Set<number>();
  const submissions=new Map<string,string>();
  listener=await listenBroker(home,async(method,params:any)=>{
    if(method==='mcp.register'){
      threads.add(params.sessionId);bridges.add(params.endpoint.bridge.pid);
      return{id:params.sessionId,kind:'root'};
    }
    if(method==='status')return{self_member_id:params.actor.memberId};
    if(method==='question.user')return{request_id:params.actor.memberId,status:'awaiting_user',inline_form:{
      lease:'lease-'+params.actor.memberId,expires_at:Date.now()+15000,message:'请选择',
      requested_schema:{type:'object',properties:{choice:{type:'string'}},required:['choice']}}};
    if(method==='question.user.submit'){
      submissions.set(params.request_id,params.content?.choice);
      return{request_id:params.request_id,status:params.action};
    }
    return{};
  });

  writeFileSync(path.join(codexHome,'config.toml'),stringify({check_for_update_on_startup:false,
    features:{apps:false,plugins:true,remote_plugin:false,plugin_discovery_prefetch:false}}),'utf8');
  const packageRoot=path.join(PACKAGE_ROOT,'publish');
  installShim(planShim(home,{pathValue:'',entry:path.join(packageRoot,'nxbridge.mjs')}));
  const marketplace=await preparePlugins(home,{packageRoot,launcher:path.join(home,'bin','nxbridge.cjs'),hosts:['codex']});
  const options={config,home,cwd,timeout:30000};
  await runCli('codex',['plugin','marketplace','add',marketplace,'--json'],options);
  await runCli('codex',['plugin','add','nxbridge@nxbridge-local','--json'],options);
  const endpoint=await adapter.ensureEndpoint(cwd);
  window=await connectAppServer(endpoint,config,undefined,home,{readOnly:true});
  const version=codexServerVersion(window);
  if(version&&!profileVersionSupported(version,'0.180.0'))return t.skip('本项验证 Codex 0.180 起默认开启的 MCP 连接共享');
  const run=async(threadId:string)=>{
    const reply=await window!.request('mcpServer/tool/call',{threadId,server:'nxbridge',tool:'status',arguments:{}});
    assert.equal(JSON.parse(reply.content[0].text).self_member_id,threadId,JSON.stringify(reply));
  };
  const sessions:string[]=[];
  for(let i=0;i<4;i++){
    const {thread}=await window.request('thread/start',{cwd,ephemeral:true});
    sessions.push(thread.id);
    await run(thread.id);
  }
  window.on('request',(message:RpcMessage)=>{
    if(message.method==='mcpServer/elicitation/request'&&message.id!==undefined)
      window!.respond(message.id,{action:'accept',content:{choice:message.params.threadId}});
  });
  await Promise.all(sessions.slice(0,2).map(async threadId=>{
    const reply=await window!.request('mcpServer/tool/call',{threadId,server:'nxbridge',tool:'ask',
      arguments:{audience:'user',questions:[{id:'choice',header:'选择',question:'请选择'}]}});
    assert.equal(submissions.get(threadId),threadId,JSON.stringify(reply));
  }));
  await window.request('thread/unsubscribe',{threadId:sessions[0]});
  const until=Date.now()+15000;
  while((await window.request('thread/loaded/list',{limit:100})).data.includes(sessions[0])){
    if(Date.now()>=until)assert.fail('原生宿主未卸载已取消订阅的会话');
    await delay(50);
  }
  await Promise.all(sessions.slice(1).map(run));
  assert.equal(threads.size,sessions.length);
  assert.equal(bridges.size,1,'每个新会话都启动独立 MCP 会导致长期运行的宿主积累进程');
  t.diagnostic(JSON.stringify({version,threads:threads.size,mcpPids:[...bridges]}));
});
