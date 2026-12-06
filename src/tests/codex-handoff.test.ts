import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {WebSocketServer} from 'ws';
import {acquireCodexGroups,parkCodexGroups} from '../hosts/codex/codex-handoff.js';
import {CodexAdapter,connectAppServer} from '../hosts/codex/adapter.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import {readSessionProfile,verifyRestartProfileCurrent} from '../hosts/codex/codex-session-profile.js';
import {RpcClient} from '../ipc/rpc.js';
import {BridgeError} from '../shared/errors.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import type {CustodyOffer} from '../broker/broker-custody.js';
import {delay} from '../shared/time.js';
import {temporary} from './support/temporary.js';

const offer=(id:string,groupId:string):CustodyOffer=>({id,groupId,memberId:id,sessionId:id,address:groupId,epoch:'route',runtimeId:'runtime',pid:1,procStart:'start',profile:{sessionId:id,offset:1,complete:true,verified:true,meta:{},settings:{}}});

test('交接撤销后逐路恢复未确认的线程观察，已替换的连接不污染新代次',t=>{
  const adapter=new CodexAdapter(DEFAULT_CONFIG,temporary(t));t.after(()=>adapter.close());
  const {installPool}=adapter as unknown as {installPool(address:string,rpc:CodexNativeRpc):void};
  const install=(address:string)=>{
    const rpc=new CodexNativeRpc(()=>{},()=>{},address);t.after(()=>rpc.close());
    installPool.call(adapter,address,rpc);return rpc;
  };
  const first=install('ws://first'),second=install('ws://second'),observed:string[][]=[];
  adapter.on('threadUnconfirmed',(id,address)=>observed.push([id,address]));
  const handoff=adapter.pauseHandoff(()=>assert.fail('不应超出暂存容量'));
  first.emit('threadUnconfirmed','one');first.emit('threadUnconfirmed','two');
  second.emit('threadUnconfirmed','stale');const replacement=install('ws://second');
  replacement.emit('threadUnconfirmed','replacement');
  assert.deepEqual(observed,[]);
  handoff.resume();
  assert.deepEqual(observed,[['one','ws://first'],['two','ws://first'],['replacement','ws://second']]);
});

test('同一物理旧连接等全部订阅结算后才关闭，失效只改变该行证据',()=>{
  let closed=0,wire=0;
  const rpc=new RpcClient(()=>{wire++;},()=>{closed++;});
  const parked=parkCodexGroups([{offer:offer('one','first'),rpc},{offer:offer('two','first'),rpc}]);
  rpc.receive({method:'thread/unloaded',params:{threadId:'two'}});
  assert.equal(parked.live('one'),true);assert.equal(parked.live('two'),false);
  parked.release('two');assert.equal(closed,0);
  parked.release('one');assert.equal(closed,1);assert.equal(wire,0);parked.close();assert.equal(closed,1);
});

test('一个端点组失败会先关闭全部临时连接，独立成功组仍晋升',async()=>{
  const trace:string[]=[];
  const result=await acquireCodexGroups({offers:[offer('a','first'),offer('b','first'),offer('c','second')],signal:new AbortController().signal,verify:async()=>true,resolve:async(ids,outcome)=>{trace.push(outcome+':'+ids.join(','));}},async rows=>({
    acquire:async row=>{trace.push('request:'+row.id);if(row.id==='b')throw Error('模拟会话确认失败');},validate:()=>{},promote:()=>{trace.push('promote:'+rows[0]!.groupId);},close:async()=>{trace.push('close:'+rows[0]!.groupId);},
  }));
  assert.deepEqual(result,{promoted:['c'],transferred:1,held:2});
  assert.ok(trace.indexOf('close:first')<trace.indexOf('held:a,b'));
  assert.ok(trace.indexOf('transferred:c')<trace.indexOf('promote:second'));
  assert.equal(trace.includes('promote:first'),false);
});

test('交接失败保留出错成员、阶段和错误码，恢复及结算错误都不带原始正文',async()=>{
  for(const failedStage of ['route_resume','route_resolve'] as const){
    const failures:unknown[]=[],secret='不能进入诊断的原始正文';
    const result=await acquireCodexGroups({offers:[offer('member','group')],signal:new AbortController().signal,verify:async()=>true,
      resolve:async(_ids,outcome)=>{if(outcome==='transferred'&&failedStage==='route_resolve')throw new BridgeError('custody_rejected',secret);}},
      async()=>({acquire:async()=>{if(failedStage==='route_resume')throw new BridgeError('policy_verification_failed',secret);},validate:()=>{},promote:()=>{},close:async()=>{}}),
      undefined,undefined,failure=>failures.push(failure));
    assert.deepEqual(result,{promoted:[],transferred:0,held:1});
    assert.deepEqual(failures,[{memberId:'member',stage:failedStage,code:failedStage==='route_resume'?'policy_verification_failed':'custody_rejected'}]);
    assert.equal(JSON.stringify(failures).includes(secret),false);
  }
});

