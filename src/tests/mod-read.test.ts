import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHmac,randomBytes,randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { temporaryDirectory } from './support/temporary.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { registration } from './support/registration.js';
import {ensureHome} from '../ipc/home.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import { windowKey } from '../integration/hooks/session-bindings.js';
import { openModReadReceipt, bindModReadReceipt } from '../integration/mod/mod-read-receipt.js';
import { FETCH_BLOCKED_PORTS, ModReadServer, type ModReadTransport } from '../integration/mod/mod-read-server.js';
import { MOD_RELOAD_STABLE_MS, type ReloadAction, type ReloadUpdate } from '../integration/mod/mod-reload.js';
import { MOD_REVISION } from '../mod-revision.js';
import { acknowledgeRuntimeNotice } from '../broker/health/runtime-monitor.js';
import { Store } from '../storage/store.js';
import { Broker, type Adapters } from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {type Actor} from '../types.js';
import { ForegroundHealth } from '../broker/health/foreground-health.js';
import type http from 'node:http';
import {claudeChildFile} from '../hosts/claude/claude-child.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {processIdentity,type ProcessIdentity} from '../process/process.js';

async function window(home:string,configHome:string,native:number|ProcessIdentity,revision?:string){
  const pid=typeof native==='number'?native:native.pid;
  mkdirSync(path.join(configHome,'sessions'),{recursive:true});
  const record={sessionId:'same-conversation',cwd:configHome,procStart:typeof native==='number'?'generation-'+pid:native.startedAt};
  writeFileSync(path.join(configHome,'sessions',pid+'.json'),JSON.stringify(record),'utf8');
  const credential=await openModReadReceipt(home,configHome,{pid,record,native:{pid,parentPid:1,name:'claude',startedAt:record.procStart,procStart:record.procStart}},revision);
  const actor:Actor={host:'claude',sessionId:record.sessionId,callId:randomUUID(),binding:{key:windowKey({host:'claude',configHome,pid,procStart:record.procStart}),epoch:'binding-'+pid}};
  return{pid,credential,actor,record,receipt:bindModReadReceipt(home,credential,record.sessionId,actor.binding)};
}
function request(transport:ModReadTransport,operation:'status'|'monitor',change:Record<string,unknown>={}){
  return{body:JSON.stringify({operation,...change}),headers:{'Content-Type':'application/json','X-Nxbridge-Id':transport.id,Authorization:'Bearer '+transport.secret}};
}
const send=(transport:ModReadTransport,input:ReturnType<typeof request>)=>fetch(transport.url,{method:'POST',...input});

test('HTTP 禁用端口表与当前 Node Fetch 一致，核验不发出网络请求',async()=>{
  const noNetwork=new Error('只核对端口，不建立连接'),blocked:number[]=[];
  const options:RequestInit&{dispatcher:{dispatch():never}}={
    dispatcher:{dispatch(){throw noNetwork;}}
  };
  for(let port=1;port<=65535;port++){
    try{await fetch('http://127.0.0.1:'+port+'/',options);assert.fail('核验请求不能建立连接');}
    catch(error){
      const cause=(error as Error).cause;
      if(cause===noNetwork)continue;
      assert.equal((cause as Error)?.message,'bad port','端口 '+port);
      blocked.push(port);
    }
  }
  assert.deepEqual([...FETCH_BLOCKED_PORTS].sort((a,b)=>a-b),blocked);
});

test('监听建立后出现接收错误会留下诊断，后续能力读取仍可继续',async t=>{
  const temp=temporaryDirectory(),server=new ModReadServer(temp.directory,async()=>({ok:true}));
  t.after(async()=>{await server.close();await temp.cleanup();});
  const transport=await server.open({} as any,{host:'claude',sessionId:'session',callId:'call',binding:{key:'window',epoch:'epoch'}},'native');
  const stderr=t.mock.method(process.stderr,'write',()=>true);
  (server as any).server.emit('error',Object.assign(new Error('接收句柄不足'),{code:'EMFILE'}));
  assert.ok(stderr.mock.calls.some(call=>String(call.arguments[0]).includes('接收句柄不足')));
  assert.deepEqual(await(await send(transport,request(transport,'status'))).json(),{ok:true});
});

test('系统分配 Fetch 禁用端口时先关闭监听，再签发可读取的本机能力',async t=>{
  const temp=temporaryDirectory(),server=new ModReadServer(temp.directory,async()=>({ok:true}));
  t.after(async()=>{await server.close();await temp.cleanup();});
  const opening=server.open({} as any,{host:'claude',sessionId:'session',callId:'call',binding:{key:'window',epoch:'epoch'}},'native');
  const listener=(server as any).server as http.Server,address=listener.address.bind(listener);
  let firstBinding=true,bindings=0,closedBeforeCapability=false;
  t.mock.method(listener,'address',()=>{
    const actual=address();
    return firstBinding&&actual&&typeof actual==='object'?{...actual,port:6000}:actual;
  });
  listener.on('listening',()=>bindings++);
  listener.once('close',()=>{firstBinding=false;closedBeforeCapability=true;});
  const transport=await opening;
  assert.ok(bindings>=2);assert.equal(closedBeforeCapability,true);
  assert.notEqual(new URL(transport.url).port,'6000');
  assert.deepEqual(await(await send(transport,request(transport,'status'))).json(),{ok:true});
});

