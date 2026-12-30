import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as settle} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {modelTraces} from './support/model-traces.js';
import {harness} from './support/mod-harness.js';
import {Store} from '../storage/store.js';
import {registration} from './support/registration.js';
import {CooperationTips} from '../broker/delivery/cooperation-tips.js';

const hook=(module:string)=>import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks',module+'.js')).href);
const control=await hook('mod-control'),native=await hook('native-form'),notices=await hook('notices');
type Frame={session:number;bound:boolean;closing:boolean;startReason:string;endSession:number;holder:string;probe:string;
  quiet:boolean;clean:boolean;ready:boolean;calls:number;agents:number;stage:string;fenced:boolean;installed:number;
  autoTurn:number;rules:number;facts:number;queued:number;applied:number;pending:boolean;seen:number;baseline:boolean};
type Work={done:Promise<unknown>;release:()=>void};
type Pending<T>={promise:Promise<T>;resolve:(value:T)=>void;reject:(reason:Error)=>void};
function pending<T=unknown>():Pending<T>{
  let resolve!:(value:T)=>void,reject!:(reason:Error)=>void;
  const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
  return {promise,resolve,reject};
}
type Agent={id:string;kind:string;taskStatus:string};
const traces=modelTraces<Frame>('modCompact');
const action={kind:'reload_plugins',targetRevision:'new',attemptId:'offered',outcomes:true,leaseProtocol:1};
const offer={integrationAction:action,integrationReloadOutcome:{kind:'pending',targetRevision:'new'}};
const session=(n:number)=>'native-'+n;
const binding=(n:number)=>({key:'window',epoch:String(n)});
const stop=(session_id:string)=>({session_id,prompt_id:'prompt',stop_hook_active:false,background_tasks:[],session_crons:[]});
type Host=Awaited<ReturnType<typeof harness>>;
async function cleanTurn(h:Host,sessionId:string){
  await h.run('classic.Stop',stop(sessionId));
  await h.run('turn.complete',{turnId:'root'});
}
async function pause(fn:(wait:Promise<void>)=>Promise<unknown>){
  const gate=pending<void>(),done=fn(gate.promise);
  await settle();
  return {done,release:gate.resolve};
}
async function finish(task?:Work){
  if(task){task.release();await task.done;}
}



