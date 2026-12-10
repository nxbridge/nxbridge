import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {chmodSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {codexMcpCommandContext, finishStoppedCodexMcp} from '../hosts/codex/codex-restart.js';
import {assertCodexRuntimeScope, codexHookRestartReadiness, forgetAbsentChildControls, probeCodexChildWork} from '../hosts/codex/codex-runtime-work.js';
import {CodexAdapter, type CodexThread} from '../hosts/codex/adapter.js';
import {observeCodexThreadIdentity} from '../hosts/codex/codex-evidence.js';
import {assertIdleDuplicateCodexThread,retireIdleCodexDuplicate} from '../hosts/codex/codex-duplicate-retirement.js';
import {preparedLaunchEnvironment, removeManagedRuntime, runtimeFor, saveManagedRuntime, type ManagedRuntime} from '../hosts/managed-runtimes.js';
import type {LaunchProfile} from '../hosts/launch-profiles.js';
import {managedMarker} from '../install/installation.js';
import {RpcClient, type RpcMessage} from '../ipc/rpc.js';
import {processIdentity} from '../process/process.js';
import {recordSpawnedProcess} from '../process/owned-processes.js';
import {matchesMcpCommand} from '../process/mcp-command.js';
import {BridgeError} from '../shared/errors.js';
import {parseCodexNativeWorkBlocker} from '../shared/codex-native-work.js';
import {durable} from '../hosts/codex/codex-runtime-work.js';
import {atomicJson,readJson} from '../shared/files.js';
import {DEFAULT_CONFIG,DEFAULT_RETENTION} from '../config/defaults.js';
import {type Endpoint,type Peer} from '../types.js';
import {modelError} from '../integration/mcp/model-output.js';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { temporary } from './support/temporary.js';

const historyHeader=(id:string)=>JSON.stringify({type:'session_meta',payload:{id}})+'\n';

function native(t:TestContext,values:CodexThread[],loaded=values.map(thread=>thread.id)){
  const threads=new Map(values.map(thread=>[thread.id,thread])),queue=new Map<string,unknown[]>(),terminals=new Map<string,unknown[]>(),calls:string[]=[];
  let silent:string|undefined;
  let terminalReply:Pick<RpcMessage,'result'|'error'>|undefined;
  const rpc=new RpcClient(message=>{
    calls.push(message.method!);const id=message.params?.threadId,thread=threads.get(id);
    if(message.method===silent)return;
    if(message.method==='thread/backgroundTerminals/list'&&terminalReply){queueMicrotask(()=>rpc.receive({id:message.id,...terminalReply}));return;}
    let result:unknown;
    switch(message.method){
      case'thread/loaded/list':result={data:loaded};break;
      case'thread/list':result={data:values};break;
      case'thread/read':result={thread};break;
      case'thread/turns/list':if(thread?.ephemeral){queueMicrotask(()=>rpc.receive({id:message.id,error:{code:-32600,message:'ephemeral threads do not support thread/turns/list'}}));return;}result={data:[...(thread?.turns??[])].reverse()};break;
      case'thread/queue/list':result={data:queue.get(id)??[]};break;
      case'thread/backgroundTerminals/list':result={data:terminals.get(id)??[]};break;
      default:assert.fail('不应调用原生变更：'+message.method);
    }
    queueMicrotask(()=>rpc.receive({id:message.id,result}));
  },()=>{});t.after(()=>rpc.close());
  const home=temporary(t),runtime:ManagedRuntime={id:randomUUID(),peerId:'member',owner:managedMarker(home),kind:'owned',state:'ready',endpoint:'private',pid:1,procStart:'native-1',createdAt:1};
  saveManagedRuntime(home,runtime);
  const scope=(generation=runtime,deliveryChildren?:readonly string[])=>assertCodexRuntimeScope(rpc,'root',{
    deliveryChildren,
    observed:ids=>forgetAbsentChildControls(home,generation,id=>ids.has(id)),
    probe:(id,thread)=>probeCodexChildWork(home,generation,id,async()=>loaded.includes(id),(method,beforeSend)=>rpc.request(method,{threadId:id,limit:1},{timeout:20,beforeSend}),()=>{},thread),
  });
  const controlTimeouts:number[]=[];
  const readiness=(timeout?:number)=>codexHookRestartReadiness(rpc,'root',{
    home,runtime,timeout,guard:()=>{},
    childControl:(connection,method,id,beforeSend,remaining)=>{
      assert.equal(connection,rpc);assert.ok(remaining);controlTimeouts.push(remaining);
      return rpc.request(method,{threadId:id,limit:1},{timeout:remaining,beforeSend});
    },
  });
  return{rpc,home,runtime,threads,queue,terminals,calls,scope,readiness,controlTimeouts,silence:(method?:string)=>{silent=method;},replyTerminals:(reply:typeof terminalReply)=>{terminalReply=reply;}};
}
const child=(id:string,parent='root',status='idle'):CodexThread=>({id,cwd:'/project',parentThreadId:parent,status:{type:status}});
const root:CodexThread={id:'root',cwd:'/project',status:{type:'idle'}};

for(const loadedChild of [true,false])test('投递核验返回同宿主子线程的完整持久快照：'+(loadedChild?'已加载':'已卸载'),async t=>{
  const nested={...child('delivery-child','root',loadedChild?'idle':'notLoaded'),turns:[{id:'child-final',status:'completed'}]};
  const f=native(t,[root,nested],loadedChild?['root',nested.id]:['root']);
  nested.path=path.join(f.home,'delivery-child.jsonl');
  writeFileSync(nested.path,historyHeader(nested.id)+JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'child-final'}})+'\n','utf8');
  const snapshots=await f.scope(undefined,[nested.id]);
  assert.deepEqual(snapshots,[nested]);
  assert.equal(f.calls.includes('thread/queue/list'),loadedChild);
  assert.equal(f.calls.includes('thread/backgroundTerminals/list'),loadedChild);
  assert.ok(f.calls.every(method=>['thread/list','thread/loaded/list','thread/turns/list','thread/queue/list','thread/backgroundTerminals/list'].includes(method)));
});