test('交接排空禁止 Mod 新读取及已取票的提交，回滚保留原连接能力',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge');await ensureHome(home);
  let paused=false,reads=0,writes=0;
  const server=new ModReadServer(home,async()=>({reads:++reads}),async(_input,_actor,_receipt,_epoch,admit)=>{admit();return{writes:++writes};},()=>paused);
  t.after(async()=>{await server.close();await temp.cleanup();});
  const current=await window(home,path.join(temp.directory,'claude'),101),transport=await server.open(current.receipt,current.actor,'native');
  const post=async(input:unknown)=>{
    const channel=transport.write!,body=JSON.stringify(input),mac=createHmac('sha256',Buffer.from(channel.secret,'hex')).update(body).digest('hex');
    const reply=await fetch(channel.url,{method:'POST',body,headers:{'Content-Type':'application/json','X-Nxbridge-Id':channel.id,Authorization:'HMAC '+mac}});
    return{status:reply.status,...JSON.parse((await reply.json() as {body:string}).body)};
  };
  const nonce=randomBytes(32).toString('hex');
  const first=await post({phase:'prepare',nonce,operation:'state',bytes:50});assert.equal(first.ready,true);
  paused=true;
  const read=await send(transport,request(transport,'status'));assert.equal(read.status,401);await read.text();
  const commit=await post({phase:'commit',nonce,ticket:first.ticket,input:{operation:'state'}});assert.equal(commit.admitted,false);
  assert.equal((await post({phase:'prepare',nonce,operation:'state',bytes:50})).admitted,false);
  assert.equal(reads,0);assert.equal(writes,0);
  paused=false;
  assert.deepEqual(await (await send(transport,request(transport,'status'))).json(),{reads:1});
  const second=await post({phase:'prepare',nonce,operation:'state',bytes:50});
  assert.deepEqual((await post({phase:'commit',nonce,ticket:second.ticket,input:{operation:'state'}})).value,{writes:1});
});

test('Mod 等待读取凭据时切换对话会取消旧发送，长正文证据通过现有发送进程的标准输入传递',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);native.setModVersion(undefined);
  let sessionId='before',entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve),calls:{operation:string;args:string[];options:any;input:any}[]=[];
  const sdk={session:{id:async()=>sessionId,cwd:async()=>'/project'},env:{get:async(key:string)=>key==='CLAUDE_CODE_MESSAGING_SOCKET'?'/inbox':undefined},plugin:{root:'/plugin'},
    fs:{read:async()=>JSON.stringify({home:'/bridge-home'})},
    http:{fetch:async()=>{}},clock:{now:async()=>Date.now(),sleep:async()=>{}},process:{run:async(args:string[],options:any)=>{
      const input=JSON.parse(options?.stdin??args.at(-1)!);calls.push({operation:input.operation,args,options,input});
      if(input.operation==='control-open'){entered();await gate;}
      return{exitCode:0,stdout:JSON.stringify(input.operation==='control-open'?{credential:{id:'a'.repeat(64),secret:'b'.repeat(64)}}:{message_id:'saved'})};
    }}};
  const payload={message:'回复'.repeat(20000),auto_reply_to:'source',auto_reply_text:'追加正文'.repeat(20000)};
  const pending=native.call(sdk,'send',payload);await started;sessionId='after';release();
  await assert.rejects(pending,{code:'session_changed',uncertain:false});assert.deepEqual(calls.map(c=>c.operation),['control-open']);
  assert.deepEqual(await native.call(sdk,'send',payload),{message_id:'saved'});
  const sent=calls.find(c=>c.operation==='send')!;assert.equal(sent.args.at(-1),'-');assert.equal(sent.options.timeoutMs,135000);
  assert.deepEqual({message:sent.input.message,auto_reply_to:sent.input.auto_reply_to,auto_reply_text:sent.input.auto_reply_text},payload);
  assert.equal(sent.input.sessionId,'after');assert.equal(calls.filter(c=>c.operation==='send').length,1);
});