for(const [name,frames] of traces.filter(([,run])=>!run.some(frame=>frame.state.stage)))
test('Mod 原生会话和重载轨迹 '+name,async()=>{
  const h=await harness(),calls:Work[]=[],agents:string[]=[],ends:Work[]=[],stale:Work[]=[];
  let oldCall:Work|undefined,oldAgent:string|undefined,form:Work|undefined;
  let active=session(1),epoch=1,endSession=0;
  h.session(active);
  await h.run('session.start',{});
  let owner=control.currentContext(),endSource=owner;
  h.response('register',(input:any)=>({context:{sessionId:input.sessionId,binding:binding(epoch)},value:{registered:true}}));
  let probe:Pending<Agent[]>|undefined,response:Pending<unknown>|undefined,permit:Pending<unknown>|undefined;
  let tick:Promise<void>|undefined,reserved=false,runs=0;
  h.$.agent.list=()=>{assert.equal(probe,undefined);probe=pending<Agent[]>();return probe.promise;};
  h.response('reload-attempt',({update}:any)=>{
    if(update.kind==='reserve'){
      assert.equal(update.lease_protocol,1);
      assert.equal(response,undefined);response=pending();return response.promise;
    }
    if(update.kind==='invoke'){
      assert.equal(update.lease_id,'ticket');assert.ok(reserved);
      assert.equal(permit,undefined);permit=pending();return permit.promise;
    }
    return {recorded:true};
  });
  h.response('reload-plugins',()=>{runs++;return{text:'Reloaded: 1 plugin'};});
  const releaseGrant=()=>{
    assert.ok(response);response.resolve({recorded:true,leaseId:'ticket',expiresAt:Date.now()+120000});response=undefined;
  };
  for(const {event,state} of frames){
    if(event==='nativeB'||event==='nativeA'){
      epoch++;active=session(event==='nativeB'?2:1);h.session(active);
    }else if(event==='capture'){
      owner=await control.captureContext(h.$);
      assert.equal(owner.sessionId,active);assert.equal(owner.contextReason??'',state.startReason);
      assert.equal(owner.nativeHealth,undefined);assert.equal(notices.hasHeld(),false);assert.equal(native.nativeFormOpen(),false);
      stale.push(...calls.splice(0));agents.length=0;
    }else if(event==='bind'){
      await h.snapshot('register');
      const last=h.calls.at(-1);
      assert.equal(last.mod_diagnostics,undefined);assert.equal(last.mod_read_diagnostics,undefined);
      assert.equal(owner.binding.epoch,String(epoch));
    }else if(event==='registerFailed'){
      h.error('register',{code:'disconnected'});await assert.rejects(h.snapshot('register'));h.error('register',undefined);
    }else if(event==='endEntry')endSource=owner;
    else if(/^clear|^resume/.test(event)){
      const reason=event.startsWith('clear')?'clear':'resume';
      if(endSource!==owner){
        assert.equal(control.markContextEnd(h.$,endSource,reason),undefined);
      }else{
        const count=h.calls.filter(c=>c.operation==='context-end').length;
        const work=await pause(async wait=>{
          h.response('context-end',async(input:any)=>{await wait;endSession=Number(input.sessionId.slice(-1));return{};});
          await h.run('session.end',{reason,...(event.endsWith('A')?{sessionId:session(1)}:{})});
        });
        const sent=h.calls.filter(c=>c.operation==='context-end');
        if(state.closing){
          assert.equal(sent.length,count+1);assert.equal(sent.at(-1).sessionId,owner.sessionId);
          assert.equal(sent.at(-1).reason,reason==='clear'?'reset':'switch');
          ends.push(work);stale.push(...calls.splice(0));agents.length=0;
          assert.equal(native.nativeFormOpen(),false);assert.equal(notices.hasHeld(),false);
        }else{assert.equal(sent.length,count);await finish(work);}
      }
    }else if(event==='endReturn')await finish(ends.shift());
    else if(event==='turn')await h.run('turn.start',{turnId:'root'});
    else if(event==='complete')await cleanTurn(h,active);
    else if(event==='agent'){
      const id='agent-'+agents.length;agents.push(id);
      await h.run('turn.start',{agentId:id,turnId:id});
    }else if(event==='agentReturn'||event==='agentExit'){
      const id=event==='agentExit'?oldAgent:agents[0];
      if(id){await h.run('turn.complete',{turnId:id,agentId:id});if(agents.includes(id))agents.splice(agents.indexOf(id),1);}
    }else if(event==='call'){
      calls.push(await pause(wait=>h.run('tool.call',{tool:'Read',tool_use_id:'tool-'+calls.length},async()=>{await wait;return{result:'done'};})));
    }else if(event==='toolReturn')await finish(calls.shift());
    else if(event==='callbackExit'){
      await finish(oldCall);if(oldCall&&calls.includes(oldCall))calls.splice(calls.indexOf(oldCall),1);
    }else if(event==='pauseCallback'){
      oldCall=calls.at(-1);oldAgent=agents.at(-1);
    }else if(event==='form'){
      form=await pause(async wait=>{
        h.nativeResult(async()=>{await wait;return{result:{answers:{问题:'答复'}}};});
        await native.nativeForm(h.$,[{question:'问题',header:'选择'}]);
      });
      assert.ok(native.nativeFormOpen());
    }else if(event==='closeForm')await finish(form);
    else if(event==='notice'){
      h.response('monitor',{notices:[{id:'notice',wake:false,message:'旧上下文'}]});await h.tick('monitor');
      assert.ok(notices.hasHeld());
    }else if(event==='failure'||event==='callbackWrite'){
      control.noteReceiptFailure('observe',{code:'old'},3,endSource);
      control.noteReadFailure('status',{code:'old'},endSource);
      if(event==='callbackWrite'){
        await h.snapshot('register');
        assert.equal(h.calls.at(-1).mod_diagnostics,undefined);assert.equal(h.calls.at(-1).mod_read_diagnostics,undefined);
      }
    }else if(event==='probeStart'){
      h.response('status',offer);
      if(response&&reserved)releaseGrant();
      await settle();
      if(!probe)tick=h.tick('status');
      await settle();assert.equal(!!probe,state.probe==='checking',event);
    }else if(['probeClear','probeBusy','probeError'].includes(event)){
      const current=probe;probe=undefined;
      if(event==='probeError')current?.reject(Error('代理读取失败'));
      else current?.resolve(event==='probeBusy'?[{id:'busy',kind:'local_agent',taskStatus:'running'}]:[]);
      await settle();
      if(state.probe==='clear')assert.ok(reserved?permit:response);
      else{assert.equal(permit,undefined);assert.equal(response,undefined);}
    }else if(event==='reserve'){
      assert.equal(!!response,state.holder==='reserved');
      reserved=!!response;
    }else if(event==='invoke'){
      if(state.holder==='command'){
        assert.ok(permit);permit.resolve({recorded:true});permit=undefined;
        await tick;
      }else assert.equal(permit,undefined);
    }else assert.equal(event,'init');
    assert.equal(endSession,state.endSession,event);
    assert.equal(runs,state.holder==='command'?1:0,event);
    assert.equal(calls.length,state.calls,event);assert.equal(agents.length,state.agents,event);
    if(state.clean)assert.equal(notices.hasHeld(),false,event);
  }

  if(response)response.resolve({recorded:false});
  await tick;
  for(const work of [...stale,...calls,...ends,form])await finish(work);
});

