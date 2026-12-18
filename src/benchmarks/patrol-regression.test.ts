import assert from 'node:assert/strict';
import {appendFileSync,statSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {withWindowsIdentitySession} from '../process/windows/windows-identity-session.js';
import {Store} from '../storage/store.js';
import {temporary} from '../tests/support/temporary.js';
import {measure,percentiles} from './metrics.js';
import {coordinator,seedLive} from './roster.js';
import {drain,modWindow,perfDelta,scheduled,type ModStatus,type PerfSample} from './workload.js';







function archiveUnknown(store:Store){
  const past=store.peers().filter(peer=>peer.owner==='user'&&peer.state==='offline'&&peer.enabled!==false);
  const sender=past.find(peer=>peer.host==='claude')!,target=past.find(peer=>peer.host==='codex')!;
  const route=store.endpoints(target.id)[0]!;
  const pair=store.pair(sender.id,target.id);
  store.saveEndpoint({...route,active:true,seenAt:Date.now()});
  const message=store.accept(pair,sender,'未核对的回执','archived');
  assert.ok(store.claim(message.id));
  store.transition(message.id,'unknown');
  store.deactivate(target.id);store.unpair(pair.id);
  return{target:target.id,message:message.id};
}


function completedHistory(home:string,store:Store){
  const at=Date.now()-120_000;
  const row=(type:string,payload:object,offset=0)=>JSON.stringify({type,payload,timestamp:new Date(at+offset).toISOString()})+'\n';
  const chunk=Buffer.from(row('event_msg',{type:'agent_message',message:'x'.repeat(32768)}).repeat(32));
  const peers=store.pairs().filter(pair=>store.endpoint(pair.claude)).map(pair=>store.peer(pair.codex));
  let bytes=0;
  for(const [i,peer] of peers.entries()){
    const file=path.join(home,peer.id+'.jsonl');
    writeFileSync(file,row('session_meta',{id:peer.sessionId,cwd:home}),{flag:'wx'});
    if(!i){
      appendFileSync(file,row('event_msg',{type:'task_started',turn_id:'past'}));
      for(let j=0;j<10;j++)appendFileSync(file,chunk);
      appendFileSync(file,row('event_msg',{type:'task_complete',turn_id:'past'},1));
    }
    appendFileSync(file,row('event_msg',{type:'task_started',turn_id:'idle'},2)+
      row('response_item',{type:'function_call',name:'exec_command',call_id:'work'},3)+
      row('event_msg',{type:'task_complete',turn_id:'idle'},4));
    bytes+=statSync(file).size;
    store.setSetting('codexTranscript:'+peer.id,{sessionId:peer.sessionId,file});
  }
  return{peers,bytes};
}

async function run(home:string,offlinePeers:number){
  const store=Store.openBroker(path.join(home,'nxbridge.db'));
  let fixture:ReturnType<typeof coordinator>|undefined;
  try{
    const {shape,pollers,checkQueue}=await seedLive(home,store,offlinePeers);
    const archived=archiveUnknown(store),history=completedHistory(home,store);
    const f=fixture=coordinator(home,store,true),{broker,codex}=f;
    let offlineChecks=0;
    const reconcile=codex.reconcile.bind(codex);
    codex.reconcile=async(peer,endpoint)=>{
      if(peer.id!==archived.target)return reconcile(peer,endpoint);
      assert.equal(endpoint.active,false);
      offlineChecks++;
      throw Object.assign(Error('已归档端点拒绝连接'),{code:'ECONNREFUSED'});
    };
    const windows=pollers.map(id=>({id,read:modWindow(broker,id),group:store.cooperationFor(id)!}));
    assert.equal(history.peers.length,8);
    for(const peer of history.peers){
      for(let pass=0;pass<32;pass++)if(await broker.turnEnds.scan(peer))break;
      assert.equal(broker.turnEnds.status(peer).reason,'reported');
    }
    await broker.pump();
    for(const {read} of windows)await read('status');
    await drain(f);
    checkQueue();
    assert.equal(offlineChecks,1);
    const sample=()=>broker.dispatch('perf.snapshot',{}) as Promise<PerfSample>;
    const before=await sample(),instrumented=process.env.NXBRIDGE_BENCH==='profile';
    const cycles=5,statusMs:number[]=[],monitorMs:number[]=[];
    const poll=async({id,read,group}:typeof windows[number])=>{
      const start=performance.now(),status=await read('status') as ModStatus;
      statusMs.push(performance.now()-start);
      assert.equal(status.self.id,id);assert.ok(status.self.enabled);
      if(group.kind==='room')assert.equal(status.room_id,group.id);else assert.ok(status.paired);
      const next=performance.now(),monitor=await read('monitor') as {notices:unknown[]};
      monitorMs.push(performance.now()-next);
      assert.ok(Array.isArray(monitor.notices));
    };
    const metrics=await measure(home,instrumented,()=>scheduled(f,async()=>{
      const start=performance.now();

      for(let slot=0;slot<cycles*3;slot++){
        await delay(Math.max(0,start+500+slot*5000-performance.now()));
        await Promise.all([poll(windows[slot%3]!),poll(windows[slot%3+3]!)]);
      }

      await delay(Math.max(0,start+cycles*15000-1000-performance.now()));
    }),!instrumented&&['win32','linux'].includes(process.platform));
    const after=await sample(),perf=perfDelta(before,after,cycles);
    const calls=(stage:string)=>(after.totals.patrol[stage]?.count??0)-(before.totals.patrol[stage]?.count??0);
    const patrols=calls('pump'),reconciliations=calls('reconcile');
    assert.ok(patrols>0&&calls('turn_end')>=patrols*history.peers.length);
    assert.ok(reconciliations>=2&&offlineChecks>1&&offlineChecks-1<reconciliations,'未覆盖离线退避和后续重试');
    assert.equal(store.message(archived.message).state,'unknown');
    assert.equal(store.message(archived.message).attempts,1);
    assert.ok(!codex.woken.some(peer=>peer.id===archived.target));
    assert.equal(codex.dispatch.size,0);
    checkQueue();
    const activeEndpoints=store.activeEndpoints().length;
    assert.equal(activeEndpoints,37);
    assert.equal(store.peers().filter(peer=>peer.state==='offline').length,offlinePeers);
    const cpuMs=metrics.cpu.userMs+metrics.cpu.systemMs,logicalReadBytes=metrics.io.read?.bytes??null;
    const modP95Ms=percentiles([...statusMs,...monitorMs]).p95;
    const storeWork=Object.fromEntries(Object.entries(after.totals.store).map(([key,value])=>[key,value-before.totals.store[key]!]));
    return{phase:'patrolRegression',os:process.platform,node:process.version,offlinePeers,activeEndpoints,
      shape:{...shape,messages:store.messages().length,completedRollouts:history.peers.length,historyBytes:history.bytes},
      patrols,reconciliations,offlineRetries:offlineChecks-1,storeWork,cpuMs,cpuMsPerPatrol:cpuMs/patrols,
      logicalReadBytes,logicalReadBytesPerPatrol:logicalReadBytes===null?null:logicalReadBytes/patrols,
      physicalReadBytes:metrics.io.procSelfIo?.read_bytes??null,rssBytes:metrics.memory.after.rss,
      modReads:statusMs.length+monitorMs.length,modP95Ms,modStatusMs:percentiles(statusMs),modMonitorMs:percentiles(monitorMs),perf,metrics};
  }finally{
    try{await fixture?.broker.stop();}finally{store.close();}
  }
}

test('固定活跃成员的空闲巡检、并发 Mod 轮询和离线规模对照',{timeout:155000},async t=>{
  assert.ok(process.env.NXBRIDGE_PROCESS_REGISTRY,'请通过 tools/run-tests.mjs 运行');
  const offlinePeers=Number(process.env.NXBRIDGE_BENCH_OFFLINE??50);
  assert.ok([50,500,2000].includes(offlinePeers),'NXBRIDGE_BENCH_OFFLINE 只接受 50、500 或 2000');
  const home=temporary(t),key=process.platform==='win32'?'USERPROFILE':'HOME',prior=process.env[key];
  try{
    process.env[key]=home;
    const result=await withWindowsIdentitySession(home,()=>run(home,offlinePeers));
    t.diagnostic(JSON.stringify(result));
  }finally{if(prior===undefined)delete process.env[key];else process.env[key]=prior;}
});