test('已卸载的投递子线程仍核验父链、末轮落盘和读取期间的重新加载',async t=>{
  const loaded=['root'],nested={...child('delivery-child','root','notLoaded'),turns:[{id:'child-final',status:'completed'}]},f=native(t,[root,nested],loaded);
  await assert.rejects(f.scope(undefined,[nested.id]),{code:'history_not_persisted'});
  nested.path=path.join(f.home,'delivery-child.jsonl');
  writeFileSync(nested.path,historyHeader(nested.id)+JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'child-final'}})+'\n','utf8');
  nested.parentThreadId='foreign-root';
  f.threads.set('foreign-root',{id:'foreign-root',cwd:'/project',status:{type:'notLoaded'}});
  await assert.rejects(f.scope(undefined,[nested.id]),{code:'restart_verification_failed'});
  nested.parentThreadId='root';
  const request=f.rpc.request.bind(f.rpc);
  t.mock.method(f.rpc,'request',async(method:string,params:any,options?:Parameters<typeof request>[2])=>{
    const result=await request(method,params,options);
    if(method==='thread/turns/list'&&params.threadId===nested.id)loaded.push(nested.id);
    return result;
  });
  await assert.rejects(f.scope(undefined,[nested.id]),{code:'subagent_active'});
});

test('自动刷新核验整个宿主，失败轮次的后代终端仍阻止刷新，并且只显示可安全传输的信息',async t=>{
  const parent=child('parent'),grandchild={...child('grandchild','parent','systemError'),name:'子任务',turns:[{id:'last-child-turn',status:'failed'}]};
  const f=native(t,[root,parent,grandchild]),terminal={
    itemId:'native-item',processId:'fixture-terminal',command:'"/path with spaces/unshare" bash --secret-value',osPid:null,cpuPercent:null,rssKb:null,
  };
  f.terminals.set(grandchild.id,[terminal]);
  const blocked={kind:'child_terminal',threadId:grandchild.id,childName:'子任务',verdict:'unverified',itemId:'native-item',processId:'fixture-terminal',
    commandName:'unshare',count:{observed:1,complete:true}};
  assert.deepEqual(await f.readiness(),{ready:false,blocker:blocked});
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks,undefined);

  grandchild.path=path.join(f.home,'child.jsonl');writeFileSync(grandchild.path,historyHeader(grandchild.id)+JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'last-child-turn'}})+'\n','utf8');
  f.terminals.clear();assert.equal((await f.readiness()).ready,true);
  f.terminals.set(grandchild.id,[terminal]);
  await assert.rejects(f.scope(),{code:'session_busy',nativeWorkBlocker:blocked});
});

test('刷新核验能区分根终端、后代排队、活动轮次与未知轮次',async t=>{
  const nested=child('nested'),f=native(t,[root,nested]);
  f.terminals.set(root.id,[{itemId:'root-item',processId:'root-process',command:'C:\\work\\service.exe credentials'}]);
  assert.deepEqual(await f.readiness(),{ready:false,blocker:{kind:'root_terminal',threadId:root.id,verdict:'unverified',itemId:'root-item',
    processId:'root-process',commandName:'service.exe',count:{observed:1,complete:true}}});
  f.terminals.clear();f.queue.set(nested.id,[{text:'排队输入不传出'}]);
  assert.deepEqual(await f.readiness(),{ready:false,blocker:{kind:'queue',threadId:nested.id,count:{observed:1,complete:true}}});
  f.queue.clear();nested.turns=[{id:'active-turn',status:'inProgress'}];
  assert.deepEqual(await f.readiness(),{ready:false,blocker:{kind:'active',threadId:nested.id}});
  nested.turns=[{id:'unknown-turn',status:'futureUnknown'}];
  const unknown=await f.readiness();assert.ok(!unknown.ready);assert.deepEqual(unknown.blocker,{kind:'unverified',threadId:nested.id});
});

test('工作页仍有后续条目时报告已见下限，任务完成后允许在原代次重新核验',async t=>{
  const nested=child('nested'),f=native(t,[root,nested]);
  const one={itemId:'first',processId:'running',command:'node --private'};

  const request=f.rpc.request.bind(f.rpc);
  t.mock.method(f.rpc,'request',(method:string,params:any,options?:Parameters<typeof request>[2])=>{
    if(method==='thread/backgroundTerminals/list'&&params.threadId===nested.id)f.replyTerminals({result:{data:[one],nextCursor:'more'}});
    return request(method,params,options).finally(()=>f.replyTerminals(undefined));
  });
  assert.deepEqual(await f.readiness(),{ready:false,blocker:{kind:'child_terminal',threadId:nested.id,verdict:'unverified',itemId:'first',
    processId:'running',commandName:'node',count:{observed:1,complete:false}}});
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks,undefined);
  t.mock.restoreAll();assert.equal((await f.readiness()).ready,true);
});