test('Stop 建议的总截止时间涵盖凭据准备；准备晚到后不会再启动提交进程',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);native.setModVersion(undefined);
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),calls:{operation:string;timeout?:number}[]=[];
  const sdk={session:{id:async()=>'deadline-session',cwd:async()=>'/project'},env:{get:async()=>undefined},plugin:{root:'/plugin'},
    fs:{read:async()=>JSON.stringify({home:'/bridge-home'})},
    clock:{sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},process:{run:async(args:string[],options:any)=>{
      const input=JSON.parse(options?.stdin??args.at(-1)!);calls.push({operation:input.operation,timeout:options?.timeoutMs});
      if(input.operation==='control-open')await gate;
      return{exitCode:0,stdout:JSON.stringify({credential:{id:'a'.repeat(64),secret:'b'.repeat(64)}})};
    }}};
  const started=performance.now();
  await assert.rejects(native.call(sdk,'turn-stop-check',{turn_id:'turn',stop_hook_active:false,deadline_at:Date.now()+80}),/deadline/);
  assert.ok(performance.now()-started<1000);assert.equal(calls.length,1);assert.equal(calls[0]?.operation,'control-open');
  assert.ok(calls[0]!.timeout!>0&&calls[0]!.timeout!<=80);
  release();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls.length,1,'准备的迟到结果不能转为业务提交');
});

test('Stop 已报告超时后即使墙钟仍在截止前，迟到凭据也不能启动业务进程',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);native.setModVersion(undefined);
  let entered!:()=>void,release!:()=>void,expire!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),credentials=new Promise<void>(resolve=>release=resolve),timer=new Promise<void>(resolve=>expire=resolve),calls:string[]=[];
  const sdk={session:{id:async()=>'cancelled-stop',cwd:async()=>'/project'},env:{get:async()=>undefined},plugin:{root:'/plugin'},
    fs:{read:async()=>JSON.stringify({home:'/bridge-home'})},
    clock:{sleep:()=>timer},process:{run:async(args:string[],options:any)=>{
      const operation=JSON.parse(options?.stdin??args.at(-1)!).operation;calls.push(operation);
      if(operation==='control-open'){entered();await credentials;}
      return{exitCode:0,stdout:JSON.stringify({credential:{id:'a'.repeat(64),secret:'b'.repeat(64)}})};
    }}};

  const pending=native.call(sdk,'turn-stop-check',{turn_id:'turn',stop_hook_active:false,deadline_at:Date.now()+60000});
  await started;expire();await assert.rejects(pending,/deadline/);release();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['control-open']);
});

test('去重与事务合并保持同序列状态和通知等价，每次响应前保存精确进展，重启不变',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000000});
  const start=Date.now();
  const exercise=async(legacy:boolean)=>{
    t.mock.timers.setTime(start);
    const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
    const file=path.join(home,'equivalence.sqlite'),store=new Store(file),broker=new Broker(store,DEFAULT_CONFIG,{codex:new FakeAdapter(),claude:new FakeAdapter()} as unknown as Adapters,home);
    let stopped=false;
    try{
      const a=await window(home,configHome,await processIdentity(process.pid)),c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'isolated',epoch:'native',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true}})),x=store.register(registration('codex','partner',{cwd:configHome}));store.pair(c.id,x.id);
      const binding=store.bindings.current(c.id)!,actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}},transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
      if(legacy){

        const current=(broker.pairAnomalies as any).currentEvidence.bind(broker.pairAnomalies),integration=broker.pairAnomalies.integration.bind(broker.pairAnomalies);
        broker.pairAnomalies.evidence=peer=>{const value=current(peer);store.setSetting('integration:'+peer.id,value);return value;};
        broker.pairAnomalies.integration=(peer,input)=>{broker.pairAnomalies.evidence(peer);integration(peer,input);};
        store.transaction=fn=>fn();
      }
      const outputs:unknown[]=[],snapshots:unknown[]=[];
      for(const state of ['running','waitingTool','needsHuman','running','ready','failed'] as const){
        t.mock.timers.tick(1000);const now=Date.now(),nativeHealth={turnId:state==='failed'?'second':'first',state,lastProgressAt:now,lastEventAt:now,observedProgressAt:now,tools:state==='waitingTool'||state==='needsHuman'?['tool']:[],...(state==='ready'?{completion:'completed'}:{}),...(state==='failed'?{completion:'failed',error:'原生诊断'}:{})};
        const status=await (await send(transport,request(transport,'status',{nativeHealth}))).json() as any;
        if(status.partner?.hosting)status.partner.hosting={...status.partner.hosting,pair_id:'pair',member_id:'partner',cwd:'project'};
        outputs.push({...status,self:{...status.self,id:'self'},...(status.partner?{partner:{...status.partner,id:'partner'}}:{})});
        outputs.push(await (await send(transport,request(transport,'monitor',{nativeHealth}))).json());
        assert.deepEqual(store.endpoint(c.id)?.nativeHealth,{...nativeHealth,source:'native-mod'},'HTTP 返回前原值已经落盘');
        snapshots.push(store.endpoint(c.id)?.nativeHealth);
      }
      const before=new ForegroundHealth(store).get(store.peer(c.id));
      await broker.stop();store.close();stopped=true;
      const reopened=new Store(file);
      try{assert.deepEqual(new ForegroundHealth(reopened).get(reopened.peer(c.id)),before);snapshots.push(reopened.endpoint(c.id)?.nativeHealth);}
      finally{reopened.close();}
      return{outputs,snapshots};
    }finally{if(!stopped){await broker.stop();store.close();}await temp.cleanup();}
  };
  assert.deepEqual(await exercise(false),await exercise(true));
});