type Marker={id:string;at:number};
type Receipt={phase:'enter'|'finish';compact_id:string;compaction?:Marker};
type Clock={baselinePending?:boolean;pendingBand?:number;seenBands:number[];compaction?:string};
const latest=(items:Marker[])=>items.at(-1);


for(const [name,frames] of traces.filter(([,run])=>run.some(frame=>frame.state.stage)))
test('Mod 根压缩轨迹 '+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const store=new Store(':memory:');t.after(()=>store.close());
  const peer=store.register(registration('claude',session(1))),coop=new CooperationTips(store);
  const disk=new Map<string,unknown>(),markers:Marker[]=[],returned=new Map<string,Receipt>();
  let h!:Host,epoch=1,active=session(1),live=true,fence='',holder='',offerReload=false;
  let admission:Pending<boolean>|undefined,body!:Pending<unknown>,facts!:Pending<unknown>,verify!:Pending<void>;
  let running!:Promise<any>,auxiliary:Work|undefined,controller!:AbortController,retired=false;
  let firstGrant:Pending<unknown>|undefined,claim:Promise<void>|undefined;
  let installed=0,rows=0,accept:string|undefined,ack=false;
  const nativeRow={role:'assistant',text:'原生压缩',handle:'native'},usage={input_tokens:7};
  const original={messages:[nativeRow,{role:'user',text:'nxbridge recovery facts rev 1 old'}],usage};
  const returnedIds=()=>[...disk.keys()].filter(key=>key.startsWith('native-compact:'));
  const launch=async()=>{
    h=await harness({store:disk});h.session(active);
    h.response('session-model','claude-sonnet-4-6');
    h.response('context-start',{registered:true,compactProtocol:1});
    h.response('status',()=>{
      const awaiting=fence||[...returned.keys()].find(id=>disk.has('native-compact:'+id));
      return {compactProtocol:1,...(offerReload?offer:{}),...(awaiting?{integrationCompact:{compactId:awaiting}}:{})};
    });
    h.response('compact',async(input:Receipt)=>{
      if(input.phase==='enter'){
        admission=pending<boolean>();
        const granted=await admission.promise;
        if(granted)fence=input.compact_id;
        return {granted};
      }
      returned.set(input.compact_id,input);
      if(!live)throw Error('交接中');
      if(input.compact_id===fence)fence='';

      if(input.compaction&&!markers.some(m=>m.id===input.compact_id))markers.push(input.compaction);
      if(input.compaction&&input.compact_id===accept){
        coop.compacted(peer,input.compact_id,input.compaction.at);
        accept=undefined;
        if(!ack)throw Error('确认丢失');
        return{recorded:true};
      }
      return {recorded:!input.compaction};
    });
    h.response('reload-attempt',({update}:any)=>{
      if(update.kind==='reserve'){
        firstGrant=pending();return firstGrant.promise;
      }
      return{recorded:true};
    });
    h.response('recovery',()=>facts.promise);
    const sleep=h.$.clock.sleep;
    h.$.clock.sleep=(delay,options)=>delay<3000?Promise.resolve(undefined):sleep(delay,options);
    await h.run('session.start',{});
  };
  await launch();
  const attach=async()=>{
    h.response('register',{context:{sessionId:active,binding:binding(epoch)},value:{registered:true,compactProtocol:1}});
    await h.snapshot('register');
  };
  const run=async(kind:string)=>{
    body=pending();facts=pending();verify=pending();
    controller=new AbortController();
    running=h.run('session.compact',{trigger:kind,instructions:'保留调用方说明'},async(input:any)=>{
      assert.match(input.instructions,/^保留调用方说明\n\nnxbridge:/);
      return body.promise;
    },controller.signal);
    running.catch(()=>{});
    await settle();assert.ok(admission);
  };
  const drain=async(confirmed:boolean)=>{
    if(!live)return;
    const next=returnedIds().map(id=>disk.get(id) as {id:string;compaction?:Marker})
      .sort((a,b)=>(a.compaction?.at??0)-(b.compaction?.at??0))[0];
    accept=next?.id;ack=confirmed;
    await h.tick('status');
    assert.equal(accept,undefined);
  };
  for(const {event,state} of frames){
    t.mock.timers.tick(10);
    if(event==='bind')await attach();
    else if(event==='turn')await h.run('turn.start',{turnId:'root'});
    else if(event==='complete')await cleanTurn(h,active);
    else if(event==='manual'||event==='auto')await run(event);
    else if(event==='childCompact'||event==='precompute'){
      auxiliary=await pause(wait=>h.run('session.compact',event==='precompute'?{trigger:'precompute'}:{trigger:'auto',agentId:'child'},async()=>{await wait;return original;}));
    }else if(event==='auxReturn')await finish(auxiliary);
    else if(event==='enter'){
      assert.ok(admission);
      const request=admission;admission=undefined;
      request.resolve(!holder&&!fence&&live);await settle();
      if(state.stage==='entry')assert.ok(admission);
    }else if(event==='messages'){
      body.resolve(original);await settle();
      assert.equal(h.calls.at(-1).operation,'recovery');
    }else if(event==='facts'||event==='noFacts'){
      const id=h.$.session.id;
      h.$.session.id=async()=>{h.$.session.id=id;await verify.promise;return id();};
      facts.resolve(event==='facts'?{text:'nxbridge recovery facts rev 2 new'}:{});
      await settle();
    }else if(event==='install'){
      verify.resolve();const result=await running;
      assert.equal(result.messages[0],nativeRow);assert.equal(result.usage,usage);
      rows=result.messages.filter((row:any)=>row.text.endsWith('rev 2 new')).length;
      if(rows)assert.equal(result.messages.length,2);
      installed++;
      const after=await h.run('tool.call',{tool:'Read',tool_use_id:'after-compact'},async()=>({result:'done'}));
      assert.equal(!!after.context?.length,state.autoTurn!==0,'只有压缩开始时同一根轮能附上规则');
      assert.equal(h.calls.some(call=>call.operation==='tip-sync'),false);
    }else if(['abort','skip','invalid','throw'].includes(event)){
      if(event==='throw'){body.reject(Error('原生压缩失败'));await assert.rejects(running,/原生压缩失败/);}
      else{
        if(event==='abort')controller.abort();
        const result=event==='skip'?{skip:'宿主跳过'}:event==='invalid'?{}:original;
        body.resolve(result);assert.equal(await running,result);
      }
      assert.equal(h.calls.filter(call=>call.operation==='recovery').length,0);
    }else if(event==='drain'||event==='seal')live=false;
    else if(event==='restart'){
      live=true;
      if(fence&&returned.has(fence))fence='';
    }else if(event==='reload'){retired=!!fence&&!returned.has(fence);await launch();}
    else if(event==='rebind'){
      epoch++;control.currentContext().binding=binding(epoch);retired=!!fence;
    }else if(event==='retiredReturn'&&retired){
      body.resolve(original);facts.resolve({text:'nxbridge recovery facts rev 2 new'});verify.resolve();
      assert.equal(await running,original);retired=false;
    }else if(event==='clearImplicit'){retired=true;await h.run('session.end',{reason:'clear'});}
    else if(event==='nativeB'){active=session(2);h.session(active);}
    else if(event==='capture')await control.captureContext(h.$);
    else if(event==='deliver'||event==='background'){
      if(!holder&&!fence&&live)holder=event==='deliver'?'inbox':'background';
    }else if(event==='settle'){
      holder='';
      if(firstGrant){firstGrant.resolve({recorded:true,leaseId:'old',expiresAt:Date.now()+120000});await claim;}
    }else if(event==='probeStart'&&holder!=='reserved'){
      offerReload=true;claim=h.tick('status');await settle();
    }else if(event==='reserve'&&state.holder==='reserved'){
      assert.ok(firstGrant);holder='reserved';
    }else if(event==='invoke'&&state.holder==='command'){
      assert.ok(firstGrant);firstGrant.resolve({recorded:true,leaseId:'current',expiresAt:Date.now()+120000});await claim;holder='command';
    }else if(event==='sync'||event==='ackLost')await drain(event==='sync');
    else if(event==='status')await h.tick('status');
    else if(event==='usage400'||event==='usage600'||event==='staleUsage'){
      coop.usage(peer,{tokens:event==='usage600'?600000:400000,at:event==='staleUsage'?latest(markers)!.at-1:Date.now()});
    }else if(event==='repeatFirst')coop.compacted(peer,markers[0]!.id,markers[0]!.at);
    else assert.ok(['init','endReturn','retiredReturn','probeStart','probeClear','probeBusy','probeError','reserve','invoke'].includes(event),event);
    assert.equal(holder,state.holder,event);assert.equal(!!fence,state.fenced,event);
    assert.equal(h.commandRuns.length,state.holder==='command'?1:0,event);
    assert.equal(installed,state.installed,event);assert.equal(rows,state.facts,event);
    assert.equal(returnedIds().length,state.queued,event);
    const clock=store.setting<Clock>('cooperation:'+peer.id);
    assert.equal(clock?.compaction,state.applied?markers[state.applied-1]?.id:undefined,event);
    assert.equal(!!clock?.pendingBand,state.pending,event);assert.equal(!!clock?.baselinePending,state.baseline,event);
    assert.equal(Math.max(0,...clock?.seenBands??[])/1000,state.seen,event);
  }
});