test('子代理末轮尚未落盘时在只读就绪检查就阻止快照，补齐后同一检查通过',async t=>{
  const nested={...child('nested'),turns:[{id:'child-last-turn',status:'completed'}]},f=native(t,[root,nested]);
  let readiness=await f.readiness();assert.ok(!readiness.ready);assert.equal(readiness.code,'history_not_persisted');assert.deepEqual(readiness.blocker,{kind:'unverified',threadId:nested.id});
  const file=path.join(f.home,'child-history.jsonl');Object.assign(nested,{path:file});writeFileSync(file,'{}\n','utf8');
  readiness=await f.readiness();assert.ok(!readiness.ready);assert.equal(readiness.code,'history_not_persisted');
  writeFileSync(file,historyHeader(nested.id)+JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'child-last-turn'}})+'\n','utf8');
  assert.equal((await f.readiness()).ready,true);assert.ok(f.calls.every(method=>['thread/read','thread/loaded/list','thread/list','thread/turns/list','thread/queue/list','thread/backgroundTerminals/list'].includes(method)));
});

test('检查持久历史的读取也受阶段期限限制',async t=>{
  const f=native(t,[root]),file=path.join(f.home,'large-history.jsonl');writeFileSync(file,historyHeader(root.id)+'{}\n'.repeat(1_000_000),'utf8');
  await assert.rejects(durable({...root,path:file,turns:[{id:'last',status:'completed'}]},performance.now()+30),{code:'timeout'});
});

test('原有完整历史核验没有新增默认十秒上限，手动重启和释放仍能等待读取完成',async t=>{
  const f=native(t,[root]),file=path.join(f.home,'history.jsonl');
  writeFileSync(file,historyHeader(root.id)+JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'last'}})+'\n','utf8');
  t.mock.timers.enable({apis:['setTimeout']});
  const reading=durable({...root,path:file,turns:[{id:'last',status:'completed'}]});
  t.mock.timers.tick(20000);await reading;
});

test('末轮事件必须属于当前会话且完整写入，错误身份和追加半行都阻止重启',async t=>{
  const file=path.join(temporary(t),'current.jsonl'),thread={...root,path:file,turns:[{id:'last',status:'completed'}]};
  const complete=JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'last'}})+'\n';
  writeFileSync(file,historyHeader('other')+complete);
  await assert.rejects(durable(thread),{code:'history_not_persisted'});
  writeFileSync(file,historyHeader(thread.id)+complete+'{"type":');
  await assert.rejects(durable(thread),{code:'history_not_persisted'});
  writeFileSync(file,historyHeader(thread.id)+complete);await durable(thread);
});

test('重复后台只有确证卸载、队列和终端为空且原末轮落盘才可退休',async t=>{
  const loaded:string[]=[],thread={...root,status:{type:'notLoaded'},turns:[{id:'last',status:'completed'}]},f=native(t,[thread],loaded);
  const directory=path.join(f.home,'sessions'),file=path.join(directory,root.id+'.jsonl');mkdirSync(directory);
  f.threads.set(root.id,{...thread,path:file});
  const history=historyHeader(root.id)+JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'last'}})+'\n';
  const inspect=()=>assertIdleDuplicateCodexThread(f.rpc,f.home,root.id,performance.now()+3000);
  writeFileSync(file,history+'{','utf8');
  await assert.rejects(inspect(),{code:'history_not_persisted'});
  writeFileSync(file,history,'utf8');
  loaded.push('foreign');await assert.rejects(inspect(),{code:'runtime_duplicate_in_use'});loaded.length=0;
  f.queue.set(root.id,[{id:'queued'}]);await assert.rejects(inspect(),{code:'delivery_unsettled'});f.queue.clear();
  f.terminals.set(root.id,[{processId:'terminal'}]);await assert.rejects(inspect(),{code:'session_busy'});f.terminals.clear();
  f.replyTerminals({result:{data:[] as unknown[],nextCursor:'unknown'}});await assert.rejects(inspect(),{code:'native_work_unverified'});f.replyTerminals(undefined);
  await inspect();
  assert.ok(f.calls.every(method=>['thread/loaded/list','thread/read','thread/turns/list','thread/queue/list','thread/backgroundTerminals/list'].includes(method)));
});

test('重复后台登记的父进程不能代替容器构建和原生声明收据',async t=>{
  const home=temporary(t),identity=await processIdentity(process.pid);
  const keeper:ManagedRuntime={id:randomUUID(),owner:managedMarker(home),kind:'owned',state:'ready',endpoint:'unix://keeper',pid:identity.pid,
    procStart:identity.startedAt,peerId:'member',sessionId:'session',configHome:home,createdAt:1};
  const duplicate:ManagedRuntime={...keeper,id:randomUUID(),endpoint:'unix://duplicate',pid:2147483647,procStart:'recorded-native',dedicated:true};
  saveManagedRuntime(home,keeper);saveManagedRuntime(home,duplicate);
  await recordSpawnedProcess(home,{role:'codex-runtime',identity:{pid:duplicate.pid!,startedAt:duplicate.procStart!,parentPid:identity.pid,name:'测试后台'},
    parent:identity,proof:{kind:'spawn',launchId:duplicate.id},peerId:duplicate.peerId,configHome:home});
  await assert.rejects(retireIdleCodexDuplicate({home,cwd:home,keeper,duplicate,guard:()=>{},
    connect:async()=>assert.fail('没有容器和原生声明收据时不能连接候选进程')}),{code:'runtime_duplicate_unverified'});
  assert.equal(runtimeFor(home,{id:duplicate.id})?.value.state,'ready');
});

test('阶段预算不够一次完整子任务探针时不发送、不遗留未确认预约，下次可以重新核验',async t=>{
  const f=native(t,[root,child('nested')]),unverified=await f.readiness(600);
  assert.ok(!unverified.ready);assert.equal(unverified.code,'timeout');assert.deepEqual(unverified.blocker,{kind:'unverified',threadId:'nested'});
  assert.equal(f.controlTimeouts.length,0);assert.equal(f.rpc.metrics.timeouts,0);assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks,undefined);
  assert.equal((await f.readiness()).ready,true);
});

