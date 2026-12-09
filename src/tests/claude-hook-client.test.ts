import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createHmac,randomBytes} from 'node:crypto';
import {mkdirSync,writeFileSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {readOnlyNodeFixture,temporaryDirectory} from './support/temporary.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {Store} from '../storage/store.js';
import {Broker} from '../broker/coordinator.js';
import {listenBroker} from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import {processIdentity,type ProcessIdentity} from '../process/process.js';
import {claudePosixHookHost} from '../hosts/claude/identity.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {BridgeError} from '../shared/errors.js';
import {openModReadReceipt} from '../integration/mod/mod-read-receipt.js';
import type {ModReadTransport} from '../integration/mod/mod-read-server.js';
import {CLAUDE_MOD_END_METHOD,CLAUDE_SESSION_END_METHOD} from '../integration/hooks/hook-client.js';
import {CLAUDE_END_FAILURE} from '../integration/hooks/hook-output.js';

test('POSIX 结束钩子识别未登记的内层 Node 版 Claude，不越到已有租约的外层',async()=>{
  const row=(pid:number,name:string):ProcessIdentity=>({pid,name,parentPid:pid-1,startedAt:String(pid)});
  const hook=row(4,'node'),bridge=row(3,'node'),inner=row(2,'node'),outer=row(1,'claude');
  const ancestors=async()=>[hook,bridge,inner,outer],read:number[]=[];
  const args=async(native:ProcessIdentity)=>{
    read.push(native.pid);
    return native===bridge?['node','/plugins/bridge.cjs','hook','--host','claude']:
      ['node','/npm/node_modules/@anthropic-ai/claude-code/cli.js','--resume','shared-session'];
  };
  assert.equal(await claudePosixHookHost(hook.pid,1000,ancestors,args),inner);
  assert.deepEqual(read,[bridge.pid,inner.pid]);
  await assert.rejects(claudePosixHookHost(hook.pid,1000,ancestors,async native=>native===bridge?args(native):['node','/unknown/entry.js']),
    {code:'process_identity_unknown'});
});

test('Claude 薄 hook 逐次核验官方父会话；旧版可回退，身份冲突及未知结果不重放',{timeout:60000},async t=>{
  const inherited=Object.fromEntries(['NXBRIDGE_MANAGED_PEER','NXBRIDGE_OWNED_LAUNCH'].map(key=>[key,process.env[key]]));
  t.after(()=>{for(const [key,value] of Object.entries(inherited)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});

  process.env.NXBRIDGE_MANAGED_PEER='0b25357d-dfc4-4d4f-ac9f-7151d659d22e';process.env.NXBRIDGE_OWNED_LAUNCH='claude:e9157d0e-cf67-4e05-9813-df0986cd97a8';
  const temporary=temporaryDirectory(),root=temporary.directory,home=path.join(root,'bridge'),configHome=path.join(root,'claude'),binary=path.join(root,'bin',process.platform==='win32'?'claude.exe':'claude');
  await ensureHome(home);mkdirSync(path.join(configHome,'sessions'),{recursive:true});mkdirSync(path.dirname(binary));readOnlyNodeFixture(binary);
  const store=new Store(':memory:'),broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never'},{codex:new FakeAdapter(),claude:new FakeAdapter()} as any,home);
  let unavailable:string|undefined,uncertain=false,forgeHook=false,legacyEnd=false,slowModQuit=false;const calls:string[]=[];
  const server=await listenBroker(home,async(method,params:any)=>{
    calls.push(method);
    if(method==='hook.client.claude'){
      if(unavailable)throw new BridgeError(unavailable,'尚未执行 hook');
      if(uncertain)throw new BridgeError('timeout','已提交的结果未知');
      if(forgeHook){const identity=await processIdentity(params.hook_pid);writeFileSync(path.join(configHome,'sessions',params.hook_pid+'.json'),JSON.stringify({sessionId:'claude-thin',cwd:root,procStart:identity.procStart??identity.startedAt,procStartFt:identity.procStartFt}),'utf8');}
    }
    if(method===CLAUDE_SESSION_END_METHOD){
      if(unavailable)throw new BridgeError(unavailable,'结束通知尚未提交');
      if(legacyEnd){
        const {session_id,reason,hook_pid,config_home,started_at}=params;
        const result=await broker.dispatch('hook.client.claude',{hook_pid,config_home,started_at,cwd:root,elapsed_ms:0,
          input:{hook_event_name:'SessionEnd',session_id,reason}}) as {output:unknown};
        return result.output;
      }
    }
    if(method===CLAUDE_MOD_END_METHOD&&slowModQuit)await delay(1150);
    return broker.dispatch(method,params);
  });
  const hookArgs=JSON.stringify([path.join(PACKAGE_ROOT,'publish/hook-entry.mjs'),'hook','--host','claude']);
  const modArgs=JSON.stringify([path.join(PACKAGE_ROOT,'publish/mod-entry.mjs'),'mod','-']);
  const script="process.title='claude';const{spawn}=require('node:child_process');process.on('message',({testEnv,testMod,...input})=>{const child=spawn(process.execPath,testMod?"+modArgs+":"+hookArgs+",{env:{...process.env,...testEnv},windowsHide:true,stdio:['pipe','pipe','pipe']});let out='',err='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);child.on('close',code=>process.send({code,out,err}));child.stdin.end(JSON.stringify(input));});process.send('ready');";
  const parent=spawn(binary,['-e',script],{env:{...process.env,NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:configHome,CLAUDE_CODE_MESSAGING_SOCKET:'unix://'+path.join(root,'inbox.sock'),NXBRIDGE_HOOK_STARTED_AT:'',NXBRIDGE_MANAGED_PEER:'',NXBRIDGE_OWNED_LAUNCH:''},windowsHide:true,stdio:['ignore','ignore','ignore','ipc']}),ended=once(parent,'exit');
  t.after(async()=>{await server.close();await broker.stop();if(parent.exitCode===null&&parent.signalCode===null)parent.kill();await ended;store.close();await temporary.cleanup();});await once(parent,'message');
  const native=await processIdentity(parent.pid!),official=path.join(configHome,'sessions',parent.pid+'.json'),record={sessionId:'claude-thin',cwd:root,procStart:native.procStart??native.startedAt,procStartFt:native.procStartFt};
  const save=(value:unknown)=>writeFileSync(official,JSON.stringify(value),'utf8');save(record);
  const invoke=async(event='SessionStart',extra:Record<string,unknown>={},code=0)=>{
    calls.length=0;const began=performance.now(),ready=once(parent,'message');parent.send({hook_event_name:event,session_id:'claude-thin',cwd:root,source:'startup',transcript_path:path.join(root,'claude-thin.jsonl'),...extra});const result=(await ready)[0];assert.equal(result.code,code,result.err);return{...result,elapsedMs:performance.now()-began,result:result.out?JSON.parse(result.out):undefined,calls:[...calls]};
  };
  const first=await invoke();assert.equal(first.err,'');assert.deepEqual(first.calls,['hook.client.claude']);
  const peer=store.find('claude','claude-thin')!;assert.ok(peer);assert.equal(peer.owner,'user');assert.equal(store.bindings.current(peer.id)?.pid,parent.pid);assert.equal(store.endpoint(peer.id)?.configHome,configHome);
  const wrong=await invoke('SessionStart',{session_id:'forged-session'});assert.match(wrong.err,/会话已经切换/);assert.equal(store.find('claude','forged-session'),undefined);assert.deepEqual(wrong.calls,['hook.client.claude']);
  save({...record,procStart:'0',procStartFt:'0'});const stale=await invoke();assert.match(stale.err,/进程代次不符/);assert.deepEqual(stale.calls,['hook.client.claude']);save(record);
  unlinkSync(official);forgeHook=true;const forged=await invoke();assert.match(forged.err,/无法从官方会话登记核验/);assert.deepEqual(forged.calls,['hook.client.claude']);forgeHook=false;save(record);
  for(const code of ['unknown_method','process_identity_unknown','native_identity_unavailable']){
    unavailable=code;const old=await invoke();assert.equal(old.err,'',code);assert.deepEqual(old.calls,['hook.client.claude','ping','register'],code);
  }unavailable=undefined;
  for(const config_home of ['relative-config',...(process.platform==='win32'?['\\\\server\\share']:[])])await assert.rejects(broker.dispatch('hook.client.claude',{hook_pid:parent.pid,config_home,cwd:root,started_at:Date.now(),elapsed_ms:0,input:{hook_event_name:'SessionStart',session_id:'claude-thin'}}),{code:'hook_identity_unavailable'});
  uncertain=true;const unknown=await invoke();assert.match(unknown.err,/结果未知/);assert.deepEqual(unknown.calls,['hook.client.claude']);uncertain=false;

  const admitted=(broker as any).dispatchAdmitted.bind(broker);t.mock.method(broker as any,'dispatchAdmitted',async(method:string,params:any)=>{const result=await admitted(method,params);if(method==='register')throw new BridgeError('starting','登记后出现同名错误');return result;});
  const committed=await invoke();assert.match(committed.err,/登记后出现/);assert.deepEqual(committed.calls,['hook.client.claude']);t.mock.restoreAll();

  unlinkSync(official);
  const original=store.bindings.current(peer.id)!;
  legacyEnd=true;
  const end=await invoke('SessionEnd',{reason:'clear',testEnv:{CLAUDE_CODE_MESSAGING_SOCKET:''}});
  legacyEnd=false;
  assert.equal(end.err,'');assert.deepEqual(end.calls,[CLAUDE_SESSION_END_METHOD]);assert.deepEqual(end.result,{ended:true});
  const endedBinding=store.bindings.current(peer.id)!;
  assert.equal(endedBinding.transitioning,true);assert.equal(endedBinding.transitionReason,'reset');
  const modEnd={testMod:true,operation:'context-end',sessionId:'claude-thin',reason:'reset',binding:{key:original.key,epoch:original.epoch}};
  const duplicate=await invoke('SessionEnd',modEnd);
  assert.deepEqual(duplicate.calls,[CLAUDE_MOD_END_METHOD]);assert.deepEqual(duplicate.result.value,{ended:false});
  assert.deepEqual(store.bindings.current(peer.id),endedBinding);

  const reusedPid=store.bindings.activate({...original,procStart:'replacement-generation'},peer.id,'claude-thin','switch');
  assert.deepEqual((await invoke('SessionEnd',{reason:'clear'})).result,{ended:false});
  assert.deepEqual(store.bindings.current(peer.id),reusedPid);
  const replacement=store.bindings.activate(original,peer.id,'claude-thin','switch');
  const staleEnd=await invoke('SessionEnd',{testEnv:{NXBRIDGE_HOOK_STARTED_AT:String(replacement.activatedAt!-100)}});
  assert.deepEqual(staleEnd.result,{ended:false});
  assert.deepEqual((await invoke('SessionEnd',modEnd)).result.value,{ended:false});
  assert.deepEqual(store.bindings.current(peer.id),replacement);

  const offlineHome=path.join(root,'no-coordinator');
  const quitTimes:number[]=[];
  for(const reason of ['prompt_input_exit','logout']){
    const quit=await invoke('SessionEnd',{reason,testEnv:{NXBRIDGE_HOME:offlineHome}});
    quitTimes.push(quit.elapsedMs);
    assert.deepEqual(quit.result,{ended:false});assert.deepEqual(quit.calls,[]);assert.equal(quit.err,'');
  }
  const unknownOffline=await invoke('SessionEnd',{reason:'other',testEnv:{NXBRIDGE_HOME:offlineHome}},1);
  assert.equal(unknownOffline.err.trim(),CLAUDE_END_FAILURE);assert.deepEqual(unknownOffline.calls,[]);

  const brokenLookup=t.mock.method(store.bindings,'get',()=>{throw new BridgeError('fixture_error','结束租约暂不可查');});
  assert.deepEqual((await invoke('SessionEnd',{reason:'other'})).result,{ended:false});
  assert.equal((await invoke('SessionEnd',{reason:'resume'},1)).err.trim(),CLAUDE_END_FAILURE);
  brokenLookup.mock.restore();
  t.mock.method(store,'endBoundContext',()=>{throw new BridgeError('timeout','隔离夹具：结束写入失败');});
  const unknownQuit=await invoke('SessionEnd',{reason:'other'});
  assert.deepEqual(unknownQuit.calls,[CLAUDE_SESSION_END_METHOD]);
  assert.deepEqual(unknownQuit.result,{ended:false});assert.equal(unknownQuit.err,'');
  const clearFailure=await invoke('SessionEnd',{reason:'clear'},1);
  assert.equal(clearFailure.err.trim(),CLAUDE_END_FAILURE);
  save(record);
  const unknownActive=await invoke('SessionEnd',{reason:'other'},1);
  assert.equal(unknownActive.err.trim(),CLAUDE_END_FAILURE);
  unlinkSync(official);t.mock.restoreAll();

  unavailable='unknown_method';
  const oldBroker=await invoke('SessionEnd',{reason:'resume'},1);
  assert.equal(oldBroker.err.trim(),CLAUDE_END_FAILURE);assert.deepEqual(oldBroker.calls,[CLAUDE_SESSION_END_METHOD]);assert.equal(oldBroker.out,'');
  assert.deepEqual(store.bindings.current(peer.id),replacement);
  unavailable=undefined;
  const logicalEnd=await invoke('SessionEnd',{reason:'resume'});
  assert.deepEqual(logicalEnd.result,{ended:true});assert.equal(store.bindings.current(peer.id)?.transitionReason,'switch');
  save({...record,sessionId:'claude-resumed'});const resumed=await invoke('SessionStart',{session_id:'claude-resumed',source:'resume'});assert.equal(resumed.err,'');
  const resumedPeer=store.find('claude','claude-resumed')!;assert.ok(resumedPeer);assert.equal(store.bindings.current(resumedPeer.id)?.pid,parent.pid);assert.equal(store.bindings.current(resumedPeer.id)?.transitioning,false);
  const binding=store.bindings.current(resumedPeer.id)!,actor={host:'claude' as const,sessionId:resumedPeer.sessionId!,callId:'write-probe',binding:{key:binding.key,epoch:binding.epoch}};
  const credential=await openModReadReceipt(home,configHome,{pid:parent.pid!,native,record:{...record,sessionId:resumedPeer.sessionId!}});
  const transport=await broker.dispatch('mod.read.open',{actor,credential}) as ModReadTransport;assert.ok(transport.write);
  const write=async(token:ModReadTransport,input:unknown)=>{
    const nonce=randomBytes(32).toString('hex'),post=(value:unknown)=>{const body=JSON.stringify(value);return fetch(transport.write!.url,{method:'POST',headers:{'Content-Type':'application/json','X-Nxbridge-Id':token.id,Authorization:'HMAC '+createHmac('sha256',Buffer.from(token.secret,'hex')).update(body).digest('hex')},body});};
    const ready=await post({phase:'prepare',nonce,operation:'state',bytes:Buffer.byteLength(JSON.stringify(input))});if(ready.status!==200)return ready;
    const ticket=JSON.parse((await ready.json()).body).ticket;
    return post({phase:'commit',nonce,ticket,input});
  };
  const input={operation:'state',sessionId:resumedPeer.sessionId,binding:actor.binding,contextStart:false,inbox:store.endpoint(resumedPeer.id)!.address,state:'busy'};
  assert.equal((await write(transport,input)).status,401,'只读能力不能写入');
  const changed=await write(transport.write!,input);assert.equal(changed.status,200,await changed.text());assert.equal(store.peer(resumedPeer.id).state,'busy');
  save({...record,sessionId:resumedPeer.sessionId,procStart:'0',procStartFt:'0'});
  assert.equal((await write(transport.write!,{...input,state:'ready'})).status,409,'身份拒绝发生于业务准入之前');assert.equal(store.peer(resumedPeer.id).state,'busy');

  unlinkSync(official);slowModQuit=true;
  const modQuit=await invoke('SessionEnd',{...modEnd,reason:'prompt_input_exit',sessionId:resumedPeer.sessionId,binding:actor.binding});
  assert.deepEqual(modQuit.calls,[CLAUDE_MOD_END_METHOD]);assert.deepEqual(modQuit.result.value,{ended:true});
  assert.equal(store.bindings.current(resumedPeer.id)?.transitioning,true);
  t.diagnostic(JSON.stringify({sessionEndCommandTiming:{clearMs:end.elapsedMs,normalQuitMs:quitTimes,modQuitWith1150msDelay:modQuit.elapsedMs,nativeClassicDeadlineMs:1500}}));
});