test('同一组钩子复用一对时钟，延迟身份和旧结束回执都不能改变后继会话',async()=>{
  const h=await harness();
  await h.run('session.start',{});await h.run('session.start',{});
  await h.tick();
  assert.deepEqual(h.calls.filter(c=>['monitor','status'].includes(c.operation)).map(c=>c.operation),['monitor','status']);
  const reply=pending(),identity=pending<string>(),id=h.$.session.id;
  h.response('context-end',()=>reply.promise);
  h.$.session.id=()=>identity.promise;
  const event=control.captureContext(h.$,true);
  h.$.session.id=id;
  const end=h.run('session.end',{reason:'clear'});
  await settle();
  h.session('next');
  const next=await control.captureContext(h.$);
  identity.resolve('next');reply.resolve({disabled:true,code:'member_disabled'});
  await end;
  assert.equal(await event,undefined);
  assert.equal(control.currentContext(),next);
  assert.equal(control.isOff(),false);
});

test('新目标稳定期立即撤销旧终态，升级前后的房间和配对都遵守后台静默投影',async()=>{
  for(const room of [false,true]){
    const h=await harness();
    await h.run('session.start',{});
    const base={paired:!room,self:{id:'self',owner:'user'},...(room?{room:{kind:'room'}}:{partner:{state:'ready'}})};
    const tools={tool:'mcp__nxbridge__reload_plugins'};
    const status=async(fields:object)=>{
      h.response('status',{...base,...fields});
      await h.tick('status');return h.statuses.at(-1);
    };
    const stale={code:'mod_stale',peerId:'self'},restart={code:'claude_mod_restart',peerId:'managed'};
    const old={kind:'executed',targetRevision:'old',human_message:'重载后仍在用旧版。',model_message:'Old version still loaded.'};
    assert.equal(await status({integrationIssues:[stale],integrationReloadOutcome:old}),old.human_message);
    assert.match((await h.run('tool.call',tools)).result,/Old version/);
    const pending={kind:'pending',targetRevision:'next'};
    assert.equal(await status({integrationIssues:[stale],integrationReloadOutcome:pending}),undefined);
    assert.match((await h.run('tool.call',tools)).result,/^scheduled/);
    for(const issue of [stale,restart]){
      const ready={...issue,human_message:'原始诊断',status_text:{zh:'新版本等待空闲。',en:'Pending upgrade.'}};
      assert.equal(await status({integrationIssues:[{...ready,quiet:true}],integrationReloadOutcome:pending}),undefined);
      assert.equal(await status({integrationIssues:[ready],status_bar:{},integrationReloadOutcome:pending}),undefined);
      assert.equal(await status({integrationIssues:[ready],integrationReloadOutcome:pending}),ready.status_text.zh);
      assert.equal(await status({integrationIssues:[ready],status_bar:{info:'协调器排好的说明。'}}),'协调器排好的说明。');
    }
    assert.equal(h.prompts.length+h.appends.length+h.commandRuns.length,0);
  }
});