test('真正发出的子任务探针超时后仍保留未确认预约，只有卸载证明才能解除',async t=>{
  const nested=child('nested'),loaded=['root','nested'],f=native(t,[root,nested],loaded);
  const request=f.rpc.request.bind(f.rpc);let sawTimeout=false;
  t.mock.method(f.rpc,'request',(method:string,params?:any,options?:Parameters<typeof request>[2])=>{
    if(method==='thread/backgroundTerminals/list'&&params.threadId===nested.id){
      assert.equal(options?.timeout,1500);sawTimeout=true;
      f.silence(method);return request(method,params,options).finally(()=>f.silence());
    }
    return request(method,params,options);
  });
  const timedOut=await f.readiness();assert.ok(!timedOut.ready);
  assert.deepEqual(timedOut.blocker,{kind:'unverified',threadId:nested.id});
  assert.equal(timedOut.code,'subagent_control_unverified');assert.match(timedOut.error??'',/原生工作核验未确认/);
  assert.ok(sawTimeout);assert.equal(f.rpc.metrics.timeouts,1);
  assert.ok(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks?.pending.nested);
  t.mock.restoreAll();
  const calls=f.calls.length;
  const unconfirmed=await f.readiness();assert.ok(!unconfirmed.ready);assert.deepEqual(unconfirmed.blocker,{kind:'unverified',threadId:nested.id});
  assert.equal(f.calls.slice(calls).filter(method=>method==='thread/backgroundTerminals/list').length,1,'只有根会话发出终端列表查询');
  loaded.pop();assert.equal((await f.readiness()).ready,true);
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks,undefined);
});

test('原生终端 ID 不当作操作系统进程，缺少进程代次时不认定已确认运行',()=>{
  const result=parseCodexNativeWorkBlocker({kind:'child_terminal',threadId:'nested',processId:'fixture-terminal',itemId:'item',
    verdict:'verified_live',commandName:'bash --private',osIdentity:{pid:4242},count:{observed:1,complete:false},other:'私有参数'});
  assert.deepEqual(result,{kind:'child_terminal',threadId:'nested',processId:'fixture-terminal',itemId:'item',verdict:'unverified',count:{observed:1,complete:false}});
});

test('MCP 优先沿用本次准备启动的 PATH 与 PATHEXT，空值和缺项不借用旧档案或协调器环境',async t=>{
  const home=temporary(t),cwd=path.join(home,'project'),preparedPath=path.join(home,'prepared-tools');
  const native={pid:2147483647,parentPid:0,name:'codex',startedAt:'unknown'},runtime:ManagedRuntime={id:randomUUID(),owner:managedMarker(home),kind:'owned',state:'ready',endpoint:'private',createdAt:20,profileId:'original'};
  const profile:LaunchProfile={id:'original',host:'codex',exe:process.execPath,version:'codex-cli 0.170.0',configHome:home,cwd,env:{PATH:path.dirname(process.execPath),PATHEXT:'.EXE'},sourceSession:'original',sourcePid:1,sourceGeneration:'1',capturedAt:10,dropped:[]};
  const profiles=(value:LaunchProfile)=>atomicJson(path.join(home,'launch-profiles.json'),{version:1,profiles:[value],preferred:{}});
  profiles(profile);
  runtime.launchEnvironment=preparedLaunchEnvironment({PATH:preparedPath,PATHEXT:'.CMD;.EXE',API_TOKEN:'不应留存'});
  saveManagedRuntime(home,runtime);
  const saved=runtimeFor(home,{id:runtime.id})!.value;
  assert.equal(JSON.stringify(saved).includes('不应留存'),false);
  const context=await codexMcpCommandContext(home,saved,native,cwd);
  assert.deepEqual(context,{cwd,path:preparedPath,pathExt:'.CMD;.EXE'});
  assert.deepEqual(await codexMcpCommandContext(home,{...saved,profileId:undefined},native,cwd),{cwd,path:preparedPath,pathExt:'.CMD;.EXE'},'普通托管启动无需用户档案');
  mkdirSync(preparedPath);
  const wrapper=path.join(preparedPath,process.platform==='win32'?'mcp-wrapper.cmd':'mcp-wrapper');
  writeFileSync(wrapper,process.platform==='win32'?'@echo off\r\n':'#!'+process.execPath+'\n','utf8');
  if(process.platform!=='win32')chmodSync(wrapper,0o755);
  const image=process.platform==='win32'?path.join(process.env.SystemRoot!,'System32','cmd.exe'):process.execPath;
  const candidate={...native,image},argv=process.platform==='win32'?'"'+image+'" /e:ON /v:OFF /d /c ""'+wrapper+'" expected"':[image,wrapper,'expected'];
  const command={command:'mcp-wrapper',args:['expected']};
  assert.equal(matchesMcpCommand(candidate,argv,command,context),true,'裸命令包装器须由本次准备启动的 PATH/PATHEXT 解析');
  assert.equal(matchesMcpCommand(candidate,argv,command,{cwd}),false,'缺少环境证据时不能借用当前协调器 PATH');
  for(const environment of [{path:'',pathExt:''},{}]){
    saveManagedRuntime(home,{...saved,launchEnvironment:environment});
    const restored=runtimeFor(home,{id:runtime.id})!.value;
    assert.deepEqual(await codexMcpCommandContext(home,restored,native,cwd),{cwd,path:environment.path,pathExt:environment.pathExt});
  }
  assert.deepEqual(await codexMcpCommandContext(home,{...runtime,launchEnvironment:undefined},native,cwd),{cwd,path:path.dirname(process.execPath),pathExt:'.EXE'});
  for(const rejected of [{...profile,kind:'managed' as const},{...profile,capturedAt:21}]){
    profiles(rejected);
    assert.deepEqual(await codexMcpCommandContext(home,{...runtime,launchEnvironment:undefined},native,cwd),{cwd,path:undefined,pathExt:undefined});
  }
  assert.deepEqual(await codexMcpCommandContext(home,{...runtime,launchEnvironment:undefined,profileId:undefined},native,cwd),{cwd,path:undefined,pathExt:undefined});
  if(process.platform==='win32')assert.deepEqual(preparedLaunchEnvironment({Path:'',PathExt:'.CMD',API_TOKEN:'不应留存'}),{path:'',pathExt:'.CMD'});
});

