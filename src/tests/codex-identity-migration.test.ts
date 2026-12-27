import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {modelTraces} from './support/model-traces.js';
import {CodexIdentities,identityHold,type IdentityProbe} from '../broker/lifecycle/codex-identity.js';
import {saveRoomBatch} from '../broker/rooms/batch-receipt.js';
import {codexWakeScope,directMemberScope} from '../shared/codex-delivery-scope.js';
import type {CodexDeliveryGate} from '../broker/delivery/codex-delivery-gate.js';
import {fixture, lifecycle} from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { temporary } from './support/temporary.js';
import { FakeAdapter } from './support/fake-adapter.js';
import {BridgeError} from '../shared/errors.js';
import {type Endpoint,type Peer} from '../types.js';
import { runtimeFor, saveManagedRuntime } from '../hosts/managed-runtimes.js';
import { RpcClient } from '../ipc/rpc.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import { managedMarker } from '../install/installation.js';
import { generationFormat, processIdentity } from '../process/process.js';
import { differentGeneration } from './support/process-generation.js';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { CodexAdapter, connectAppServer,type CodexRestartOptions } from '../hosts/codex/adapter.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import { Broker, type Adapters } from '../broker/coordinator.js';
import { Store } from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { formatGlobalStatus, formatStatus } from '../integration/mcp/presentation.js';
import path from 'node:path';
import { appendFileSync, writeFileSync } from 'node:fs';

interface IdentityState {held:boolean;target:string;probe:string;aged:boolean;owner:string;conflict:boolean;safe:boolean}
for(const [name,steps] of modelTraces<IdentityState>('membershipIdentity'))
test('Quint 连接核验只作用于原成员和原生代次 '+name,async t=>{
  const {broker,x,c,store,codex}=fixture(t),home=broker.home;
  let endpoint=store.endpoint(x.id)!;
  const ports=broker as unknown as {identities:CodexIdentities;codexDelivery:CodexDeliveryGate;
    migrateCodexIdentity(probe:IdentityProbe,error:BridgeError):Promise<void>};
  const pair=store.pair(c.id,x.id),extra=store.register(registration('claude','extra'));
  const promote=()=>store.rooms.join(pair.id,extra.id);
  if(steps.some(step=>step.event==='leave'))promote();
  store.updatePeer(x.id,{owner:'nxbridge'});
  saveManagedRuntime(home,{id:randomUUID(),peerId:x.id,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,
    pid:process.pid,procStart:(await processIdentity(process.pid)).startedAt,createdAt:Date.now()});
  let identities=ports.identities,probe:IdentityProbe|undefined,old:IdentityProbe|undefined,conflict:BridgeError|undefined;
  let idle=false,stops=0;
  Object.assign(codex,{restart:async(peer:Peer,source:Endpoint,guard:()=>void)=>{
    guard();
    if(!idle)throw new BridgeError('session_busy','原生工作未结束');
    stops++;
    store.adopt(peer.id,registration('codex','x',{endpoint:{...source,address:'unix://new',epoch:'new'}}));
    return{oldPid:1,pid:2,resumed:{}};
  }});
  for(const {event,state} of steps){
    const peer=store.peer(x.id);
    switch(event){
      case'init':break;
      case'user':store.updatePeer(x.id,{owner:'user'});idle=false;break;
      case'daemon':endpoint={...endpoint,daemon:{address:endpoint.address}};store.saveEndpoint(endpoint);idle=false;break;
      case'begin':
        probe=identities.begin(peer,endpoint);assert.ok(probe);idle=false;break;
      case'otherError':identities.finish(probe!);old=probe;probe=undefined;break;
      case'unverified':case'conflict':
        conflict=new BridgeError(event==='unverified'?'codex_identity_unverified':'codex_identity_conflict','身份尚待核实');
        identities.hold(probe!,conflict.code,conflict.message);identities.finish(probe!);old=probe;probe=undefined;break;
      case'verified':identities.verified(probe!);old=probe;probe=undefined;conflict=undefined;break;
      case'oldResult':identities.verified(old!);identities.hold(old!,'codex_identity_conflict','迟到');break;
      case'promote':promote();idle=false;break;
      case'restart':
        identities=new CodexIdentities(store,(p,e,m)=>lifecycle(broker).observeCodexRoute(p,e,m));identities.repair(x.id);break;
      case'tick':{const at=Date.now()+300001;t.mock.method(Date,'now',()=>at);break;}
      case'leave':store.rooms.leave(pair.id,x.id);break;
      case'retire':store.unpair(pair.id);break;
      case'session':store.updatePeer(x.id,{sessionId:'next'});break;
      case'rejoin':store.rooms.join(pair.id,x.id);break;
      case'binding':store.saveEndpoint({...endpoint,bindingEpoch:'new'});break;
      case'replaceEndpoint':store.saveEndpoint({...endpoint,procStart:'new'});break;
      case'authorize':case'idle':idle=true;break;
      case'unsafe':idle=false;break;
      case'migrate':{
        const attempt=identities.begin(peer,endpoint);
        if(attempt){
          try{await ports.migrateCodexIdentity(attempt,conflict!);}
          catch(error){assert.equal(error,conflict);}
          finally{identities.finish(attempt);}
        }
        assert.equal(stops,state.target==='gone'&&store.endpoint(x.id)?.epoch==='new'?1:0);
        break;
      }
      default:assert.fail(event);
    }
    const issue=identities.issue(x.id),current=store.peer(x.id);
    assert.equal(current.owner==='user'?'user':store.endpoint(x.id)?.daemon?'daemon':'managed',state.owner,event);
    assert.equal(issue?.code==='codex_identity_conflict',state.conflict,event);
    assert.equal(idle&&current.owner==='nxbridge'&&!endpoint.daemon&&issue?.code==='codex_identity_conflict'&&
      !(probe&&identities.current(probe)),state.safe,event);
    assert.equal(!!issue,state.held,event);
    assert.equal(ports.codexDelivery.hold(store.peer(x.id))?.code==='identity_unverified',state.held,event);
    assert.equal(!!issue&&Date.now()-issue.since>=300000,state.aged,event);
    assert.equal(!!probe&&identities.current(probe),state.probe==='pending',event);
  }
});

