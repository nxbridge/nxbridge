import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createHmac,randomBytes} from 'node:crypto';
import {mkdirSync,writeFileSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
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
import {claudeRegistration} from '../hosts/claude/identity.js';
import type {ModReadTransport} from '../integration/mod/mod-read-server.js';
import {CLAUDE_MOD_END_METHOD,CLAUDE_SESSION_END_METHOD} from '../integration/hooks/hook-client.js';
import {CLAUDE_END_FAILURE} from '../integration/hooks/hook-output.js';
import {MOD_REVISION} from '../mod-revision.js';
import type {RegisterInput} from '../types.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';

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

test('POSIX 结束钩子拒绝在截止时间才返回的祖先身份和命令行',async t=>{
  const hook:ProcessIdentity={pid:3,parentPid:2,name:'node',startedAt:'3'};
  const claude:ProcessIdentity={pid:2,parentPid:1,name:'claude',startedAt:'2'};
  let now=100;
  t.mock.method(performance,'now',()=>now);
  await assert.rejects(claudePosixHookHost(hook.pid,25,async()=>{
    now+=25;
    return[hook,claude];
  }),{code:'timeout'});
  now=100;
  await assert.rejects(claudePosixHookHost(hook.pid,25,async()=>{
    now+=5;
    return[hook,{...claude,name:'node'}];
  },async(_native,budget)=>{
    assert.equal(budget,20);
    now+=budget;
    return['node','/bin/claude'];
  }),{code:'timeout'});
});

test('Claude 薄 hook 逐次核验官方父会话；旧版可回退，身份冲突及未知结果不重放',{timeout:60000},async t=>{
  const inherited=Object.fromEntries(['NXBRIDGE_MANAGED_PEER','NXBRIDGE_OWNED_LAUNCH'].map(key=>[key,process.env[key]]));
  t.after(()=>{for(const [key,value] of Object.entries(inherited)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});

  process.env.NXBRIDGE_MANAGED_PEER='0b25357d-dfc4-4d4f-ac9f-7151d659d22e';process.env.NXBRIDGE_OWNED_LAUNCH='claude:e9157d0e-cf67-4e05-9813-df0986cd97a8';
  const temporary=temporaryDirectory(),root=temporary.directory,home=path.join(root,'bridge'),configHome=path.join(root,'claude'),binary=path.join(root,'bin',process.platform==='win32'?'claude.exe':'claude');
  await ensureHome(home);mkdirSync(path.join(configHome,'sessions'),{recursive:true});mkdirSync(path.dirname(binary));readOnlyNodeFixture(binary);
  const database=path.join(root,'ledger.db');
  const boot=()=>{const store=new Store(database);return{store,broker:new Broker(store,{...DEFAULT_CONFIG,implicit:'never'},{codex:new FakeAdapter(),claude:new FakeAdapter()} as any,home)};};
  let {store,broker}=boot();
  let unavailable:string|undefined,uncertain=false,forgeHook=false,legacyEnd=false,slowModQuit=false;const calls:string[]=[];
  let observeRegistration:((input:RegisterInput)=>void)|undefined;
  const server=await listenBroker(home,async(method,params:any)=>{
    calls.push(method);
    if(method==='register')observeRegistration?.(params);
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
  const invoke=async(event='SessionStart',extra:Record<string,unknown>={},code:number|null=0)=>{
    calls.length=0;const began=performance.now(),ready=once(parent,'message');parent.send({hook_event_name:event,session_id:'claude-thin',cwd:root,source:'startup',transcript_path:path.join(root,'claude-thin.jsonl'),...extra});const result=(await ready)[0];if(code!==null)assert.equal(result.code,code,result.err);return{...result,elapsedMs:performance.now()-began,result:result.out?JSON.parse(result.out):undefined,calls:[...calls]};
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
  save({...record,sessionId:resumedPeer.sessionId});
  const startSame=()=>invoke('SessionStart',{session_id:resumedPeer.sessionId,source:'resume'});
  await startSame();
  const begun=Date.now(),classic=await invoke('SessionEnd',{session_id:resumedPeer.sessionId,reason:'resume'});
  assert.deepEqual(classic.calls,[CLAUDE_SESSION_END_METHOD]);assert.deepEqual(classic.result,{ended:true});
  const proof=await invoke('SessionStart',{testMod:true,operation:'control-open',sessionId:resumedPeer.sessionId,mod_revision:MOD_REVISION});
  assert.equal(proof.result.composer,true);
  const check=()=>({session_id:resumedPeer.sessionId,credential:proof.result.credential,binding:actor.binding,boundary_started_at:begun,completed_at:Date.now()});
  assert.deepEqual(await broker.dispatch('mod.context-recovery.check',check()),{},'没有经典后继启动时不恢复已结束的上下文');
  const restarted=await startSame();assert.deepEqual(restarted.calls,['hook.client.claude']);
  assert.equal(store.bindings.current(resumedPeer.id)?.transitioning,false);
  assert.equal(store.bindings.current(resumedPeer.id)?.epoch,binding.epoch);
  await broker.dispatch('peer.state',{actor,state:'ready'});
  const req=check();
  assert.deepEqual(await broker.dispatch('mod.context-recovery.check',{...req,binding:{...actor.binding,epoch:'other'}}),{});
  assert.deepEqual(await broker.dispatch('mod.context-recovery.check',{...req,session_id:'different'}),{});
  await broker.dispatch('peer.state',{actor,state:'needsHuman'});
  assert.deepEqual(await broker.dispatch('mod.context-recovery.check',req),{});
  await broker.dispatch('peer.state',{actor,state:'ready'});
  save({...record,sessionId:resumedPeer.sessionId,procStart:'0',procStartFt:'0'});
  await assert.rejects(broker.dispatch('mod.context-recovery.check',req),{code:'mod_read_unavailable'});
  save({...record,sessionId:resumedPeer.sessionId});
  const ready=store.bindings.current(resumedPeer.id)!;
  assert.deepEqual(await broker.dispatch('mod.context-recovery.check',{...req,completed_at:ready.contextEndAt}),{});
  const verified={binding:actor.binding,boundary:{floorAt:ready.contextEndAt,endedAt:ready.contextEndAt,startedAt:ready.lifecycleBoundaryAt,completedAt:req.completed_at}};
  assert.deepEqual(await broker.dispatch('mod.context-recovery.check',req),verified);
  assert.deepEqual(store.bindings.current(resumedPeer.id),ready);
  assert.equal(store.setting('modReload:'+resumedPeer.id),undefined,'核验不记作重载或登记尝试');
  await broker.stop();store.close();({store,broker}=boot());
  assert.deepEqual(await broker.dispatch('mod.context-recovery.check',req),verified);

  const replacedSid='claude-replaced-without-end';save({...record,sessionId:replacedSid});
  await invoke('SessionStart',{session_id:replacedSid,source:'resume'});
  const replaced=store.bindings.current(resumedPeer.id)!;
  assert.notEqual(replaced.epoch,binding.epoch);assert.equal(replaced.contextEndAt,undefined);
  const other=await invoke('SessionStart',{testMod:true,operation:'control-open',sessionId:replacedSid,mod_revision:MOD_REVISION});
  const replay={sessionId:replacedSid,contextStart:true,boundary_started_at:begun,inbox:input.inbox,state:'ready'};
  const late=await invoke('SessionStart',{testMod:true,operation:'state',...replay});assert.equal(late.err,'');
  assert.deepEqual(await broker.dispatch('mod.context-recovery.check',{...req,session_id:replacedSid,
    credential:other.result.credential,binding:{key:replaced.key,epoch:replaced.epoch},completed_at:Date.now()}),{});

  const control=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);
  broker.adapters.agy=new AgyAdapter(home,{},async()=>{throw new Error('隔离夹具不启动 AGY');});
  broker.installRoomSupport();
  control.setModVersion('0.1.2',MOD_REVISION);
  let liveSid=replacedSid;
  const $={session:{id:async()=>liveSid,cwd:async()=>root},env:{get:async()=>input.inbox},plugin:{root},fs:{read:async()=>JSON.stringify({home})},agent:{list:async()=>[]},process:{run:async(_args:unknown,{stdin}:{stdin:string})=>{
    const result=await invoke('SessionStart',{testMod:true,...JSON.parse(stdin)},null);
    return{exitCode:result.code,stdout:result.out,stderr:result.err};
  }}};
  const earlierCaptures=new Map<string,number>();
  const rotations=[
    {sid:'claude-new-classic-first',end:'before',returning:false},
    {sid:'claude-new-before-end',end:'between',returning:false},
    {sid:'claude-new-mod-first',end:'mod-first',returning:false},
    {sid:'claude-new-after-start',end:'after',returning:false},
    {sid:'claude-new-no-end',end:'never',returning:false},
    {sid:'claude-new-classic-first',end:'before',returning:true},
    {sid:'claude-new-before-end',end:'between',returning:true},
    {sid:'claude-new-after-start',end:'after',returning:true},
    {sid:'claude-new-no-end',end:'never',returning:true},
  ] as const;
  for(const step of rotations){
    const from=liveSid;
    liveSid=step.sid;
    await control.captureContext($);
    const classicEnd=async(expected:boolean)=>{
      const checked=await invoke('SessionEnd',{session_id:from,reason:'resume'});
      assert.deepEqual(checked.calls,[CLAUDE_SESSION_END_METHOD]);assert.deepEqual(checked.result,{ended:expected});
    };
    if(step.end==='before')await classicEnd(true);
    save({...record,sessionId:liveSid});
    const attempts:number[]=[];observeRegistration=value=>{if(value.sessionId===liveSid&&value.boundaryStartedAt!==undefined)attempts.push(value.boundaryStartedAt);};

    if(step.end==='between'){
      await classicEnd(true);
      const rejected=(copy:string)=>(error:any)=>error.code==='stale_context'&&error.user_text===copy&&error.recoverable===undefined;
      await assert.rejects(control.call($,'status'),rejected('Claude 正在切换会话，nxbridge 稍后会自动接上新会话。'));
      if(!step.returning)await assert.rejects(control.call($,'status'),{
        model_message:'Claude is switching sessions; nxbridge is waiting for the native start. This call did not run. Resend it after the switch completes if still needed.',
      });
      assert.equal(store.bindings.current(peer.id)?.sessionId,from,'跨会话拒绝不得换掉当前租约');
      if(step.returning){

        const ended=store.bindings.current(peer.id)!.contextEndAt!;
        const clock=t.mock.method(Date,'now',()=>ended+120_000);
        try{

          const withoutCredential=await invoke('SessionStart',{testMod:true,operation:'status',mod_revision:MOD_REVISION,sessionId:liveSid,inbox:input.inbox,contextStart:true,boundary_started_at:attempts[0]},1);
          assert.equal(JSON.parse(withoutCredential.err.trim().split(/\r?\n/).at(-1)!).user_text,
            'nxbridge 暂时无法确认本窗口当前的会话，本窗口的 nxbridge 收发先暂停，消息保留原状态。如果一直这样，请在 Claude 空闲时关闭这个窗口，再用 claude --resume 选回当前会话。');
          await assert.rejects(control.call($,'status'),rejected(`nxbridge 无法确认这次会话切换，不能自动恢复本窗口的连接。请在 Claude 空闲时关闭这个窗口，再运行 claude --resume ${liveSid} 接着当前会话。`));
          assert.equal(store.bindings.current(peer.id)?.contextEndAt,ended);
          store.updatePeer(peer.id,{owner:'nxbridge'});
          try{
            const managedUnverified=await invoke('SessionStart',{testMod:true,operation:'status',mod_revision:MOD_REVISION,sessionId:liveSid,inbox:input.inbox,contextStart:true,boundary_started_at:attempts[0]},1);
            const detail=JSON.parse(managedUnverified.err.trim().split(/\r?\n/).at(-1)!);
            assert.match(detail.user_text,/^nxbridge 无法确认后台 Claude「.+」的当前会话，消息保留原状态。目前无法自动恢复。$/);
            assert.equal(detail.recoverable,undefined);
            assert.equal(store.setting('claudeContextHold:'+peer.id),undefined);
            await assert.rejects(control.call($,'status'),(error:any)=>error.code==='stale_context'&&error.recoverable===undefined&&
              error.user_text?.includes('无法确认后台 Claude')&&error.user_text?.includes(from));
            const status=broker.status() as {peers:{id:string;claude_context_hold?:{zh:string}}[]};
            assert.match(status.peers.find(candidate=>candidate.id===peer.id)?.claude_context_hold?.zh??'',/目前无法自动恢复/);
          }finally{store.updatePeer(peer.id,{owner:'user'});}
        }finally{clock.mock.restore();}
      }
    }
    if(step.end==='mod-first')await classicEnd(true);
    const previous=store.bindings.current(peer.id)!;
    if(step.end==='mod-first'){

      liveSid=from;await control.captureContext($);
      liveSid=step.sid;await control.captureContext($);
      await control.call($,'status');
      assert.equal(store.bindings.current(peer.id)?.sessionId,liveSid);
      assert.notEqual(store.bindings.current(peer.id)?.epoch,previous.epoch);
      assert.equal((await control.captureContext($)).contextStart,false);
    }
    const afterMod=store.bindings.current(peer.id)!;
    const classic=await invoke('SessionStart',{session_id:liveSid,source:'resume'});
    assert.deepEqual(classic.calls,['hook.client.claude']);
    const successor=store.bindings.current(peer.id)!;
    assert.equal(successor.sessionId,liveSid);assert.notEqual(successor.epoch,previous.epoch);assert.equal(successor.transitioning,false);
    if(step.returning&&step.end==='between')assert.equal(store.setting('claudeContextHold:'+peer.id),null);
    if(step.end==='mod-first')assert.equal(successor.epoch,afterMod.epoch);
    if(step.end==='after'){
      await classicEnd(false);
      assert.deepEqual(store.bindings.current(peer.id),successor,'已离开的会话迟到结束不能改写当前租约');
    }
    const mustRecover=step.returning&&(step.end==='before'||step.end==='between');
    if(mustRecover){
      await assert.rejects(control.call($,'status'),{code:'stale_context',
        user_text:'nxbridge 正在恢复本窗口的连接。Claude 正常结束一轮且窗口空闲后会自动恢复，消息保留原状态。',
        model_message:'This call did not run. nxbridge reconnects automatically after this turn ends; resend it then if still needed.',
        recoverable:true,uncertain:false});
      const expected={key:successor.key,epoch:successor.epoch};
      const endpoint=store.endpoint(peer.id)!;
      assert.equal(endpoint.active,true);assert.equal(endpoint.bindingEpoch,expected.epoch);
      const restored=await control.recoverContextRegistration($,await control.captureContext($),Date.now(),()=>true);
      assert.deepEqual(restored?.context.binding,expected,`切回已知会话后应可自动登记（${step.end}）`);
      assert.equal((await control.captureContext($)).contextStart,false);
      assert.equal(restored?.refusedCalls,false,'状态拒绝不会生成模型的重发提示');
      assert.equal(store.endpoint(peer.id)?.bindingEpoch,expected.epoch);
      assert.equal(successor.contextEndAt,previous.contextEndAt);
    }else{
      await control.call($,'status');
      assert.equal((await control.captureContext($)).contextStart,false);
      if(!step.returning)earlierCaptures.set(liveSid,attempts.at(-1)!);
    }
    if(step.end==='before'||step.end==='between')assert.ok(attempts[0]!<previous.contextEndAt!);
    const distinct=[...new Set(attempts)];
    assert.equal(distinct.length,mustRecover?2:1,'自动重试沿用真实 Mod 捕获时间，只让新的登记拥有新时间');
    if(step.returning){
      const old=await invoke('SessionStart',{testMod:true,operation:'state',sessionId:liveSid,contextStart:true,inbox:input.inbox,state:'busy',boundary_started_at:earlierCaptures.get(liveSid)},1);
      assert.match(old.err,/stale_context/,'首个会话代次的旧请求仍拒绝');
    }
    observeRegistration=undefined;
  }

  const recorded=store.bindings.current(peer.id)!,{contextStartFloorAt:_floor,contextEndAt:_end,contextRecoveryStartedAt:_start,...legacy}=recorded;
  const legacyBoundary=Date.now();store.bindings.save({...legacy,lifecycleBoundaryAt:legacyBoundary});
  const staleRegistration={...claudeRegistration({pid:parent.pid!,record:{...record,sessionId:liveSid}},input.inbox,true,{configHome}),
    endpoint:{...store.endpoint(peer.id)!,modRevision:MOD_REVISION},contextStart:true,boundaryStartedAt:legacyBoundary-1,mod_operation:'status'};
  await assert.rejects(broker.dispatch('register',staleRegistration),{code:'stale_context',
    user_text:`nxbridge 无法确认这次会话切换，不能自动恢复本窗口的连接。请在 Claude 空闲时关闭这个窗口，再运行 claude --resume ${liveSid} 接着当前会话。`});
  const generic=(error:any)=>error.code==='stale_context'&&error.recoverable===undefined&&
    error.user_text==='nxbridge 暂时无法确认本窗口当前的会话，本窗口的 nxbridge 收发先暂停，消息保留原状态。如果一直这样，请在 Claude 空闲时关闭这个窗口，再用 claude --resume 选回当前会话。'&&
    error.model_message?.endsWith('reopen the session with claude --resume.');
  await assert.rejects(broker.dispatch('register',{...staleRegistration,sessionId:'unverified-other'}),generic);
  await assert.rejects(broker.dispatch('register',{...staleRegistration,expectedBinding:{key:recorded.key,epoch:'obsolete'}}),generic);

  save({...record,sessionId:'unverified-other'});
  try{await assert.rejects(broker.dispatch('register',staleRegistration),generic);}
  finally{save({...record,sessionId:liveSid});}
  assert.equal(store.setting('claudeContextHold:'+peer.id),null);
  observeRegistration=undefined;
  await broker.dispatch('pair',{claude:peer.id,codex:(await broker.dispatch('register',{host:'codex',sessionId:'resume-recovery-codex',cwd:root,kind:'root',
    endpoint:{mode:'embedded',address:'',epoch:'resume-recovery-codex',pid:null,procStart:null}}) as {id:string}).id});
  parent.kill();await ended;
  const replacementParent=spawn(binary,['-e',script],{env:{...process.env,NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:configHome,CLAUDE_CODE_MESSAGING_SOCKET:input.inbox,
    NXBRIDGE_HOOK_STARTED_AT:'',NXBRIDGE_MANAGED_PEER:'',NXBRIDGE_OWNED_LAUNCH:''},windowsHide:true,stdio:['ignore','ignore','ignore','ipc']});
  const replacementEnded=once(replacementParent,'exit');
  try{
    await once(replacementParent,'message');
    const replacementNative=await processIdentity(replacementParent.pid!);
    writeFileSync(path.join(configHome,'sessions',replacementParent.pid+'.json'),JSON.stringify({...record,sessionId:liveSid,
      procStart:replacementNative.procStart??replacementNative.startedAt,procStartFt:replacementNative.procStartFt}),'utf8');
    const reply=once(replacementParent,'message');
    replacementParent.send({testMod:true,operation:'status',sessionId:liveSid,inbox:input.inbox,contextStart:true,boundary_started_at:Date.now()});
    const result=(await reply)[0];assert.equal(result.code,0,result.err);
    assert.equal(JSON.parse(result.out).value.self.id,peer.id);
    const resumedBinding=store.bindings.current(peer.id)!;
    assert.equal(resumedBinding.pid,replacementParent.pid);assert.equal(resumedBinding.sessionId,liveSid);
    assert.equal(resumedBinding.contextStartFloorAt,0);assert.notEqual(resumedBinding.epoch,recorded.epoch);
  }finally{if(replacementParent.exitCode===null&&replacementParent.signalCode===null)replacementParent.kill();await replacementEnded;}
  t.diagnostic(JSON.stringify({sessionEndCommandTiming:{clearMs:end.elapsedMs,normalQuitMs:quitTimes,modQuitWith1150msDelay:modQuit.elapsedMs,nativeClassicDeadlineMs:1500}}));
});