test('Mod HTTP 能力隔离窗口与上下文，只接受本机 bearer 读取信号，浏览器与业务操作均被拒绝',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const calls:string[]=[],server=new ModReadServer(home,async(actor,operation)=>{calls.push(operation);return{sessionId:actor.sessionId,operation,notices:[]};});
  const anotherBroker=new ModReadServer(home,async()=>({}));
  t.after(async()=>{await server.close();await anotherBroker.close();await temp.cleanup();});
  const a=await window(home,configHome,101),b=await window(home,configHome,102);
  const first=await server.open(a.receipt,a.actor,'endpoint-101'),second=await server.open(b.receipt,b.actor,'endpoint-102');
  const otherEpoch=await anotherBroker.open(a.receipt,a.actor,'endpoint-101');
  assert.equal((await send(otherEpoch,request({...otherEpoch,secret:first.secret},'status'))).status,401,'另一 broker 代次不能复用旧 bearer');
  assert.equal(first.url,second.url);assert.notEqual(first.secret,second.secret);
  const input=request(first,'status'),response=await send(first,input);assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{sessionId:a.actor.sessionId,operation:'status',notices:[]});
  assert.equal((await send(second,request(second,'monitor'))).status,200);
  assert.equal((await send(first,input)).status,200,'信号读取可以重复，不消费通知');
  const forged=request(first,'status');forged.headers.Authorization='Bearer '+'0'.repeat(64);
  const denied=await send(first,forged);assert.equal(denied.status,401);assert.deepEqual(await denied.json(),{error:'mod_read_unavailable'});
  for(const change of [{operation:'send'},{sessionId:'another-window'}])assert.equal((await send(first,request(first,'status',change))).status,401);
  for(const change of [{headers:{...input.headers,Origin:'http://localhost'}},{headers:{...input.headers,Authorization:''}},{headers:{...input.headers,'Content-Type':'text/plain'}},{method:'OPTIONS'}]){
    const browser=await fetch(first.url,{method:'POST',...input,...change});assert.equal(browser.status,401);assert.equal(browser.headers.has('access-control-allow-origin'),false);
  }
  const replacement=await server.open(a.receipt,a.actor,'endpoint-101');
  assert.equal((await send(first,request(first,'status'))).status,401);
  assert.equal((await send(second,request(second,'monitor'))).status,200);
  writeFileSync(path.join(configHome,'sessions','101.json'),JSON.stringify({...a.record,sessionId:'rotated'}),'utf8');
  assert.equal((await send(replacement,request(replacement,'status'))).status,200,'已签发信号读取不重读会话文件');
  assert.throws(()=>bindModReadReceipt(home,a.credential,a.actor.sessionId,a.actor.binding),{code:'mod_read_unavailable'});
  server.revoke(a.actor.binding);assert.equal((await send(replacement,request(replacement,'status'))).status,401);
  assert.deepEqual(calls,['status','monitor','status','monitor','status']);
});

test('Mod 原生读取保留慢请求槽位：同类读取共用在途结果，不同类独立，迟到上下文围栏放弃通道',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const gates:(()=>void)[]=[];let entered!:()=>void,current=true;
  const waiting=()=>new Promise<void>(resolve=>entered=resolve);
  const server=new ModReadServer(home,async(_actor,operation)=>{if(operation==='status'){await new Promise<void>(resolve=>{gates.push(resolve);entered();});}return{operation,notices:[]};});
  t.after(async()=>{for(const gate of gates)gate();await server.close();await temp.cleanup();});
  const a=await window(home,configHome,103),transport=await server.open(a.receipt,a.actor,'endpoint-103'),context={sessionId:a.actor.sessionId,binding:a.actor.binding};
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  let starts=0;
  const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},http:{fetch:async(url:string,options:RequestInit)=>{starts++;const result=await fetch(url,options);return{status:result.status,headers:Object.fromEntries(result.headers),text:await result.text()};}}};
  await native.prepareRead(sdk,context,async()=>({credential:a.credential}));native.attachRead(context,transport);
  let started=waiting();const slow=native.smallRead(sdk,context,'status',async()=>current);await started;

  const shared=native.smallRead(sdk,context,'status',async()=>current);
  assert.equal((await native.smallRead(sdk,context,'monitor',async()=>current)).value.operation,'monitor');assert.equal(starts,2);
  gates.shift()!();const [first,second]=await Promise.all([slow,shared]);
  assert.equal(first.value.operation,'status');assert.deepEqual(second,first);assert.notEqual(second.value,first.value,'共用结果各自一份，调用方修改互不影响');assert.equal(starts,2);
  started=waiting();const late=native.smallRead(sdk,context,'status',async()=>current);await started;
  current=false;gates.shift()!();assert.deepEqual(await late,{handled:false});
  assert.equal((await native.smallRead(sdk,context,'status',async()=>current)).handled,false);assert.equal(starts,3);
});