test('冷恢复的关闭证据来自实际 WebSocket 结束事件',async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home),server=new WebSocketServer({host:'127.0.0.1',port:0});
  t.after(async()=>{adapter.close();for(const socket of server.clients)socket.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await once(server,'listening');
  server.on('connection',socket=>socket.on('message',payload=>{
    const request=JSON.parse(payload.toString());
    if(request.method==='initialize')socket.send(JSON.stringify({id:request.id,result:{userAgent:'codex-tui/0.166.0 (fixture)'}}));
  }));
  const endpoint='ws://127.0.0.1:'+(server.address() as {port:number}).port;
  const rpc=await connectAppServer(endpoint,DEFAULT_CONFIG,undefined,home,{readOnly:true});
  const websocket=[...server.clients][0]!,remoteClosed=once(websocket,'close');

  rpc.disconnected();assert.equal(rpc.closed,true);assert.equal(websocket.readyState,websocket.OPEN);
  assert.equal(await (adapter as any).closeResumeTransport(rpc),true);
  await remoteClosed;
});

for(const seal of [false,true])test('原生连接迟关闭时'+(seal?'停止协调器后不写证据':'仍记录实际关闭证据'),async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home),server=new WebSocketServer({host:'127.0.0.1',port:0});
  t.after(async()=>{adapter.close();for(const socket of server.clients)socket.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await once(server,'listening');
  server.on('connection',socket=>socket.on('message',payload=>{
    const request=JSON.parse(payload.toString());
    if(request.method==='initialize')socket.send(JSON.stringify({id:request.id,result:{userAgent:'codex-tui/0.166.0 (fixture)'}}));
  }));
  const endpoint='ws://127.0.0.1:'+(server.address() as {port:number}).port;
  const rpc=await connectAppServer(endpoint,DEFAULT_CONFIG,undefined,home,{readOnly:true}),websocket=[...server.clients][0]!;
  websocket.pause();const remoteClosed=once(websocket,'close');
  const setTimer=setTimeout,wait=t.mock.method(globalThis,'setTimeout',(callback:()=>void,ms?:number)=>setTimer(callback,ms===1500?0:ms));
  let evidence=false;let observed!:()=>void;const observation=new Promise<void>(resolve=>observed=resolve);
  try{assert.equal(await (adapter as any).closeResumeTransport(rpc,()=>{evidence=true;observed();}),false);}
  finally{wait.mock.restore();}
  assert.equal(evidence,false);if(seal)adapter.close();
  websocket.resume();await remoteClosed;
  if(seal)assert.equal(await (adapter as any).closeResumeTransport(rpc),true);else await observation;
  assert.equal(evidence,!seal);
});

test('冷恢复只从已退出的协调器代次或正常启动兼容的旧记录取得重试许可',async t=>{
  const home=temporary(t),owner=await processIdentity(process.pid),id='original',runtime={id:randomUUID(),peerId:'member',sessionId:id,owner:managedMarker(home),kind:'owned' as const,state:'ready' as const,endpoint:'unix://original',pid:1,procStart:'native-1',createdAt:1};
  const marker={sessionId:id,pid:runtime.pid,procStart:runtime.procStart};
  const ordinary=new CodexAdapter(DEFAULT_CONFIG,home),sameProcess=new CodexAdapter(DEFAULT_CONFIG,home),started=new CodexAdapter(DEFAULT_CONFIG,home,owner);
  t.after(()=>{ordinary.close();sameProcess.close();started.close();});
  const read=()=>runtimeFor(home,{id:runtime.id})!;
  const plan=(adapter:CodexAdapter)=>(adapter as any).prepareColdResume(read(),id);
  saveManagedRuntime(home,{...runtime,coldResumeUnconfirmed:{...marker,attempts:1,broker:{pid:owner.pid,startedAt:owner.startedAt},connectionId:'unchanged-owner'}});
  await assert.rejects(plan(ordinary),{code:'owned_subscription_waiting'});
  await assert.rejects(plan(sameProcess),{code:'owned_subscription_waiting'});
  await assert.rejects(plan(started),{code:'owned_subscription_waiting'});
  const prior=differentGeneration(owner.startedAt);
  saveManagedRuntime(home,{...runtime,coldResumeUnconfirmed:{...marker,attempts:1,broker:{pid:owner.pid,startedAt:prior},connectionId:'legacy-owner'}});
  await assert.rejects(plan(started),{code:'owned_subscription_waiting'});
  saveManagedRuntime(home,{...runtime,coldResumeUnconfirmed:{...marker,attempts:1,broker:{pid:owner.pid,startedAt:prior,generationFormat},connectionId:'exited-owner'}});
  assert.equal((await plan(started)).attempt,2);assert.equal(read().value.coldResumeUnconfirmed?.transportClosed,true);
  saveManagedRuntime(home,{...runtime,coldResumeUnconfirmed:marker});
  await assert.rejects(plan(ordinary),{code:'owned_subscription_waiting'});
  assert.equal((await plan(started)).attempt,2);assert.equal(read().value.coldResumeUnconfirmed?.transportClosed,true);
  saveManagedRuntime(home,{...runtime,coldResumeUnconfirmed:{...marker,attempts:2,transportClosed:true}});
  await assert.rejects(plan(started),{code:'owned_subscription_waiting'});
});