test('探测、预约和执行核实分别失效，原生租约只允许执行一次',async()=>{
  for(const failure of ['探测失败','交接','授权过期','授权后开轮','授权后换目标','读凭证时换会话','写凭证时开轮']){
    const h=await harness();
    await h.run('session.start',{});await h.run('turn.start',{turnId:'root'});await cleanTurn(h,'session');
    h.response('status',offer);
    if(failure==='读凭证时换会话'){
      const get=h.$.store.get;
      h.$.store.get=async key=>{
        if(key==='native-reload:lease')h.session('另一会话');
        return get(key);
      };
    }
    if(failure==='写凭证时开轮'){
      const set=h.$.store.set;
      h.$.store.set=async(key,value)=>{
        await set(key,value);
        if(key==='native-reload:lease')await h.run('turn.start',{turnId:'during-store'});
      };
    }
    let probes=0,first=true;
    h.$.agent.list=async()=>{probes++;if(first&&failure==='探测失败')throw Error('代理状态不可读');return[];};
    h.response('reload-attempt',async({update}:any)=>{
      if(update.kind==='reserve'){
        if(first&&failure==='交接')throw Error('交接中');
        return {recorded:true,leaseId:'lease',expiresAt:Date.now()+(failure==='授权过期'?-1:120000)};
      }
      if(update.kind==='invoke'){
        assert.equal(probes>=2,true);
        if(failure==='授权后开轮')await h.run('turn.start',{turnId:'after-invoke'});
        if(failure==='授权后换目标'){
          h.response('status',{integrationReloadOutcome:{kind:'pending',targetRevision:'later'}});
          await h.run('tool.call',{tool:'mcp__nxbridge__reload_plugins'});
        }
      }
      return{recorded:true};
    });
    await h.tick('status');first=false;
    assert.equal(h.commandRuns.length,0,failure);
    const updates=()=>h.calls.filter(call=>call.operation==='reload-attempt').map(call=>call.update);
    if(failure==='写凭证时开轮')assert.ok(!updates().some(update=>update.kind==='invoke'));
    if(failure==='探测失败'||failure==='交接'){
      if(failure==='探测失败')assert.deepEqual(updates().map(update=>update.kind),['blocked']);
      await h.tick('status');await h.tick('status');
      assert.equal(h.commandRuns.length,1);
      assert.deepEqual(updates().slice(-3).map(update=>update.kind),['reserve','invoke','executed']);
    }else assert.equal(updates().at(-1).kind,'deferred');
    assert.equal(updates().at(-1).lease_id,'lease');
  }
});