test('原生停止后的通知或连接关闭失败仍先关闭 stdio 再完成 MCP 回收',async()=>{
  for(const failure of ['notice','close'] as const){
    const order:string[]=[],error=Error(failure);
    const rpc=new RpcClient(()=>{},()=>{order.push('close');if(failure==='close')throw error;});
    await assert.rejects(finishStoppedCodexMcp(()=>{order.push('notice');if(failure==='notice')throw error;},()=>rpc.close(),async()=>{assert.equal(rpc.closed,true);order.push('cleanup');}),error);
    assert.deepEqual(order,['notice','close','cleanup']);
  }
});

test('Linux MCP 命令优先读取原生代次的实际 PATH，而非准备启动时的 PATH',{skip:process.platform!=='linux'},async t=>{
  const home=temporary(t),native=await processIdentity(process.pid),runtime:ManagedRuntime={id:randomUUID(),owner:managedMarker(home),kind:'owned',state:'ready',endpoint:'private',createdAt:Date.now(),launchEnvironment:{path:'准备启动时的旧值'}};
  const actual=readFileSync('/proc/self/environ','utf8').split('\0').find(entry=>entry.startsWith('PATH='))?.slice(5);
  assert.notEqual(actual,undefined);
  assert.equal((await codexMcpCommandContext(home,runtime,native,home)).path,actual);
});

test('重启范围及缺失父辈的补查都只读状态库，分页仍覆盖完整父链',async t=>{
  let catalogs=0;
  const rpc=new RpcClient(message=>{
    let result:unknown;
    if(message.method==='thread/loaded/list')result={data:['root','grandchild']};
    else{
      assert.equal(message.method,'thread/list');
      assert.equal(message.params.useStateDbOnly,true,'范围核验不能触发原生 JSONL 修补');
      assert.equal(message.params.ancestorThreadId,'root','缺失父辈也要覆盖原根的所有层级后代');
      catalogs++;
      result=message.params.cursor?{data:[child('parent')]}:{data:[child('grandchild','parent')],nextCursor:'parent-page'};
    }
    queueMicrotask(()=>rpc.receive({id:message.id,result}));
  },()=>{});t.after(()=>rpc.close());
  await assertCodexRuntimeScope(rpc,'root',{inspectOnly:true});
  assert.equal(catalogs,3,'已加载子线程先命中，缺失父辈再按原生分页补查');
});

test('普通目录隐藏的纯工具子代理按祖先查询，外来根仍从全局目录识别',async t=>{
  const descendants=[child('parent'),child('grandchild','parent')],loaded=['root','grandchild','foreign'];
  const rpc=new RpcClient(message=>{
    const data=message.method==='thread/loaded/list'?loaded
      :message.params.ancestorThreadId?descendants:[{id:'foreign',cwd:'/project',status:{type:'idle'}}];
    if(message.method==='thread/list')assert.equal(message.params.useStateDbOnly,true);
    queueMicrotask(()=>rpc.receive({id:message.id,result:{data}}));
  },()=>{});t.after(()=>rpc.close());
  await assert.rejects(assertCodexRuntimeScope(rpc,'root',{inspectOnly:true}),{code:'shared_runtime'});
  loaded.pop();
  await assertCodexRuntimeScope(rpc,'root',{inspectOnly:true});
});

test('已加载子线程不在状态库时保持未知，连接上的旧空闲身份也不能放行',async t=>{
  const f=native(t,[],['root','missing']);
  await assert.rejects(assertCodexRuntimeScope(f.rpc,'root',{inspectOnly:true}),{code:'restart_verification_failed'});
  observeCodexThreadIdentity(f.rpc,child('missing'));
  await assert.rejects(assertCodexRuntimeScope(f.rpc,'root',{inspectOnly:true}),{code:'subagent_active'});
});

test('原生父链覆盖嵌套子代理及未加载的中间父线程，全部核验只读',async t=>{
  const f=native(t,[child('parent'),child('grandchild','parent'),child('old','root','notLoaded')],['root','grandchild','old']);
  await f.scope();
  assert.ok(f.calls.includes('thread/backgroundTerminals/list'));assert.ok(f.calls.every(method=>/^(thread\/(loaded\/list|list|read|turns\/list|queue\/list|backgroundTerminals\/list))$/.test(method)));
  f.threads.get('grandchild')!.status={type:'active'};
  await assert.rejects(f.scope(),{code:'subagent_active'});
});

for(const [name,thread,code] of [
  ['其他根会话',{id:'other',cwd:'/project',status:{type:'idle'}},'shared_runtime'],
  ['不支持轮次历史的临时根会话',{id:'ephemeral-root',cwd:'/project',ephemeral:true,status:{type:'idle'}},'shared_runtime'],
  ['其他 fork',{id:'fork',cwd:'/project',forkedFromId:'root',status:{type:'idle'}},'shared_runtime'],
  ['缺失父链',{id:'orphan',cwd:'/project',threadSource:'subagent',status:{type:'idle'}},'restart_verification_failed'],
  ['自环父链',child('cycle','cycle'),'restart_verification_failed'],
  ['审批中的子代理',{...child('approval'),status:{type:'active',activeFlags:['waitingForApproval']}},'subagent_active'],
  ['元数据空闲但轮次未结束',{...child('turn'),turns:[{id:'in-progress',status:'inProgress'}]},'subagent_active'],
  ['状态未知的子代理',{...child('unknown'),status:undefined},'subagent_active'],
] satisfies [string,CodexThread,string][])test('宿主范围不放行'+name,async t=>{
  const f=native(t,[thread]);await assert.rejects(f.scope(),{code});
});