for(const outcome of ['无关闭证据','重试成功','命名权限重试成功','两次失败','封存未提交','背压未提交'] as const)test('托管迁移冷恢复按代次保留关闭证据与尝试次数：'+outcome,async t=>{
  const home=temporary(t),store=new Store(':memory:'),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  t.after(()=>{adapter.close();store.close();});
  const original=store.register(registration('codex','migration-root'));store.updatePeer(original.id,{owner:'nxbridge'});
  const peer=store.peer(original.id),endpoint=store.endpoint(peer.id)!,id=peer.sessionId!,file=path.join(home,'migration.jsonl');
  endpoint.nativeSession={transcriptPath:file};
  const named=outcome==='命名权限重试成功',active=named?{id:'migration_profile'}:undefined;
  const settings={model:'fixture',reasoning_effort:'high',service_tier:'default',approval_policy:'never',approvals_reviewer:'user',
    permission_profile:named?{type:'managed',file_system:{type:'restricted',entries:[{path:{type:'special',value:{kind:'root'}},access:'read'}]},network:'restricted'}:{type:'disabled'},
    ...(active?{active_permission_profile:active}:{}),collaboration_mode:{mode:'default',settings:{model:'fixture',reasoning_effort:'high',developer_instructions:null}}};
  const materialized={...settings,collaboration_mode:{...settings.collaboration_mode,settings:{...settings.collaboration_mode.settings,developer_instructions:'原生 Default 模式的默认指令'}}};
  writeFileSync(file,[{type:'session_meta',payload:{id}},{type:'turn_context',payload:settings}].map(row=>JSON.stringify(row)+'\n').join(''),'utf8');
  const runtime={id:randomUUID(),peerId:peer.id,sessionId:id,owner:managedMarker(home),kind:'owned' as const,state:'ready' as const,endpoint:endpoint.address,pid:1,procStart:'native-1',createdAt:1};
  saveManagedRuntime(home,runtime);
  const client=(state:'timeout'|'loaded'|'success')=>{
    const sent:string[]=[];let wireOpen=true,blocked=false,lateReply!:()=>boolean;
    let rpc:RpcClient;
    const send=(message:Parameters<ConstructorParameters<typeof RpcClient>[0]>[0])=>{sent.push(message.method!);queueMicrotask(()=>{
      if(message.method==='thread/loaded/list')rpc.receive({id:message.id,result:{data:state==='loaded'?[id]:[]}});
      else if(message.method==='thread/resume'){
        assert.equal(message.params.threadId,id);assert.equal(message.params.model,settings.model);assert.equal(message.params.serviceTier,'default');
        const reply=()=>{const subscribed=wireOpen;rpc.receive({id:message.id,result:{thread:{id,path:file,status:{type:'idle'}},model:settings.model,reasoningEffort:'high',serviceTier:'default',approvalPolicy:'never',approvalsReviewer:'user',...(active?{activePermissionProfile:active}:{})}});return subscribed;};
        if(state==='success')reply();else lateReply=reply;
      }else if(message.method==='thread/settings/update'){
        appendFileSync(file,JSON.stringify({type:'event_msg',payload:{type:'thread_settings_applied',thread_id:id,thread_settings:materialized}})+'\n','utf8');
        rpc.receive({id:message.id,result:{}});
      }else assert.fail('恢复核验不应发送输入：'+message.method);
    });};
    rpc=outcome.endsWith('未提交')?new CodexNativeRpc(send,()=>{wireOpen=false;},'test://cold-prepare',undefined,()=>{if(blocked)throw new BridgeError('rpc_backpressure','测试写队列已满');}):new RpcClient(send,()=>{wireOpen=false;});
    t.after(()=>rpc.close());
    const request=rpc.request.bind(rpc);
    t.mock.method(rpc,'request',(method:string,params?:unknown,options?:Parameters<typeof rpc.request>[2])=>{
      if(method==='thread/resume'){if(outcome==='封存未提交')(rpc as CodexNativeRpc).seal();if(outcome==='背压未提交')blocked=true;}
      return request(method,params,method==='thread/resume'?{...options,timeout:20}:options);
    });
    return{rpc,sent,late:()=>lateReply()};
  };
  const acquire=(host:CodexAdapter,rpc:RpcClient)=>(host as any).acquireMigrationRoot(rpc,runtime,peer,endpoint,(stage?:'prepare')=>assert.equal(stage,'prepare'));
  const proof=(host:CodexAdapter)=>t.mock.method(host as any,'closeResumeTransport',async(rpc:RpcClient,onClosed:()=>void)=>{rpc.close();onClosed();return true;});
  if(outcome.endsWith('未提交')){
    const first=client('success');await assert.rejects(acquire(adapter,first.rpc),{code:outcome==='封存未提交'?'handoff_sealed':'rpc_backpressure',uncertain:false,phase:'prepare'});
    assert.deepEqual(first.sent,['thread/loaded/list']);assert.equal(runtimeFor(home,{id:runtime.id})!.value.coldResumeUnconfirmed,undefined);assert.equal(first.rpc.closed,false);return;
  }
  if(outcome!=='无关闭证据')proof(adapter);
  const first=client('timeout');
  await assert.rejects(acquire(adapter,first.rpc),{code:'timeout'});
  assert.equal(first.rpc.closed,true);assert.equal(first.late(),false);
  assert.deepEqual(first.sent,['thread/loaded/list','thread/resume']);
  const pending=()=>runtimeFor(home,{id:runtime.id})!.value.coldResumeUnconfirmed;
  assert.equal(pending()?.attempts,1);assert.equal(pending()?.transportClosed,outcome==='无关闭证据'?undefined:true);
  assert.equal(pending()?.broker?.pid,process.pid);assert.ok(pending()?.broker?.startedAt);assert.ok(pending()?.connectionId);
  const restarted=new CodexAdapter(DEFAULT_CONFIG,home);t.after(()=>restarted.close());
  if(outcome==='无关闭证据'){
    const fresh=client('timeout');await assert.rejects(acquire(restarted,fresh.rpc),{code:'owned_subscription_waiting'});assert.deepEqual(fresh.sent,[]);return;
  }
  proof(restarted);
  const loaded=client('loaded');await assert.rejects(acquire(restarted,loaded.rpc),{code:'owned_subscription_waiting'});
  assert.deepEqual(loaded.sent,['thread/loaded/list']);assert.equal(pending()?.attempts,1);
  const success=outcome.endsWith('重试成功'),second=client(success?'success':'timeout');
  if(success){
    const restored=await acquire(restarted,second.rpc);
    assert.deepEqual(second.sent,['thread/loaded/list','thread/resume','thread/settings/update']);assert.equal(pending(),undefined);
    assert.deepEqual(restored.settings.collaborationMode,materialized.collaboration_mode);
    assert.deepEqual(restored.settings.permissionProfile,settings.permission_profile);
    if(named){assert.equal(restored.live.activePermissionProfile.id,active!.id);assert.ok(restored.livePermissionConfig['permissions.'+active!.id]);}
  }else{
    await assert.rejects(acquire(restarted,second.rpc),{code:'owned_subscription_waiting'});
    assert.deepEqual(second.sent,['thread/loaded/list','thread/resume']);assert.equal(pending()?.attempts,2);assert.equal(second.late(),false);
    const fresh=client('timeout');await assert.rejects(acquire(adapter,fresh.rpc),{code:'owned_subscription_waiting'});assert.deepEqual(fresh.sent,[]);
  }
});