test('准备档案失败通过原失败回调报告，整组不连接；旧交接行仍保留原回退',async()=>{
  for(const diagnostic of [true,false]){
    const first=offer('first','group'),missing={...offer('missing','group'),profile:undefined,...(diagnostic?{profileFailureCode:'restart_profile_pending_tail'}:{})},failures:unknown[]=[],settled:unknown[]=[];
    const result=await acquireCodexGroups({offers:[first,missing],signal:new AbortController().signal,verify:async()=>assert.fail('缺少档案时不验证或连接原生端点'),
      resolve:async(ids,outcome)=>{settled.push({ids,outcome});}},async()=>assert.fail('缺少档案时不建立原生连接'),undefined,undefined,failure=>failures.push(failure));
    assert.deepEqual(result,{promoted:[],transferred:0,held:2});assert.deepEqual(settled,[{ids:['first','missing'],outcome:'held'}]);
    assert.deepEqual(failures,[diagnostic?{memberId:'missing',stage:'profile_prepare',code:'restart_profile_pending_tail'}:{memberId:'first',stage:'route_verify',code:'handoff_native_unverified'}]);
  }
});

test('诊断扩展不改变已有完整档案的采用条件',async()=>{
  let promoted=false;
  const result=await acquireCodexGroups({offers:[{...offer('member','group'),profileFailureCode:'old-diagnostic'}],signal:new AbortController().signal,verify:async()=>true,resolve:async()=>{}},
    async()=>({acquire:async()=>{},validate:()=>{},promote:()=>{promoted=true;},close:async()=>{}}));
  assert.deepEqual(result,{promoted:['member'],transferred:1,held:0});assert.equal(promoted,true);
});

test('一个组用完自身预算后先断开临时连接，成功组不被拖住，迟到恢复不能晋升',async()=>{
  const trace:string[]=[],controller=new AbortController();
  let release!:()=>void;
  const slow=new Promise<void>(resolve=>{release=resolve;});
  const result=await acquireCodexGroups({offers:[offer('slow','first'),offer('fast','second')],signal:controller.signal,
    verify:async()=>true,resolve:async(ids,outcome)=>{trace.push(outcome+':'+ids[0]);}},
    async rows=>({acquire:async()=>{if(rows[0]!.id==='slow')await slow;},validate:()=>{},promote:()=>{trace.push('promote:'+rows[0]!.id);},
      close:async()=>{trace.push('close:'+rows[0]!.id);}}),undefined,30);
  assert.deepEqual(result,{promoted:['fast'],transferred:1,held:1});
  assert.ok(trace.indexOf('close:slow')<trace.indexOf('held:slow'));assert.ok(trace.includes('promote:fast'));
  release();await delay(10);assert.equal(trace.includes('promote:slow'),false);
});

test('尾部核验跨过交接预算后仍不能发送恢复或采用迟到证明',async t=>{
  const file=path.join(temporary(t),'growing.jsonl'),id='growing-thread',row=(type:string,payload:unknown)=>JSON.stringify({type,payload})+'\n';
  writeFileSync(file,row('session_meta',{id})+row('turn_context',{model:'fixture',permission_profile:{type:'disabled'}}),'utf8');
  const original=await readSessionProfile(file,id),tail=row('response_item',{type:'function_call_output',output:'追加中的原生结果'});
  appendFileSync(file,tail.slice(0,-2),'utf8');
  let proofFinished!:()=>void,resumes=0,promotions=0,closed=false;
  const proofSettled=new Promise<void>(resolve=>{proofFinished=resolve;});
  const result=await acquireCodexGroups({offers:[offer('member','group')],signal:new AbortController().signal,verify:async()=>true,resolve:async()=>{}},
    async(_offers,signal)=>({acquire:async(_offer,verify)=>{
      try{await verifyRestartProfileCurrent(original,{exact:true,signal});await verify();resumes++;}
      finally{proofFinished();}
    },validate:()=>{},promote:()=>{promotions++;},close:async()=>{closed=true;}}),undefined,30);
  assert.deepEqual(result,{promoted:[],transferred:0,held:1});assert.equal(closed,true);
  const start=performance.now();await proofSettled;assert.ok(performance.now()-start<1500);
  appendFileSync(file,tail.slice(-2),'utf8');
  assert.equal(resumes,0);assert.equal(promotions,0);
});