test('Mod 快速读取挂起超过 5 秒时放弃通道改走进程路径，协调器不应答也不会一直读不到监测',async t=>{
  let release!:(value:unknown)=>void;const stalled=new Promise<unknown>(resolve=>release=resolve),expires:(()=>void)[]=[];
  t.after(()=>release({status:200,text:'{"notices":[]}'}));
  const context={sessionId:'stalled',binding:{key:'window',epoch:'epoch'}},transport={url:'http://127.0.0.1:1/mod-read',id:'a'.repeat(64),secret:'b'.repeat(64),bindingEpoch:'epoch'};
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  let now=Date.now(),starts=0;
  const sdk={env:{get:async()=>undefined},clock:{now:async()=>now,sleep:async()=>new Promise<void>(resolve=>expires.push(resolve))},http:{fetch:async()=>{starts++;return stalled;}}};
  await native.prepareRead(sdk,context,async()=>({credential:{id:'c'.repeat(64),secret:'d'.repeat(64)}}));native.attachRead(context,transport);
  const first=native.smallRead(sdk,context,'monitor',async()=>true);while(!expires.length)await sleep(0);

  now+=4000;const second=native.smallRead(sdk,context,'monitor',async()=>true);while(expires.length<2)await sleep(0);
  now+=2000;expires[0]!();assert.deepEqual(await first,{handled:false});
  expires[1]!();assert.deepEqual(await second,{handled:false});
  assert.deepEqual(await native.smallRead(sdk,context,'monitor',async()=>true),{handled:false});assert.equal(starts,1);
});

test('Mod 健康 HTTP 超过原 350ms 预算仍直接返回结果，不并发启动回退进程',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href),context={sessionId:'slow',binding:{key:'window',epoch:'epoch'}};
  const transport={url:'http://127.0.0.1:1/mod-read',id:'a'.repeat(64),secret:'b'.repeat(64),bindingEpoch:'epoch'};
  const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},http:{fetch:async()=>{await sleep(400);return{status:200,text:'{"paired":true}'};}}};
  await native.prepareRead(sdk,context,async()=>({credential:{id:'c'.repeat(64),secret:'d'.repeat(64)}}));native.attachRead(context,transport);
  assert.deepEqual(await native.smallRead(sdk,context,'status',async()=>true),{handled:true,value:{paired:true}});
});

test('Mod 只读投影不读取正文，绑定、端点及加载版本变化撤销能力',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter(),claude=new FakeAdapter(),broker=new Broker(store,DEFAULT_CONFIG,{codex,claude} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});

  const a=await window(home,configHome,await processIdentity(process.pid));
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'isolated-inbox',epoch:'endpoint-104',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true}}));
  const x=store.register(registration('codex','other',{cwd:configHome})),pair=store.pair(c.id,x.id),binding=store.bindings.current(c.id)!;
  const actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  store.accept(pair,x,'私有正文不得进入快通道','private-body');
  broker.deliveryHealth.enqueue(pair.id,c.id,{id:'pending-read',message:'通知正文只在最终准备时生成',state:'pending'});
  const transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
  for(const method of ['messages','messagesFor','pending'] as const)t.mock.method(store,method,()=>{throw Error('快通道不得物化消息正文');});
  const questionRead=t.mock.method(store,'questions',()=>{throw Error('状态投影不得物化问答');});
  const nativeHealth={turnId:'native-turn',lastProgressAt:Date.now()-1000,lastEventAt:Date.now()-1000,state:'running',tools:[]};
  const response=await send(transport,request(transport,'status',{nativeHealth}));assert.equal(response.status,200);
  assert.equal(store.endpoint(c.id)?.nativeHealth?.turnId,'native-turn');assert.equal(store.endpoint(c.id)?.nativeHealth?.source,'native-mod');
  const value=await response.json() as any;assert.equal(value.paired,true);assert.equal(value.self.id,c.id);assert.equal(value.pending,undefined);assert.equal(JSON.stringify(value).includes('私有正文'),false);
  questionRead.mock.restore();
  const monitor=await send(transport,request(transport,'monitor'));assert.equal(monitor.status,200);
  assert.deepEqual(await monitor.json(),{notices:[{id:'pending-read',tier:3,wake:false}]});
  assert.equal(broker.deliveryHealth.get(pair.id,c.id,'pending-read')?.state,'pending','HTTP 响应丢失不能令原有回退路径丢失通知信号');
  assert.deepEqual(await (await send(transport,request(transport,'monitor'))).json(),{notices:[{id:'pending-read',tier:3,wake:false}]});
  assert.equal(store.endpoint(c.id)?.nativeHealth?.lastProgressAt,nativeHealth.lastProgressAt,'只读时钟和心跳不能重置原生进展');
  const official=path.join(configHome,'sessions',a.pid+'.json');
  writeFileSync(official,JSON.stringify({...a.record,sessionId:'same-pid-new-session'}),'utf8');
  await assert.rejects(broker.dispatch('health.monitor',{actor,notice_id:'pending-read',admit:true}),{code:'session_changed'});
  assert.equal(broker.deliveryHealth.get(pair.id,c.id,'pending-read')?.admitted,undefined,'同 PID 切换会话后，旧 actor 的下一次领取必须重新核验官方记录');
  await assert.rejects(acknowledgeRuntimeNotice(home,'claude',a.actor.sessionId,{pid:a.pid,procStart:a.record.procStart},'pending-read','submitted'),{code:'session_changed'});
  assert.equal(broker.deliveryHealth.get(pair.id,c.id,'pending-read')?.state,'pending','旧会话的迟到确认不能消费当前窗口的通知');
  writeFileSync(official,JSON.stringify(a.record),'utf8');
  const endpoint=store.endpoint(c.id)!;store.deactivate(c.id,endpoint.epoch);store.saveEndpoint({...endpoint,epoch:'replacement-endpoint'});
  assert.equal((await send(transport,request(transport,'status'))).status,401);
  const next=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
  store.saveEndpoint({...store.endpoint(c.id)!,modRevision:'1234567890abcdef'});
  assert.equal((await send(next,request(next,'monitor'))).status,401);
});