test('同批握手完成时重新核对各自的运行时代次，慢握手只影响自己的阻挡',async t=>{
  const {broker,store,codex}=fixture(t),home=broker.home;
  const ports=broker as unknown as {identities:CodexIdentities;checkCodexIdentities():Promise<void>};
  const rows=['changed','ready','slow'].map(name=>{
    const c=store.register(registration('claude','c-'+name)),input=registration('codex',name,{state:'ready'});
    input.endpoint.address='unix://'+name;
    const peer=store.register(input);
    store.pair(c.id,peer.id);
    const x=store.updatePeer(peer.id,{owner:'nxbridge'}),endpoint=store.endpoint(x.id)!;
    const runtime={id:randomUUID(),peerId:x.id,owner:managedMarker(home),kind:'owned' as const,state:'ready' as const,
      endpoint:endpoint.address,pid:process.pid,procStart:'原代次',createdAt:Date.now()};
    saveManagedRuntime(home,runtime);
    const probe=ports.identities.begin(x,endpoint)!;
    ports.identities.hold(probe,'codex_identity_conflict','等待真实连接');
    ports.identities.finish(probe);
    return{runtime,held:()=>!!store.setting('codexIdentity:'+x.id)};
  });
  let resume!:()=>void;
  const wait=new Promise<void>(resolve=>{resume=resolve;});
  const connect=codex.connect.bind(codex);
  codex.connect=async address=>{
    if(address==='unix://slow')await wait;
    else if(address==='unix://changed')queueMicrotask(()=>saveManagedRuntime(home,{...rows[0]!.runtime,procStart:'新代次'}));
    return connect(address);
  };
  const checking=ports.checkCodexIdentities();
  await new Promise<void>(resolve=>setImmediate(resolve));
  try{assert.deepEqual(rows.map(row=>row.held()),[true,false,true]);}
  finally{resume();await checking;}
  assert.deepEqual(rows.map(row=>row.held()),[true,false,false]);
});


async function pumpAndSettle(broker:Broker){
  await broker.pump();
  await (broker as unknown as {runtimeHealth:{waitForIdle():Promise<void>}}).runtimeHealth.waitForIdle();
}

function registerMigration(store:Store,peer:Peer,old:Endpoint){
  const next={...old,address:'unix://migrated',epoch:'migrated',runtimeId:randomUUID(),procStart:'next',pid:process.pid};
  store.adopt(peer.id,registration('codex',peer.sessionId!,{state:'ready',endpoint:next}));
  return{endpoint:next.address,oldPid:1,pid:next.pid,procStart:next.procStart,runtimeId:next.runtimeId,resumed:{}};
}

function reservedIdentity(t:TestContext,room:boolean){
  const {broker,store,c,x,codex}=fixture(t),pair=store.pair(c.id,x.id),file=path.join(broker.home,'history.jsonl');
  if(room){
    store.rooms.join(pair.id,store.register(registration('claude','extra')).id);
    Object.assign(broker.adapters,{agy:new AgyAdapter(broker.home,{},async()=>assert.fail('此夹具不启动原生后台'))});
    broker.installRoomSupport();
  }
  const peer=store.updatePeer(x.id,{owner:'nxbridge'}),member=store.cooperationFor(x.id)!;
  const endpoint={...store.endpoint(x.id)!,nativeSession:{transcriptPath:file}};
  store.saveEndpoint(endpoint);
  saveManagedRuntime(broker.home,{id:randomUUID(),peerId:x.id,sessionId:peer.sessionId!,owner:managedMarker(broker.home),
    kind:'owned',state:'ready',endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:Date.now()});
  codex.connect=async()=>{throw new BridgeError('codex_identity_conflict','原身份冲突');};
  const check=async()=>{
    await (broker as unknown as {checkCodexIdentities():Promise<void>}).checkCodexIdentities();
    assert.deepEqual(store.faults.status(),[]);assert.deepEqual(codex.delivered,[]);assert.deepEqual(codex.woken,[]);
  };
  const issue=()=>(broker as unknown as {identities:CodexIdentities}).identities.issue(peer.id);
  return{broker,store,peer,member,codex,endpoint,file,check,issue};
}