test('建立临时连接期间预算耗尽，迟到连接必须关闭且不能恢复任何线程',async()=>{
  let opened!:()=>void,acquires=0,closes=0;
  const delayed=new Promise<void>(resolve=>{opened=resolve;});
  const result=await acquireCodexGroups({offers:[offer('slow','first')],signal:new AbortController().signal,verify:async()=>true,resolve:async()=>{}},
    async()=>{await delayed;return{acquire:async()=>{acquires++;},validate:()=>{},promote:()=>{throw Error('不能晋升');},close:async()=>{closes++;}};},undefined,20);
  assert.equal(result.held,1);opened();await delay(10);assert.equal(acquires,0);assert.equal(closes,1);
});

test('断开实际 WebSocket 后的恢复回执不能晋升，单次尝试不追加原生探针',async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0}),controller=new AbortController();
  t.after(async()=>{for(const socket of server.clients)socket.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await once(server,'listening');
  let sends=0,closed:Promise<unknown>|undefined,late:(()=>void)|undefined;
  server.on('connection',socket=>socket.on('message',bytes=>{
    const raw=JSON.parse(bytes.toString());
    if(raw.method==='initialize')socket.send(JSON.stringify({id:raw.id,result:{userAgent:'codex-tui/0.170.0 (test) (codex-tui; 0.170.0)'}}));
    if(raw.method==='thread/resume'){
      sends++;closed=once(socket,'close');late=()=>socket.send(JSON.stringify({id:raw.id,result:{thread:{id:'a'}}}));controller.abort();
    }
  }));
  const endpoint='ws://127.0.0.1:'+(server.address() as {port:number}).port;
  const trace:string[]=[];
  const result=await acquireCodexGroups({offers:[{...offer('a','first'),address:endpoint}],signal:controller.signal,verify:async()=>true,resolve:async(_ids,outcome)=>{trace.push(outcome);}},async()=>{
    const rpc=await connectAppServer(endpoint,DEFAULT_CONFIG,undefined,undefined,{signal:controller.signal});assert.ok(rpc instanceof CodexNativeRpc);
    return{acquire:async()=>{await rpc.resumeForHandoff({threadId:'a'},{timeout:1000,beforeSend:()=>{}});},validate:()=>{},promote:()=>{trace.push('promoted');},close:async()=>{await closed;late?.();trace.push('physical-close');}};
  });
  assert.equal(sends,1);assert.deepEqual(trace,['physical-close','held']);assert.deepEqual(result,{promoted:[],transferred:0,held:1});
});

test('交接确认回执在截止后返回时关闭临时物理连接，不接受迟到晋升',async()=>{
  const controller=new AbortController(),trace:string[]=[];
  const result=await acquireCodexGroups({offers:[offer('a','first')],signal:controller.signal,verify:async()=>true,resolve:async(_ids,outcome)=>{trace.push(outcome);if(outcome==='transferred')controller.abort();}},async()=>({acquire:async()=>{},validate:()=>{},promote:()=>{trace.push('promote');},close:async()=>{trace.push('close');}}));
  assert.deepEqual(trace,['transferred','close','held']);assert.equal(result.held,1);
});

test('提交确认使用自己的有界请求期限，不能被较短的认领预算提前汇总为保留',async()=>{
  const trace:string[]=[];
  let confirm!:()=>void,submitted!:()=>void,finished=false;
  const ack=new Promise<void>(resolve=>{confirm=resolve;}),entered=new Promise<void>(resolve=>{submitted=resolve;});
  const work=acquireCodexGroups({offers:[offer('a','first')],signal:new AbortController().signal,verify:async()=>true,
    resolve:async(_ids,outcome)=>{trace.push(outcome);if(outcome==='transferred'){submitted();await ack;}}},
    async()=>({acquire:async()=>{},validate:()=>{},promote:()=>{trace.push('promote');},close:async()=>{trace.push('close');}}),undefined,20);
  void work.then(()=>{finished=true;});await entered;await delay(40);
  assert.equal(finished,false);assert.deepEqual(trace,['transferred']);confirm();
  assert.deepEqual(await work,{promoted:['a'],transferred:1,held:0});assert.deepEqual(trace,['transferred','promote']);
});

test('有界提交请求耗尽后确认仍不明时先关闭临时连接，再保留路由且永不晋升',async()=>{
  const trace:string[]=[];
  const result=await acquireCodexGroups({offers:[offer('a','first')],signal:new AbortController().signal,verify:async()=>true,
    resolve:async(_ids,outcome)=>{trace.push(outcome);if(outcome==='transferred'){await delay(40);throw Error('两次有界确认均丢失');}}},
    async()=>({acquire:async()=>{},validate:()=>{},promote:()=>{trace.push('promote');},close:async()=>{trace.push('close');}}),undefined,20);
  assert.deepEqual(result,{promoted:[],transferred:0,held:1});assert.deepEqual(trace,['transferred','close','held']);
  await delay(30);assert.deepEqual(trace,['transferred','close','held']);
});