test('同一加载不能自行归还，后继须核实空闲和子代理，迟到执行许可不再启动命令',async()=>{
  for(const mode of ['旧调用挂起','许可迟到','无状态字段','读取状态失败']){
    const store=new Map<string,unknown>(),old=await harness({store});
    await old.run('session.start',{});await old.run('turn.start',{turnId:'root'});await cleanTurn(old,'session');
    const wait=pending(),leaseId='original';
    old.response('status',offer);
    old.response('reload-attempt',({update}:any)=>{
      if(update.kind==='reserve')return{recorded:true,leaseId,expiresAt:Date.now()+120000};
      if(update.kind==='invoke'&&mode==='许可迟到')return wait.promise;
      return{recorded:true};
    });
    old.response('reload-plugins',()=>wait.promise);
    const running=old.tick('status');await settle();
    const completedAt=old.calls.find(call=>call.update?.kind==='invoke').update.completed_at;
    const original={...action,leaseId,completedAt};
    const next=await harness({store});
    let status:string|undefined;
    next.$.session.info=async()=>({transcriptPath:'session.jsonl',state:status?{status}:undefined});
    await next.run('session.start',{});
    const receipts=()=>next.calls.filter(c=>c.operation==='reload-attempt').map(c=>c.update);
    next.response('reload-attempt',{recorded:true});
    next.response('status',{integrationReloadCommand:{...original,attemptId:'other'}});
    await next.tick('status');
    assert.equal((store.get('native-reload:'+leaseId) as any).retired,undefined);
    next.response('status',{integrationReloadCommand:original});
    for(status of ['busy','waiting',undefined])await next.tick('status');
    assert.deepEqual(receipts(),[]);
    if(mode==='无状态字段'||mode==='读取状态失败'){
      if(mode==='读取状态失败'){
        next.$.session.info=async()=>{throw Error('宿主无法读取会话状态');};
        await next.tick('status');assert.deepEqual(receipts(),[]);
      }
      await next.run('turn.start',{turnId:'root'});await cleanTurn(next,'session');
    }else{
      status='idle';
      next.$.agent.list=async()=>[{id:'busy',kind:'local_agent',taskStatus:'running'}];
      await next.tick('status');assert.deepEqual(receipts(),[]);
      next.$.agent.list=async()=>[];
    }
    await next.tick('status');await next.tick('status');
    assert.deepEqual(receipts(),[{kind:'returned',completed_at:completedAt,lease_id:leaseId}]);
    assert.equal(store.has('native-reload:'+leaseId),false);
    wait.resolve(mode==='许可迟到'?{recorded:true}:{text:'Reloaded: 1 plugin'});await running;
    assert.equal(old.commandRuns.length,mode==='许可迟到'?0:1);
    assert.equal(next.commandRuns.length,0);
  }
});