for(const mode of ['配对','房间','没有轮次编号','轮次未结束','预约已更换','目标仍未结算'] as const)
test('身份迁移独立核实旧唤醒，不借用其他轮次或替代预约 '+mode,async t=>{
  const room=mode==='房间',{broker,store,peer,member,codex,endpoint,check,issue}=reservedIdentity(t,room);
  const scope=codexWakeScope(peer,endpoint,member),key=(room?'roomCodexWake:':'codexWake:')+peer.id;
  const wake={scope,anchor:'wake',attempts:3,at:1,exhausted:true,...(mode==='没有轮次编号'?{}:{turnId:'turn'})};
  const initial=room?{scope,items:[wake]}:wake,replaced={...wake,at:2};
  store.setSetting(key,initial);
  if(mode==='目标仍未结算')broker.deliveryHealth.enqueue(member.id,peer.id,{id:wake.anchor,kind:'old',tier:3,state:'pending',message:'待提交'});
  let stopped=false,prepared=false;
  Object.assign(codex,{restart:async(target:Peer,old:Endpoint,guard:(stage?:'prepare')=>void,options:CodexRestartOptions)=>{
    guard('prepare');prepared=true;
    assert.throws(()=>guard(),{code:'delivery_unsettled'});
    await options.verifyDelivery!({id:'x',cwd:target.cwd,turns:[{id:'turn',status:mode==='轮次未结束'?'inProgress':'interrupted'}]});
    if(mode==='预约已更换')store.setSetting(key,replaced);
    guard();stopped=true;return registerMigration(store,target,old);
  }});
  await check();
  assert.equal(prepared,!['没有轮次编号','目标仍未结算'].includes(mode));
  assert.equal(stopped,mode==='配对'||room);
  if(stopped){
    const completed={...wake,completed:true};
    assert.deepEqual(store.setting(key),room?{scope,items:[completed]}:completed);
  }else{
    assert.deepEqual(store.setting(key),mode==='预约已更换'?replaced:initial);
    assert.match(issue()!.human_message,/新消息提醒/);
  }
});

for(const inactive of [false,true])test('身份迁移等待已让出公共预约的子任务唤醒回执'+(inactive?'（停用端点的原生轮次）':'（活动端点的队列提交）'),async t=>{
  const {broker,store,peer,member,codex,endpoint}=reservedIdentity(t,false);
  const scope=codexWakeScope(peer,endpoint,member),id=randomUUID(),turnId='child-turn';

  store.setSetting('subagentCompletions:'+peer.id,{scope,seen:[],pending:[],unclosed:[inactive?{id,turnId}:{id}]});
  if(inactive){
    store.deactivate(peer.id);
    store.updatePeer(peer.id,{state:'offline'});
  }else store.setSetting('codexWake:'+peer.id,{scope,anchor:'batch',attempts:2,at:1,children:true,notSubmitted:true,completed:true});
  const source=store.endpoints(peer.id).find(item=>item.epoch===endpoint.epoch)!;
  const conflict=new BridgeError('codex_identity_conflict','原身份冲突');
  const migrate=()=>broker['identityFailure'](store.peer(peer.id),source,conflict,member);
  let stops=0;
  Object.assign(codex,{restart:async(target:Peer,old:Endpoint,guard:(stage?:'prepare')=>void,options:CodexRestartOptions)=>{
    guard('prepare');
    await options.verifyDelivery!({id:target.sessionId!,cwd:target.cwd,turns:[]});
    guard();stops++;
    return registerMigration(store,target,old);
  }});
  const ledger=broker.subagentCompletions;
  ledger.completedWake(peer,scope,'other-turn');
  await assert.rejects(migrate,error=>error===conflict);
  assert.equal(stops,0);
  assert.ok(identityHold(store,peer,source,member));
  if(!inactive)ledger.started(peer,true,id,turnId);
  ledger.completedWake(peer,scope,turnId);
  await migrate();
  assert.equal(stops,1);
  assert.equal(store.endpoint(peer.id)?.epoch,'migrated');
});

for(const mode of ['续跑','停放续跑','配对通知','房间通知','另一轮未采样','另一调用','同一基准轮次','错会话','错开始线程','错结束线程','尚未续跑','手动续接'] as const)
test('身份迁移只按原调用的回执和后续采样结算直投预约 '+mode,async t=>{
  const room=mode==='房间通知',notice=mode.endsWith('通知');
  const {broker,store,peer,member,codex,endpoint,file,check,issue}=reservedIdentity(t,room);
  const health=broker.deliveryHealth,at=Date.now()-1000,id=randomUUID(),key='codexDirect:'+peer.id;
  const scope=JSON.stringify([directMemberScope(member),JSON.stringify([peer.sessionId,endpoint.epoch])]);
  const token=room?{id:randomUUID(),anchor:id}:undefined,callId='nxbridge-'+(token?'room-'+token.id:id);
  let noticeAttempt:string|undefined;
  if(notice){
    health.enqueue(member.id,peer.id,{id,kind:'old',tier:3,state:'pending',message:'原通知'});
    noticeAttempt=health.prepare(member.id,peer.id,id)!.attemptId;
    if(token)saveRoomBatch(store,{membershipId:member.membershipId!,sessionId:'x',epoch:endpoint.epoch,
      transport:'codex',noticeAttempts:{[id]:noticeAttempt!}},token,[],[id]);
  }
  const value=notice?{scope,attempts:[{id,notice:true,noticeAttempt,roomReceipt:token,callId,at}]}:
    {scope,attempts:[],continuation:{anchor:callId,sources:[{id}],baseline:mode==='同一基准轮次'?'next':'before',
      ...(mode==='尚未续跑'||mode==='手动续接'?{attempts:0,at:0}:mode==='停放续跑'?{at,attempts:3,uncertain:false,parkedUncertain:true}:{at,attempts:1,uncertain:true})}};
  store.setSetting(key,value);
  const original=store.setting(key);
  const call_id=mode==='另一调用'?callId+'.2':callId;
  const output=JSON.stringify(notice?{notices:[{notice_id:id}],room_receipt:token}:{messages:[{message_id:id}]});
  const row=(n:number,payload:object,type='response_item',sampled?:number)=>({timestamp:new Date(at+n).toISOString(),type,payload,
    metadata:{history_sequence:n,sampled_through_sequence:sampled}});
  writeFileSync(file,[row(0,{id:mode==='错会话'?'other':'x'},'session_meta'),
    row(1,{type:'function_call',name:'receive_messages',namespace:'nxbridge',call_id}),
    row(2,{type:'function_call_output',call_id,id:'out',output}),
    row(3,{type:'task_started',turn_id:'next',thread_id:mode==='错开始线程'?'other':'x'},'event_msg'),
    row(4,{type:'reasoning'},'response_item',mode==='另一轮未采样'||mode==='尚未续跑'?1:2),
    row(5,{type:'task_complete',turn_id:'next',thread_id:mode==='错结束线程'?'other':'x'},'event_msg')].map(value=>JSON.stringify(value)+'\n').join(''),'utf8');
  let stopped=false;
  Object.assign(codex,{restart:async(target:Peer,old:Endpoint,guard:()=>void)=>{
    guard();stopped=true;return registerMigration(store,target,old);
  }});
  await check();
  assert.equal(stopped,notice||mode==='续跑'||mode==='停放续跑'||mode==='手动续接');
  if(stopped){
    assert.deepEqual(store.setting(key),{scope,attempts:[]});
    if(notice)assert.equal(health.noticeState(member.id,peer.id,id),'submitted');
  }else{
    assert.deepEqual(store.setting(key),original);
    assert.equal(issue()!.retrying,undefined);
    assert.match(issue()!.human_message,/继续工作的请求/);assert.match(issue()!.model_message,/continuation/);
    if(mode==='尚未续跑'){
      assert.match(issue()!.human_message,/接着处理/);assert.doesNotMatch(issue()!.human_message,/accept-unconfirmed/);
    }
  }
});