test('自有临时子代理只在原生状态空闲且没有排队和后台任务时允许停止',async t=>{
  const thread={...child('ephemeral-child'),ephemeral:true},f=native(t,[thread]);await f.scope();
  assert.equal(f.calls.includes('thread/turns/list'),false);
  thread.status={type:'active'};await assert.rejects(f.scope(),{code:'subagent_active'});
  thread.status={type:'idle'};f.queue.set(thread.id,[{id:'queued'}]);await assert.rejects(f.scope(),{code:'delivery_unsettled'});
});

test('子代理排队、后台终端和未落盘末轮分别阻止停止，不清除原生工作',async t=>{
  const f=native(t,[child('child')]);
  f.queue.set('child',[{id:'queued'}]);await assert.rejects(f.scope(),{code:'delivery_unsettled'});
  f.queue.clear();f.terminals.set('child',[{processId:'still-running'}]);await assert.rejects(f.scope(),{code:'session_busy'});
  f.terminals.clear();const thread=f.threads.get('child')!;thread.turns=[{id:'last-child-turn',status:'completed'}];
  await assert.rejects(f.scope(),{code:'history_not_persisted'});
  thread.path=path.join(temporary(t),'child.jsonl');writeFileSync(thread.path,historyHeader(thread.id)+JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id:'last-child-turn'}})+'\n','utf8');
  await f.scope();
});

test('无子线程订阅时只用全局目录和加载列表，原生确认卸载后才放行',async t=>{
  const loaded=['root','child'],f=native(t,[child('child')],loaded);
  await assert.rejects(assertCodexRuntimeScope(f.rpc,'root'),{code:'subagent_active'});
  assert.ok(f.calls.every(method=>method==='thread/list'||method==='thread/loaded/list'));
  loaded.pop();await assertCodexRuntimeScope(f.rpc,'root');
});

test('子代理工作探针超时后，反复核验不再提交控制请求，原生卸载后清除预约',async t=>{
  const loaded=['root','child'],f=native(t,[child('child')],loaded);
  f.silence('thread/backgroundTerminals/list');let stopped=0;
  const stop=async()=>{await f.scope();stopped++;};
  await assert.rejects(stop(),{code:'subagent_control_unverified'});
  assert.ok(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks?.pending.child);
  const calls=f.calls.length;
  await assert.rejects(stop(),{code:'subagent_control_unverified'});
  assert.ok(f.calls.slice(calls).every(method=>['thread/loaded/list','thread/list','thread/turns/list'].includes(method)));
  assert.equal(stopped,0);
  loaded.pop();await stop();assert.equal(stopped,1);
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks,undefined);
});

test('收到明确的子代理忙碌回执会清除预约，旧代次不能更新新宿主记录',async t=>{
  const f=native(t,[child('child')]);
  f.terminals.set('child',[{processId:'running'}]);
  await assert.rejects(f.scope(),{code:'session_busy'});
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks,undefined);
  f.terminals.clear();f.silence('thread/queue/list');
  await assert.rejects(f.scope(),{code:'subagent_control_unverified'});
  const replacement={...runtimeFor(f.home,{id:f.runtime.id})!.value,procStart:'native-2'};
  saveManagedRuntime(f.home,replacement);
  assert.throws(()=>forgetAbsentChildControls(f.home,f.runtime,()=>false),{code:'runtime_changed'});
  f.silence();await f.scope(replacement);
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks,undefined);
});

for(const [label,reply] of [
  ['缺少有效列表',{result:{data:{}}}],
  ['分页不完整',{result:{data:[],nextCursor:'more'}}],
  ['游标无效',{result:{data:[],nextCursor:12}}],
  ['原生方法不可用',{error:{code:-32601,message:'Method not found'}}],
  ['原生错误',{error:{code:-32600,message:'Thread not found'}}],
] satisfies [string,Pick<RpcMessage,'result'|'error'>][])test('子代理回执'+label+'时保留预约，重复核验只使用独立证据',async t=>{
  const f=native(t,[child('child')]);
  f.replyTerminals(reply);
  await assert.rejects(f.scope(),{code:'subagent_control_unverified'});
  assert.ok(runtimeFor(f.home,{id:f.runtime.id})?.value.childControlChecks?.pending.child);
  const count=f.calls.length;
  f.replyTerminals(undefined);
  await assert.rejects(f.scope(),{code:'subagent_control_unverified'});
  assert.ok(f.calls.slice(count).every(method=>['thread/loaded/list','thread/list','thread/turns/list'].includes(method)));
});

test('旧版托管记录保留未确认子代理探针，完整加载列表确认卸载后清除',async t=>{
  const loaded=['root','child'],f=native(t,[child('child')],loaded);
  removeManagedRuntime(runtimeFor(f.home,{id:f.runtime.id})!);
  const file=path.join(f.home,'run','codex-runtime.json'),raw={peerId:f.runtime.peerId,endpoint:f.runtime.endpoint,pid:f.runtime.pid,procStart:f.runtime.procStart,createdAt:f.runtime.createdAt};
  atomicJson(file,raw);
  const legacy=runtimeFor(f.home,{id:'legacy'})!.value;
  await f.scope(legacy);
  f.silence('thread/queue/list');
  await assert.rejects(f.scope(legacy),{code:'subagent_control_unverified'});
  assert.ok(runtimeFor(f.home,{id:'legacy'})?.value.childControlChecks?.pending.child);
  const count=f.calls.length;
  await assert.rejects(f.scope(runtimeFor(f.home,{id:'legacy'})!.value),{code:'subagent_control_unverified'});
  assert.ok(f.calls.slice(count).every(method=>['thread/loaded/list','thread/list','thread/turns/list'].includes(method)));
  loaded.pop();await f.scope(legacy);
  assert.deepEqual(readJson(file),raw);
});