test('本次加载留下的调用意图不能由同一加载的空闲时钟归还',async()=>{
  const store=new Map<string,unknown>(),h=await harness({store});
  await h.run('session.start',{});await h.run('turn.start',{turnId:'root'});await cleanTurn(h,'session');
  h.response('status',offer);
  const pause=pending();
  h.response('reload-attempt',({update}:any)=>update.kind==='reserve'?{recorded:true,leaseId:'hold',expiresAt:Date.now()+120000}:{recorded:true});
  h.response('reload-plugins',()=>pause.promise);
  const running=h.tick('status');await settle();
  const completedAt=h.calls.find(call=>call.update?.kind==='invoke').update.completed_at;
  const status={integrationReloadCommand:{...action,leaseId:'hold',completedAt}};
  h.$.session.info=async()=>({transcriptPath:'session.jsonl',state:{status:'idle'}});
  const {serviceReload}=await hook('reload');
  await serviceReload(h.$,control.currentContext(),undefined,()=>undefined,status,'status',()=>true);
  assert.equal(h.calls.some(c=>c.update?.kind==='returned'),false);
  pause.resolve({text:'Reloaded: 1 plugin'});await running;
});

test('重载完成但回报丢失时，后继插件只归还确实已返回的原命令',async()=>{
  const store=new Map<string,unknown>(),h=await harness({store});
  await h.run('session.start',{});await h.run('turn.start',{turnId:'root'});await cleanTurn(h,'session');
  h.response('status',offer);
  h.response('reload-attempt',({update}:any)=>{
    if(update.kind==='reserve')return{recorded:true,leaseId:'known',expiresAt:Date.now()+120000};
    if(update.kind==='executed')throw Error('回执丢失');
    return{recorded:true};
  });
  await h.tick('status');assert.equal(h.commandRuns.length,1);
  const completedAt=h.calls.find(call=>call.update?.kind==='reserve').update.completed_at;
  const next=await harness({store});await next.run('session.start',{});
  next.response('reload-attempt',{recorded:true});
  for(const leaseId of ['foreign','known','known']){
    next.response('status',{integrationReloadCommand:{...action,completedAt,leaseId}});
    await next.tick('status');
  }
  assert.deepEqual(next.calls.filter(c=>c.operation==='reload-attempt').map(c=>c.update),[{kind:'returned',completed_at:completedAt,lease_id:'known'}]);
  assert.deepEqual(next.commandRuns,[]);
});