for(const state of ['runtimeQueued','unknown','sending','held','partial','wrong-session'] as const)test('身份迁移只凭同一会话的原生证据保留未知，不重投旧消息：'+state,async t=>{
  const f=fixture(t),home=f.broker.home,pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!,history=path.join(home,'history.jsonl');
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  saveManagedRuntime(home,{id:randomUUID(),peerId:f.x.id,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,pid:process.pid,procStart:(await processIdentity(process.pid)).startedAt,createdAt:Date.now()});
  writeFileSync(history,JSON.stringify({type:'session_meta',payload:{id:'x'}})+'\n'+(state==='partial'?'{':''),'utf8');
  const oldState=state==='partial'||state==='wrong-session'?'runtimeQueued':state;
  const stranded=f.store.accept(pair,f.c,'旧任务已由另一请求处理，不能重发','stranded');f.store.claim(stranded.id);if(oldState!=='sending')f.store.transition(stranded.id,oldState);
  const fresh=f.store.accept(pair,f.c,'新的未提交消息只投递一次','fresh');let prepared=false,migrated=false;
  f.codex.attachFailure=new BridgeError('codex_identity_conflict','旧身份');f.codex.connect=async()=>{if(!migrated)throw new BridgeError('codex_identity_conflict','旧身份');return{request:async()=>({})};};
  (f.codex as any).restart=async(peer:Peer,old:Endpoint,guard:(stage?:'prepare')=>void,options:any)=>{
    guard('prepare');prepared=true;
    assert.throws(()=>guard(),{code:'delivery_unsettled'},'完整历史核验前仍不能授权停止');
    await options.verifyDelivery({id:state==='wrong-session'?'other':'x',path:history,turns:[]});guard();migrated=true;f.codex.attachFailure=undefined;
    return registerMigration(f.store,peer,old);
  };
  await pumpAndSettle(f.broker);
  const allowed=state==='unknown'||state==='runtimeQueued';assert.equal(prepared,true);assert.equal(migrated,allowed);assert.equal(f.store.message(stranded.id).state,allowed?'unknown':oldState);assert.equal(f.store.message(stranded.id).attempts,1);
  assert.equal(f.codex.delivered.some(m=>m.id===stranded.id),false);assert.equal(f.store.message(fresh.id).state,allowed?'contextObserved':'accepted');assert.equal(f.codex.created.length,0);
  if(allowed)assert.equal(f.codex.delivered.filter(m=>m.id===fresh.id).length,1);
  if(state==='runtimeQueued'){
    const {evidence}=f.store.message(stranded.id);
    assert.match(evidence??'',/队列已核验为空.*保留为未知.*不自动重发/);
    assert.doesNotMatch(evidence??'',/历史.*均无/);
  }
});

for(const afterStop of [false,true])test('身份迁移核验后的重试不得继承旧停机证明，原运行时已停止='+afterStop,async t=>{
  const f=fixture(t),{store,broker,x,c,codex}=f,home=broker.home,pair=store.pair(c.id,x.id),endpoint=store.endpoint(x.id)!;
  store.updatePeer(x.id,{owner:'nxbridge'});
  saveManagedRuntime(home,{id:randomUUID(),peerId:x.id,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,
    pid:process.pid,procStart:(await processIdentity(process.pid)).startedAt,createdAt:Date.now()});
  const history=path.join(home,'history.jsonl'),message=store.accept(pair,c,'核验后重试','replace');
  writeFileSync(history,JSON.stringify({type:'session_meta',payload:{id:'x'}})+'\n','utf8');
  store.claim(message.id);store.transition(message.id,'unknown');
  store.accept(pair,c,'触发托管连接核验','trigger');
  let verified=false,stopped=false;
  codex.attachFailure=new BridgeError('codex_identity_conflict','旧身份');
  codex.connect=async()=>{throw codex.attachFailure;};
  (codex as any).restart=async(peer:Peer,old:Endpoint,guard:()=>void,options:any)=>{
    await options.verifyDelivery({id:'x',path:history,turns:[]});
    guard();verified=true;
    if(afterStop)stopped=true;
    await broker.dispatch('retry',{message_id:message.id});
    assert.ok(store.claim(message.id));
    store.transition(message.id,'runtimeQueued','新领取独立进入原生队列');
    if(!afterStop){guard();stopped=true;}
    return registerMigration(store,peer,old);
  };
  await pumpAndSettle(broker);
  assert.ok(verified);assert.equal(stopped,afterStop);
  const current=store.rooms.deliveryFor(message.id,x.id)!;
  assert.equal(current.attempts,2);
  assert.equal(current.state,'runtimeQueued');
  assert.equal(store.setting('roomLegacyDelivery:'+message.id),undefined);
});