function bridge(t:TestContext,legacy=false){
  const f=fixture(t,{},undefined,legacy),pair=f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const endpoint=f.store.endpoint(f.x.id)!,first=f.store.register(registration('codex','child',{kind:'subagent',parentId:'x',endpoint:{...endpoint,epoch:'child'}})),second=f.store.register(registration('codex','grandchild',{kind:'subagent',parentId:'child',endpoint:{...endpoint,epoch:'grandchild'}}));
  f.codex.observe=async()=>{};return{...f,pair,endpoint,first,second};
}

for(const partner of [false,true])test((partner?'搭档':'普通')+'重启接受自有空闲子代理，停止时只停用原宿主代次',async t=>{
  const f=bridge(t),input=partner?{actor:{host:'claude',sessionId:'c',callId:'restart'},partner:true}:{};
  f.store.updatePeer(f.first.id,{state:'paused'});
  (f.codex as any).restart=async(peer:Peer,endpoint:Endpoint,guard:()=>void)=>{
    guard();f.codex.emit('runtimeStopped',endpoint);
    f.store.adopt(peer.id,registration('codex','x',{endpoint:{...endpoint,address:'new-runtime',epoch:'new-runtime'}}));
    return{endpoint:'new-runtime',oldPid:1,pid:2,resumed:{model:'test'}};
  };
  assert.equal((await f.broker.dispatch('codex.restart.target',input) as any).peer_id,f.x.id);
  assert.equal((await f.broker.dispatch('codex.restart',input) as any).restarted,true);
  assert.equal(f.store.endpoint(f.first.id),undefined);assert.equal(f.store.endpoint(f.second.id),undefined);
  assert.equal(f.store.peer(f.first.id).state,'offline');assert.equal(f.store.peer(f.first.id).owner,'user');assert.equal(f.store.endpoint(f.x.id)?.address,'new-runtime');
  assert.equal(f.store.pairs().length,1);assert.deepEqual((f.broker as any).pairAnomalies.issues(f.first.id),[]);
});

test('子代理的活动、桥接投递和晚到任务均阻止重启，其他根线程仍报共享宿主',async t=>{
  const f=bridge(t,true);let stopped=0;(f.codex as any).restart=async()=>{stopped++;};
  for(const state of ['busy','needsHuman','unknown','starting'] as const){f.store.updatePeer(f.first.id,{state});await assert.rejects(f.broker.dispatch('codex.restart',{}),{code:'subagent_active'});}
  f.store.updatePeer(f.first.id,{state:'ready'});
  const message=f.store.accept(f.pair,f.c,'子代理未确认的既有投递','child-delivery');
  (f.store as any).db.prepare('UPDATE messages SET recipient=? WHERE id=?').run(f.first.id,message.id);
  f.store.deactivate(f.first.id);await assert.rejects(f.broker.dispatch('codex.restart',{}),{code:'delivery_unsettled'});assert.equal(f.store.message(message.id).attempts,0);
  f.store.transition(message.id,'contextObserved');
  f.store.setSetting('codexWake:'+f.first.id,{scope:'child',anchor:'pending',attempts:1,at:1});await assert.rejects(f.broker.dispatch('codex.restart',{}),{code:'delivery_unsettled'});f.store.setSetting('codexWake:'+f.first.id,null);
  const foreign=f.store.register(registration('codex','other-root',{endpoint:{...f.endpoint,epoch:'foreign'}}));
  await assert.rejects(f.broker.dispatch('codex.restart',{}),{code:'shared_runtime'});f.store.deactivate(foreign.id);
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void)=>{f.codex.emit('turnStarted',f.second.sessionId,f.endpoint.address);guard();stopped++;};
  await assert.rejects(f.broker.dispatch('codex.restart',{}),{code:'subagent_active'});assert.equal(stopped,0);assert.equal(f.store.peer(f.x.id).state,'ready');
});

for(const partner of [false,true])test((partner?'搭档':'普通')+'重启兼容既有三个已卸载子代理，保留发往 Claude 的历史未知消息',async t=>{
  const f=bridge(t,true),third=f.store.register(registration('codex','third-child',{kind:'subagent',parentId:'x',endpoint:{...f.endpoint,epoch:'third-child'}}));
  f.store.updatePeer(f.first.id,{state:'paused'});
  const unknown=f.store.accept(f.pair,f.x,'既有发往 Claude 的未知投递','root-outbound');f.store.transition(unknown.id,'unknown');
  const childUnknown=f.store.accept(f.pair,f.x,'既有子代理发往 Claude 的未知投递','child-outbound');
  (f.store as any).db.prepare('UPDATE messages SET sender=? WHERE id=?').run(f.first.id,childUnknown.id);f.store.transition(childUnknown.id,'unknown');
  const before=[f.store.message(unknown.id),f.store.message(childUnknown.id)];
  const adapter=new CodexAdapter(DEFAULT_CONFIG,temporary(t));t.after(()=>adapter.close());
  const rpc=native(t,[child('child','x','notLoaded'),child('grandchild','child','notLoaded'),child('third-child','x','notLoaded')]).rpc;
  adapter.connect=async()=>rpc;adapter.on('register',(input,memberId)=>f.codex.emit('register',input,memberId));adapter.on('state',(...args)=>f.codex.emit('state',...args));
  f.codex.observe=(peer,endpoint)=>adapter.observe(peer,endpoint);
  (f.codex as any).restart=async(peer:Peer,endpoint:Endpoint,guard:()=>void)=>{guard();f.codex.emit('runtimeStopped',endpoint);f.store.adopt(peer.id,registration('codex','x',{endpoint:{...endpoint,address:'replacement',epoch:'replacement'}}));return{endpoint:'replacement',oldPid:1,pid:2,resumed:{model:'test'}};};
  const input=partner?{actor:{host:'claude',sessionId:'c',callId:'restart'},partner:true}:{};
  assert.equal((await f.broker.dispatch('codex.restart',input) as any).restarted,true);
  for(const peer of [f.first,f.second,third]){assert.equal(f.store.endpoint(peer.id),undefined);assert.equal(f.store.peer(peer.id).state,'offline');}
  assert.deepEqual([f.store.message(unknown.id),f.store.message(childUnknown.id)],before);
});