test('三成员房间的 Mod 状态按当前窗口报告过期，稳定后只接受一次同代次重载尝试',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter(),claude=new FakeAdapter();
  const agyAdapter=new AgyAdapter(home,{},async()=>{throw new Error('此夹具不会启动原生后台。');});
  const broker=new Broker(store,{...DEFAULT_CONFIG,agyRooms:false},{codex,claude,agy:agyAdapter} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const old='a'.repeat(16),native=await processIdentity(process.pid),a=await window(home,configHome,native,old);
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'room-inbox',epoch:'first',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true,modVersion:'0.0.1',modRevision:old}}));
  const x=store.register(registration('codex','room-member',{cwd:configHome}));
  const agy=store.placeholder('agy',configHome),room=store.rooms.create([c.id,x.id,agy.id]);
  broker.installRoomSupport();
  assert.equal(store.legacyPairFor(c.id),undefined);
  const binding=store.bindings.current(c.id)!,actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  const open=(credential=a.credential)=>broker.dispatch('mod.read.open',{actor,credential}) as Promise<ModReadTransport>;
  type Status={room_id:string;members:unknown[];self:{id:string};integrationIssues:{code:string;peerId:string}[];integrationAction?:ReloadAction;
    integrationReloadOutcome?:{kind:string;human_message:string;model_message?:string}};
  const read=async(transport:ModReadTransport)=>{
    const response=await send(transport,request(transport,'status'));
    assert.equal(response.status,200);
    return await response.json() as Status;
  };
  const report=(action:ReloadAction,target=action.targetRevision,update?:ReloadUpdate)=>broker.dispatch('mod.reload.attempt',{
    actor:{...actor,callId:randomUUID()},attempt_id:action.attemptId,target_revision:target,update});
  const ownStale=(status:Status)=>status.integrationIssues.filter(issue=>issue.code==='mod_stale').map(issue=>issue.peerId);
  const original=await open(),initial=await read(original);
  assert.equal(initial.room_id,room.id);assert.equal(initial.members.length,3);assert.equal(initial.self.id,c.id);
  assert.deepEqual(ownStale(initial),[c.id]);assert.equal(initial.integrationAction,undefined);
  const initialFallback=await broker.dispatch('status',{actor}) as Status;
  assert.deepEqual(ownStale(initialFallback),[c.id],'备用状态同样支持本窗口的手动重载工具');
  assert.equal(initial.integrationReloadOutcome?.kind,'pending');
  assert.ok(initial.integrationReloadOutcome?.human_message);
  assert.deepEqual(initialFallback.integrationReloadOutcome,initial.integrationReloadOutcome);
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  const previous=(await read(original)).integrationAction!;
  assert.equal(previous.targetRevision,MOD_REVISION);
  assert.deepEqual((await broker.dispatch('status',{actor,heartbeat:true}) as Status).integrationAction,previous);
  assert.deepEqual((await read(original)).integrationAction,previous);
  await assert.rejects(report(previous,'b'.repeat(16)),{code:'reload_attempt_stale'});

  const endpoint=store.endpoint(c.id)!;
  store.deactivate(c.id,endpoint.epoch);store.saveEndpoint({...endpoint,epoch:'second'});
  await assert.rejects(report(previous),{code:'reload_attempt_stale'});
  const current=await open();
  assert.equal((await read(current)).integrationAction,undefined,'新端点从自己的首次核验开始计时');
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  const offer=(await read(current)).integrationAction!;
  assert.notEqual(offer.attemptId,previous.attemptId);
  await assert.rejects(report(previous),{code:'reload_attempt_stale'});

  const installed=await window(home,configHome,native,MOD_REVISION);
  const {modVersion:_previousVersion,...registeredEndpoint}=store.endpoint(c.id)!;
  store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{...registeredEndpoint,modRevision:MOD_REVISION}}));
  assert.equal(store.endpoint(c.id)?.modVersion,undefined,'当前修订号的登记不能继承旧修订号的包版本');
  const loaded=await read(await open(installed.credential));
  assert.deepEqual(ownStale(loaded),[]);assert.equal(loaded.integrationAction,undefined);
  assert.deepEqual(ownStale(await broker.dispatch('status',{actor}) as Status),[]);
  await assert.rejects(report(offer),{code:'reload_attempt_stale'});
  store.saveEndpoint({...store.endpoint(c.id)!,modRevision:old});
  const rollback=await window(home,configHome,native,old),transport=await open(rollback.credential);
  const late=await read(transport);
  assert.deepEqual(ownStale(late),[]);assert.equal(late.integrationAction,undefined,'旧环境的迟到心跳不能将当前修订降级');
  t.mock.timers.tick(121_000);
  const stale=await read(transport);
  assert.deepEqual(ownStale(stale),[c.id]);assert.equal(stale.integrationAction,undefined);
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  const ready=(await read(transport)).integrationAction!;
  assert.notEqual(ready.attemptId,offer.attemptId);
  await assert.rejects(report(offer),{code:'reload_attempt_stale'});
  const completed_at=Date.now();
  assert.deepEqual(await report(ready,MOD_REVISION,{kind:'reserve',completed_at}),{recorded:true});
  assert.deepEqual(await report(ready,MOD_REVISION,{kind:'unavailable',completed_at,text:"/reload-plugins isn't available over a remote connection in this session."}),{recorded:true});
  await assert.rejects(report(ready),{code:'reload_attempt_stale'});
  const refusal=await read(transport),fallback=await broker.dispatch('status',{actor,heartbeat:true}) as Status;
  assert.equal(refusal.integrationAction,undefined);
  assert.equal(refusal.integrationReloadOutcome?.kind,'unavailable');
  assert.match(refusal.integrationReloadOutcome!.human_message,/这个 Claude 会话不支持插件自动重载/);
  assert.match(refusal.integrationReloadOutcome!.model_message!,/does not support automatic plugin reload/);
  assert.doesNotMatch(refusal.integrationReloadOutcome!.human_message,/远程/);
  assert.deepEqual(fallback.integrationReloadOutcome,refusal.integrationReloadOutcome);
});