for(const polluted of [false,true])for(const legacy of [false,true])test('托管原生调用在 broker 重启后恢复同代次路由，不把后台误建为前台'+(polluted?'（已有错误 embedded 记录）':'')+(legacy?'（旧 MCP 无类型）':''),async t=>{
  const f=fixture(t),home=f.broker.home,pair=f.store.pair(f.c.id,f.x.id),identity=await processIdentity(process.pid),endpoint={...f.store.endpoint(f.x.id)!,procStart:identity.startedAt};
  f.store.saveEndpoint(endpoint);f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline',launchFailure:{at:Date.now(),message:'旧错误归属'}});f.store.deactivate(f.x.id);
  saveManagedRuntime(home,{id:randomUUID(),peerId:f.x.id,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,pid:process.pid,procStart:identity.startedAt,createdAt:Date.now()});
  const ingress={mode:'embedded' as const,address:'',epoch:'native-ingress',pid:process.pid,procStart:identity.startedAt,processKind:'app-server' as const,codexPermission:{sandbox:'danger-full-access',approval:'bypass' as const}};
  if(polluted)f.store.saveEndpoint({...ingress,peerId:f.x.id,seenAt:Date.now(),active:true});
  const message=f.store.accept(pair,f.c,'保持原配对和消息账本','ingress');
  const result=await f.broker.dispatch('mcp.register',registration('codex','x',{endpoint:{...ingress,...(legacy?{processKind:undefined}:{})}})) as Peer;
  assert.equal(result.id,f.x.id);assert.equal(result.launchFailure,undefined);assert.equal(result.state,'unknown');assert.equal(result.permission,'bypass');
  assert.equal(f.store.endpoint(f.x.id)?.mode,'app-server');assert.equal(f.store.endpoint(f.x.id)?.address,endpoint.address);assert.equal(f.store.bindings.current(f.x.id),undefined);
  assert.equal(f.store.endpoints(f.x.id).some(e=>e.active&&e.mode==='embedded'),false);assert.equal(f.store.pairFor(f.x.id)?.id,pair.id);assert.equal(f.store.peers().filter(p=>p.sessionId==='x').length,1);
  assert.equal(f.store.message(message.id).attempts,0);assert.equal(f.codex.created.length,0);assert.equal(f.codex.ensured,0);
});

for(const phase of ['startup','maintenance','disabled'] as const)test('没有原生调用的托管成员也能恢复旧路由并继续已接受消息：'+phase,async t=>{
  const f=fixture(t),home=f.broker.home,pair=f.store.pair(f.c.id,f.x.id),identity=await processIdentity(process.pid),endpoint={...f.store.endpoint(f.x.id)!,procStart:identity.startedAt};
  f.store.saveEndpoint({...endpoint,active:false});f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline',enabled:phase!=='disabled',launchFailure:{at:Date.now(),message:'旧错误归属'}});
  f.store.saveEndpoint({peerId:f.x.id,mode:'embedded',address:'',epoch:'old-ingress',pid:process.pid,procStart:identity.startedAt,processKind:'app-server',seenAt:Date.now(),active:true});
  saveManagedRuntime(home,{id:randomUUID(),peerId:f.x.id,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,pid:process.pid,procStart:identity.startedAt,createdAt:Date.now()});
  const message=f.store.accept(pair,f.c,'空闲时恢复，不要求目标调用 MCP','idle-recovery'),before=f.store.endpoints(f.x.id);
  if(phase==='startup')await f.broker.start();
  await pumpAndSettle(f.broker);
  if(phase==='disabled'){assert.deepEqual(f.store.endpoints(f.x.id),before);assert.equal(f.store.message(message.id).state,'accepted');assert.equal(f.store.message(message.id).attempts,0);}
  else{assert.equal(f.store.endpoint(f.x.id)?.mode,'app-server');assert.equal(f.store.peer(f.x.id).launchFailure,undefined);assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.codex.delivered.filter(m=>m.id===message.id).length,1);}
  assert.equal(f.store.pairFor(f.x.id)?.id,pair.id);assert.equal(f.codex.created.length,0);assert.equal(f.codex.ensured,0);
});

for(const inactive of [false,true])test('旧专用身份冲突先保持消息，忙碌不停止，原生空闲后自动恢复原 ID 再投递'+(inactive?'（升级时观察端点已停用）':''),async t=>{
  const f=fixture(t),home=f.broker.home,pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'busy'});
  saveManagedRuntime(home,{id:randomUUID(),peerId:f.x.id,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,pid:process.pid,procStart:(await processIdentity(process.pid)).startedAt,createdAt:Date.now()});
  if(inactive){f.store.deactivate(f.x.id);f.store.updatePeer(f.x.id,{state:'offline'});}
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let migrated=false,restarts=0,busy=true;
  f.codex.attachFailure=new BridgeError('codex_identity_conflict','旧身份');
  f.codex.connect=async()=>{if(!migrated)throw new BridgeError('codex_identity_conflict','旧身份');return{request:async()=>({})};};
  (f.codex as any).restart=async(peer:Peer,old:Endpoint,guard:()=>void,options:any)=>{
    restarts++;guard();assert.equal(options.identityMigration,true);assert.equal(options.requesterSession,'c');
    if(busy)throw new BridgeError('session_busy','原生轮次仍忙碌');
    migrated=true;f.codex.attachFailure=undefined;return registerMigration(f.store,peer,old);
  };
  const message=f.store.accept(pair,f.c,'升级期间只保留原消息','migration');
  await pumpAndSettle(f.broker);assert.equal(restarts,1);assert.equal(f.codex.injected.length,0);assert.equal(f.store.message(message.id).attempts,0);assert.equal(f.store.message(message.id).state,'accepted');
  assert.equal(f.store.peer(f.x.id).launchFailure,undefined,'等待原生空闲是身份迁移保持状态，不是后台启动失败');
  assert.match((f.broker.status() as any).capabilities.identityIssues[0].message,/仍忙碌/);
  busy=false;t.mock.timers.tick(30001);f.store.updatePeer(f.x.id,{state:'offline'});
  await pumpAndSettle(f.broker);
  assert.equal(restarts,2);assert.equal(f.store.peer(f.x.id).sessionId,'x');assert.equal(f.codex.created.length,0);
  assert.equal(f.codex.delivered.filter(m=>m.id===message.id).length,1);assert.equal(f.store.message(message.id).attempts,1);
  assert.deepEqual((f.broker.status() as any).capabilities.identityIssues,[]);
});