test('已加载的 Mod 遇到安装停用或旧入口的停用错误时，自动和手动压缩都保留原生输入与结果',async()=>{
  for(const trigger of ['auto','manual'])for(const legacy of [false,true]){
    const h=await harness();
    h.response('context-start',{context:{sessionId:'session',binding:binding(1)},value:{registered:true,compactProtocol:1}});
    await h.run('session.start',{});
    if(legacy)h.error('compact',{code:'uninstalled'});
    else h.response('compact',{disabled:true});
    h.$.clock.sleep=async()=>assert.fail('明确停用时不应等待协调器重试');
    const event={trigger,instructions:'保留调用方说明'},installed={messages:[{role:'user',text:'原生摘要'}]};
    let runs=0;
    assert.equal(await h.run('session.compact',event,async(input:unknown)=>{runs++;assert.equal(input,event);return installed;}),installed);
    assert.equal(runs,1);
    assert.deepEqual(h.calls.filter(c=>c.operation==='compact'||c.operation==='recovery').map(c=>c.phase),['enter']);
  }
});

test('压缩许可回报丢失后停用时，按原编号归还，恢复在线后下一次仍申请许可',async()=>{
  const h=await harness();
  h.response('context-start',{context:{sessionId:'session',binding:binding(1)},value:{registered:true,compactProtocol:1}});
  await h.run('session.start',{});
  h.$.clock.sleep=async()=>undefined;
  let attempt=0;
  h.response('compact',({phase}:Receipt)=>{
    if(phase==='finish')return{recorded:true};
    if(++attempt===1)throw Error('回报丢失');
    return attempt===2?{disabled:true}:{granted:true};
  });
  const event={trigger:'auto'},installed={messages:[]};
  assert.equal(await h.run('session.compact',event,async(input:unknown)=>{assert.equal(input,event);return installed;}),installed);
  const calls=h.calls.filter(c=>c.operation==='compact');
  assert.deepEqual(calls.map(c=>c.phase),['enter','enter','finish']);
  assert.ok(calls.every(c=>c.compact_id===calls[2].compaction.id));
  assert.ok(!h.calls.some(c=>c.operation==='recovery'));
  await h.run('session.compact',event,async()=>installed);
  assert.equal(attempt,3);
  assert.equal(h.calls.filter(c=>c.operation==='recovery').length,1);
});

test('压缩只在明确授权后安装，丢授权补偿归还，旧后台和停用时仍可用原生压缩',async()=>{
  for(const mode of ['旧后台','离线','停用','丢失','忙碌','disconnected','helper_start_failed','ECONNREFUSED','handoff_retry']){
    const h=await harness();
    const sid='session',lease=binding(1);
    h.response('context-start',{context:{sessionId:sid,binding:lease},value:{registered:true,...(mode==='旧后台'?{}:{compactProtocol:1})}});
    await h.run('session.start',{});
    h.$.clock.sleep=async()=>undefined;
    if(mode==='停用')control.markOff(true);
    let nextCalls=0;
    h.response('compact',({phase}:Receipt)=>{
      if(phase==='finish')return{recorded:true};
      if(mode==='丢失')throw Error('结果未明');
      return{granted:false};
    });
    if(mode==='离线')h.error('compact',{code:'broker_unavailable'});
    if(['disconnected','helper_start_failed','ECONNREFUSED','handoff_retry'].includes(mode))h.error('compact',{code:mode});
    const installed={messages:[]};
    const result=await h.run('session.compact',{trigger:'manual'},async()=>{nextCalls++;return installed;});
    const calls=h.calls.filter(c=>c.operation==='compact');
    if(!['旧后台','离线','停用'].includes(mode)){
      assert.equal(nextCalls,0);
      assert.ok(result.skip);assert.equal(calls.at(-1).phase,'finish');assert.equal(calls.at(-1).compaction,undefined);
      assert.equal(new Set(calls.map(c=>c.compact_id)).size,1);
    }else{
      assert.equal(result,installed);assert.equal(nextCalls,1);
      if(mode!=='离线')assert.equal(calls.length,0);
    }
  }
});