test('Mod 缺失原生接口或收到无效响应时回退，不改写业务上下文',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  for(const kind of ['missing-http','missing-clock','invalid-response']){
    const context={sessionId:'original',binding:{key:'window',epoch:'epoch'}};
    const transport={url:'http://127.0.0.1:1/mod-read',id:'a'.repeat(64),secret:'b'.repeat(64),bindingEpoch:'epoch'};
    const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),...(kind==='missing-clock'?{}:{sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)})},
      ...(kind==='missing-http'?{}:{http:{fetch:async()=>({status:200,text:'invalid-json'})}})};
    await native.prepareRead(sdk,context,async()=>({credential:{id:'c'.repeat(64),secret:'d'.repeat(64)}}));native.attachRead(context,transport);
    assert.deepEqual(await native.smallRead(sdk,context,'status',async()=>true),{handled:false},kind);
    assert.deepEqual(context,{sessionId:'original',binding:{key:'window',epoch:'epoch'}});
  }
});

test('Mod 响应按 UTF-8 字节限额，边界可读且超限后安静回退',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  const limit=32*1024,overhead=Buffer.byteLength(JSON.stringify({text:''})),budget=limit-overhead;
  const boundary='中'.repeat(Math.floor(budget/3))+'x'.repeat(budget%3);
  for(const [value,accepted]of [[boundary,true],['x'.repeat(budget+1),false],[boundary+'中',false]] as const){
    const text=JSON.stringify({text:value}),context={sessionId:'original',binding:{key:'window',epoch:'epoch'}};
    const transport={url:'http://127.0.0.1:1/mod-read',id:'a'.repeat(64),secret:'b'.repeat(64),bindingEpoch:'epoch'};
    let requests=0,validated=0;
    const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},http:{fetch:async(_url:string,options:RequestInit)=>{
      requests++;assert.equal((options.headers as Record<string,string>).Authorization,'Bearer '+transport.secret);
      return{status:200,text};
    }}};
    await native.prepareRead(sdk,context,async()=>({credential:{id:'c'.repeat(64),secret:'d'.repeat(64)}}));native.attachRead(context,transport);
    const result=await native.smallRead(sdk,context,'status',async()=>{validated++;return true;});
    assert.equal(result.handled,accepted);assert.equal(validated,accepted?1:0);
    if(accepted)assert.equal(result.value.text,value);
    else{assert.deepEqual(result,{handled:false});assert.deepEqual(await native.smallRead(sdk,context,'status',async()=>true),{handled:false});}
    assert.equal(requests,1);assert.deepEqual(context,{sessionId:'original',binding:{key:'window',epoch:'epoch'}});
  }
});