for(const mode of ['remote','user','unproven','shared'] as const)test('身份冲突 '+mode+' 端点保持消息并显示原因，绝不重启或降级投递',async t=>{
  const f=fixture(t),home=f.broker.home,pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  f.store.updatePeer(f.x.id,{owner:mode==='user'?'user':'nxbridge'});
  if(mode==='remote')f.store.saveEndpoint({...endpoint,address:'wss://remote.example'});
  if(mode==='shared'){
    saveManagedRuntime(home,{id:randomUUID(),peerId:f.x.id,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:endpoint.address,pid:process.pid,procStart:(await processIdentity(process.pid)).startedAt,createdAt:Date.now()});
    f.store.register(registration('codex','other',{endpoint:{...endpoint,epoch:'other'}}));
  }
  let handshakes=0;
  f.codex.connect=async()=>{handshakes++;throw new BridgeError('codex_identity_conflict','旧 originator 不可改写');};
  (f.codex as any).restart=async()=>assert.fail('不能停止非独占已证明归属的宿主');
  const message=f.store.accept(pair,f.c,'保留直到安全重载','hold');await f.broker.pump();
  assert.equal(f.store.message(message.id).state,'accepted');assert.equal(f.store.message(message.id).attempts,0);assert.equal(f.codex.injected.length,0);assert.equal(f.codex.woken.length,0);
  const status=await f.broker.dispatch('status',{actor:{host:'claude',sessionId:'c',callId:'status'},model_view:true}) as any;
  const held=identityHold(f.store,f.store.peer(f.x.id))!;
  assert.equal(held.code,'codex_identity_conflict');assert.match(held.message,/^投递已暂停：.+/);
  const issue=status.integrationIssues.find((row:any)=>row.code==='codex_identity_conflict'&&row.peerId===f.x.id);
  assert.equal(issue.retrying,true);assert.equal(issue.message,undefined);
  assert.equal(status.problems.some((row:any)=>row.code===issue.code),false);

  const before=handshakes;
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  await f.broker['checkCodexIdentities']();assert.equal(handshakes,before);
  t.mock.timers.tick(30000);await f.broker['checkCodexIdentities']();
  assert.equal(handshakes,before+1);
  assert.equal(identityHold(f.store,f.store.peer(f.x.id))?.since,held.since);
  assert.equal(f.store.message(message.id).attempts,0);assert.equal(f.codex.injected.length+f.codex.woken.length,0);
});

test('真实 WebSocket 远程端点固定旧 originator 时只握手，不发业务 RPC，模型状态明确暂停原因',async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
  const address='ws://127.0.0.1:'+(server.address() as {port:number}).port,methods:string[]=[];
  server.on('connection',socket=>socket.on('message',raw=>{
    const message=JSON.parse(raw.toString());methods.push(message.method);
    if(message.id!==undefined)socket.send(JSON.stringify({id:message.id,result:{userAgent:'nxbridge/0.166.0 (test; test) test (codex-tui; 0.166.0)'}}));
  }));
  const home=temporary(t),store=new Store(':memory:'),codex=new CodexAdapter(DEFAULT_CONFIG,home),broker=new Broker(store,DEFAULT_CONFIG,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();for(const socket of server.clients)socket.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const c=store.register(registration('claude','remote-source')),x=store.register(registration('codex','remote-target',{endpoint:{mode:'app-server',address,epoch:address,pid:null,procStart:null}})),pair=store.pair(c.id,x.id),message=store.accept(pair,c,'远程不能重启时保留','remote-real');
  store.updatePeer(x.id,{owner:'nxbridge'});await broker.pump();
  assert.equal(store.message(message.id).state,'accepted');assert.equal(store.message(message.id).attempts,0);
  assert.deepEqual(methods,['initialize','initialized','initialize']);
  const status=async()=>await broker.dispatch('status',{actor:{host:'claude',sessionId:c.sessionId,callId:'status'},model_view:true}) as any;
  const result=await status(),code='codex_identity_conflict';
  const issue=result.integrationIssues.find((row:any)=>row.code===code&&row.peerId===x.id);
  assert.equal(issue.retrying,true);assert.equal(issue.message,undefined);
  assert.equal(result.problems.some((row:any)=>row.code===code),false);
  const views=()=>[formatGlobalStatus(broker.status()),formatStatus(broker.status({host:'claude',sessionId:c.sessionId!,callId:'status'}))];
  for(const view of views())assert.doesNotMatch(view,/投递已暂停|还没确认 Codex/);
  const later=issue.since+300000;
  t.mock.method(Date,'now',()=>later);
  for(const view of views())assert.equal(view.match(/还没确认 Codex/g)?.length,1,view);
  const problems=(await status()).problems.filter((row:any)=>row.code===code&&row.member_id===x.id);
  assert.equal(problems.length,1);assert.equal(problems[0].owner,'auto');
  assert.match(problems[0].en,/Codex session not verified.*Messages held until automatic verification succeeds/);
  assert.deepEqual(methods,['initialize','initialized','initialize']);
});