for(const state of ['dead','alive','unknown'] as const)test('地址复用的旧子端点进程代次为 '+state+' 时只回收已确认退出的记录',async t=>{
  const f=bridge(t),identity=state==='alive'?await processIdentity(process.pid):undefined;
  const stale=f.store.register(registration('codex','stale-child',{kind:'subagent',parentId:'x',endpoint:{...f.endpoint,epoch:'stale-child',runtimeId:'old-runtime',pid:identity?.pid??2147483647,procStart:identity?.startedAt??(state==='dead'?'old-generation':null)}}));
  let stopped=false;(f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void)=>{guard();stopped=true;return{oldPid:1,pid:2,resumed:{model:'test'}};};
  if(state==='dead'){assert.equal((await f.broker.dispatch('codex.restart',{}) as any).restarted,true);assert.equal(f.store.endpoint(stale.id),undefined);assert.equal(f.store.peer(stale.id).state,'offline');}
  else{await assert.rejects(f.broker.dispatch('codex.restart',{}),{code:'shared_runtime'});assert.ok(f.store.endpoint(stale.id));}
  assert.equal(stopped,state==='dead');
});

test('升级刷新停用未加载子代理，原生结束通知和再次启动保持端点生命周期',async t=>{
  const f=bridge(t),observed:string[]=[];
  const identity=await processIdentity(process.pid);
  for(const peer of [f.first,f.second])for(const endpoint of f.store.endpoints(peer.id))f.store.saveEndpoint({...endpoint,procStart:identity.startedAt});
  f.store.updatePeer(f.first.id,{state:'paused'});
  let observedFirst!:()=>void;
  const observedTarget=new Promise<void>(resolve=>observedFirst=resolve);
  f.codex.observe=async(peer,endpoint)=>{observed.push(peer.id);f.codex.emit('register',registration('codex',peer.sessionId!,{kind:'subagent',parentId:peer.parentId??undefined,state:'offline',endpoint}),peer.id);if(peer.id===f.first.id)observedFirst();};
  await f.broker.start();await observedTarget;assert.ok(observed.includes(f.first.id));assert.equal(f.store.endpoint(f.first.id),undefined);assert.ok(f.store.endpoint(f.x.id));
  const adapter=new CodexAdapter(DEFAULT_CONFIG,temporary(t));t.after(()=>adapter.close());
  adapter.on('state',(sessionId,state,address)=>f.codex.emit('state',sessionId,state,address));
  f.store.register(registration('codex','child',{kind:'subagent',parentId:'x',endpoint:{...f.endpoint,epoch:'child'}}));
  (adapter as any).notify(f.endpoint.address,{method:'thread/status/changed',params:{threadId:'child',status:{type:'notLoaded'}}});assert.equal(f.store.endpoint(f.first.id),undefined);
  f.store.register(registration('codex','child',{kind:'subagent',parentId:'x',endpoint:{...f.endpoint,epoch:'child'}}));
  f.store.updatePeer(f.first.id,{state:'paused'});f.codex.emit('turnStarted','child',f.endpoint.address);assert.equal(f.store.peer(f.first.id).state,'busy');
  (adapter as any).notify(f.endpoint.address,{method:'thread/closed',params:{threadId:'child'}});assert.equal(f.store.endpoint(f.first.id),undefined);
});

test('原宿主退出不撤销其他代次或其他地址端点，离线子代理按既有保留策略回收',async t=>{
  const f=bridge(t),changed=f.store.register(registration('codex','changed-generation',{kind:'subagent',parentId:'x',endpoint:{...f.endpoint,epoch:'changed',procStart:'new-generation'}}));
  const other=f.store.register(registration('codex','other-address',{kind:'subagent',parentId:'x',endpoint:{...f.endpoint,address:'other-address',epoch:'other'}}));
  f.codex.emit('runtimeStopped',f.endpoint);assert.ok(f.store.endpoint(changed.id));assert.ok(f.store.endpoint(other.id));
  f.store.updatePeer(f.first.id,{updatedAt:0});f.store.updatePeer(f.second.id,{updatedAt:0});
  f.store.maintain({peerMaxIdleMs:1},Date.now()+DEFAULT_RETENTION.historyMaxAgeMs+1000);
  assert.equal(f.store.getPeer(f.first.id),undefined);assert.equal(f.store.getPeer(f.second.id),undefined);assert.ok(f.store.getPeer(f.x.id));
});

test('子代理活动与其他根宿主错误有明确模型处理步骤',()=>{
  assert.match(modelError(new BridgeError('subagent_active','中文')).message,/own subagent.*retry once.*no loop/);
  assert.match(modelError(new BridgeError('shared_runtime','中文')).message,/another Codex root session.*nothing stopped.*tell user/);
});