test('Mod 快速读取与完整 status 的成员事实同源，状态栏读取的字段两条路径一致',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter(),claude=new FakeAdapter(),broker=new Broker(store,DEFAULT_CONFIG,{codex,claude} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const a=await window(home,configHome,await processIdentity(process.pid));
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'isolated-inbox',epoch:'endpoint-105',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true}}));
  const x=store.register(registration('codex','other',{cwd:configHome})),pair=store.pair(c.id,x.id),binding=store.bindings.current(c.id)!;
  const actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  store.setSetting('codexRecycleUserLine:'+c.id,{pairId:pair.id,incidentId:'stuck-1',line:'卡住会话的处理结果'});
  const transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;

  const fast=await (await send(transport,request(transport,'status'))).json() as any,full=JSON.parse(JSON.stringify(broker.status(actor)));

  for(const role of ['self','partner'])for(const field of ['state','enabled','owner','hosting','delivery_wait','delivery_mode','context_state','claude_auto_mode','recovery','partner_profile','permission_change','completion_guard'])
    assert.deepEqual(fast[role][field],full[role][field],role+'.'+field);
  assert.ok(fast.partner.partner_profile&&fast.self.enabled===true&&full.partner.enabled===true);
  assert.equal(full.partner.partner_profile.permission_change,undefined,'权限改动放在成员顶层，与读取方一致');
  assert.deepEqual(fast.stuck_session_result,{id:'stuck-1',line:'卡住会话的处理结果'});assert.deepEqual(full.stuck_session_result,fast.stuck_session_result);
  assert.ok(Buffer.byteLength(JSON.stringify(fast))<32*1024);
});

test('一份托管记录无法核验时全局状态和 Mod 只标记该成员未知，其他成员继续可读',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter(),claude=new FakeAdapter(),broker=new Broker(store,DEFAULT_CONFIG,{codex,claude} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const a=await window(home,configHome,await processIdentity(process.pid));
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'isolated-inbox',epoch:'endpoint-106',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true}}));
  const x=store.register(registration('codex','other',{cwd:configHome}));store.pair(c.id,x.id);
  const binding=store.bindings.current(c.id)!,actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  const transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
  writeFileSync(claudeChildFile(home,c.id),'{"private":"不能进入状态的原始内容','utf8');
  const global=broker.status() as any,unavailable=global.peers.find((peer:any)=>peer.id===c.id),available=global.peers.find((peer:any)=>peer.id===x.id);
  assert.equal(unavailable.state,'unknown');assert.equal(unavailable.diagnosticUnavailable,true);assert.equal(available.state,x.state);assert.equal(available.diagnosticUnavailable,undefined);
  const response=await send(transport,request(transport,'status'));assert.equal(response.status,200);
  const fast=await response.json() as any,full=broker.status(actor) as any;
  for(const view of [fast,full]){assert.equal(view.self.state,'unknown');assert.equal(view.self.diagnosticUnavailable,true);assert.equal(view.partner.state,x.state);assert.equal(view.partner.diagnosticUnavailable,undefined);}
  assert.equal(store.peer(c.id).state,c.state,'诊断未知不能改写已存成员状态');
  assert.equal(JSON.stringify({global,fast,full}).includes('不能进入状态的原始内容'),false);
  assert.ok(store.events(0,1000).some(event=>event.type==='pump.failed'&&(event.data as {stage:string}).stage==='member_facts:'+c.id));
});

test('Mod 本人输入票据：并发重开只换一次，换密钥即撤旧读取通道，读取通道打开时记下绑定代次，时钟回拨不放大等待',async t=>{
  const read=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const sdk={env:{get:async()=>undefined}};let opens=0,release!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve);
  const open=async()=>{opens++;if(opens===2)await gate;return{credential:{id:'a'.repeat(64),secret:String(opens).repeat(64)},composer:true};};
  const context={sessionId:'renew',binding:{key:'key',epoch:'E1'}};
  await read.prepareRead(sdk,context,open);assert.equal(opens,1);
  const transport={url:'http://127.0.0.1:1/mod-read',id:'b'.repeat(64),secret:'c'.repeat(64),bindingEpoch:'E1'};
  read.attachRead(context,transport);
  const state=await read.prepareRead(sdk,context,open);assert.equal(state.composerEpoch,'E1','打开读取通道时记下后台钉住的绑定代次');

  const first=read.prepareRead(sdk,context,open,{renew:true,force:true}),second=read.prepareRead(sdk,context,open,{renew:true,force:true});
  await new Promise(resolve=>setImmediate(resolve));release();await Promise.all([first,second]);
  assert.equal(opens,2,'并发重开共用同一次重开');
  assert.equal(state.credential.secret,'2'.repeat(64));assert.equal(state.transport,undefined,'同一编号换了密钥也算新票据，旧读取通道作废');
});
