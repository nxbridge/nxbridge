import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {existsSync,lstatSync,mkdirSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import childProcess from 'node:child_process';
import {once} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {Store} from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {writeConfiguration} from '../config/configuration.js';
import {childCall,claudeChild,ensureClaudeChild,stopClaudeChild,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {ClaudeAdapter,type ClaudeReleaseGeneration} from '../hosts/claude/adapter.js';
import {saveClaudeBackground} from '../hosts/claude/claude-capability.js';
import {NATIVE_RESUME_HANDBACK,nativeOwnership,saveNativeOwnership} from '../process/owned-native.js';
import {ensureHome} from '../ipc/home.js';
import {liveProcess,processIdentity,type ProcessIdentity} from '../process/process.js';
import {delay} from '../shared/time.js';
import type {BridgeConfig} from '../types.js';
import {temporaryDirectory} from './support/temporary.js';


const linux={skip:process.platform!=='linux',timeout:90000};
const LINE_LIMIT=2*1024*1024;
type WorkerStatus=ClaudeChildRecord&{outputDropped?:{count:number;at:number}};




const nativeSource=String.raw`
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const args=process.argv.slice(2),value=flag=>{const at=args.indexOf(flag);return at<0?undefined:args[at+1];};
if(args.includes('--version'))process.stdout.write('2.1.328 (Claude Code)\n');
else if(args.includes('--nxbridge-capability-probe')){process.stderr.write("error: unknown option '--nxbridge-capability-probe'\n");process.exitCode=1;}
else{
  const home=process.env.CLAUDE_CONFIG_DIR,mode=path.join(home,'native-mode'),stat=fs.readFileSync('/proc/self/stat','utf8');
  fs.mkdirSync(path.join(home,'sessions'),{recursive:true});
  const registration=JSON.stringify({sessionId:value('--resume')??value('--session-id'),cwd:process.cwd(),pid:process.pid,procStart:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],messagingSocketPath:value('--messaging-socket-path')??path.join(home,'inbox.sock')});
  const file=path.join(home,'sessions',process.pid+'.json'),hold=path.join(home,'hold-registration');
  if(fs.existsSync(hold)){
    fs.writeFileSync(file,fs.readFileSync(hold,'utf8')==='empty'?'':registration.slice(0,-1));
    const publishing=setInterval(()=>{if(!fs.existsSync(hold)){fs.writeFileSync(file,registration);clearInterval(publishing);}},10);
  }else fs.writeFileSync(file,registration);
  process.title='claude';
  const reply=id=>JSON.stringify({type:'control_response',response:{subtype:'success',request_id:id,response:{}}})+'\n';
  readline.createInterface({input:process.stdin}).on('line',line=>{
    const message=JSON.parse(line);if(message.type!=='control_request')return;
    let next='';try{next=fs.readFileSync(mode,'utf8');fs.rmSync(mode);}catch{}
    if(next==='close-stdin'){process.stdout.write(reply(message.request_id));setImmediate(()=>{process.stdin.destroy();fs.closeSync(0);});return;}
    const length=Number(/^line:(\d+)$/.exec(next)?.[1]??0);
    if(!length){process.stdout.write(reply(message.request_id));return;}
    const head=JSON.stringify({type:'result',subtype:'success',is_error:false,uuid:'line-'+length,pad:''}).slice(0,-2);
    process.stdout.write(JSON.stringify({type:'keep_alive'})+'\n'+head+'x'.repeat(length-head.length-2)+'"}\n'+reply(message.request_id));
  });
  setInterval(()=>{},60000);
}
`;

const wrapperSource=(native:string,configHome?:string)=>String.raw`
const {spawn}=require('node:child_process'),fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2),configHome=${JSON.stringify(configHome)},child=spawn(process.execPath,[${JSON.stringify(native)},...args],{
  stdio:'inherit',env:configHome?{...process.env,CLAUDE_CONFIG_DIR:configHome}:process.env,
});
if(!args.includes('--input-format'))child.on('exit',code=>{process.exitCode=code??1;});
else{
  const file=path.join(process.env.CLAUDE_CONFIG_DIR,'wrapper-sigterm');let received=0;
  process.on('SIGTERM',()=>{fs.writeFileSync(file,String(++received));if(received===1)setTimeout(()=>process.exit(0),1500);});
  setInterval(()=>{},60000);
}
`;

async function gone(identity?:Pick<ProcessIdentity,'pid'|'startedAt'>):Promise<boolean>{
  if(!identity||!liveProcess(identity.pid))return true;
  try{const current=await processIdentity(identity.pid);return current.startedAt!==identity.startedAt||['Z','X'].includes(current.state??'');}catch{return true;}
}
async function until(check:()=>boolean|Promise<boolean>,label:string,timeout=15000):Promise<void>{
  const end=Date.now()+timeout;while(!await check()){assert.ok(Date.now()<end,label);await delay(50);}
}

async function managedWorker(t:TestContext,wrapped=false,rewriteHome=false){
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude'),store=new Store(':memory:');
  const otherHome=path.join(temp.directory,'另一个 Claude');
  const sessionId='00000000-0000-4000-8000-0000000000b1',native=path.join(temp.directory,'claude.cjs'),wrapper=path.join(temp.directory,'wrapper.cjs');
  await ensureHome(home);writeFileSync(native,nativeSource,'utf8');writeFileSync(wrapper,wrapperSource(native,rewriteHome?otherHome:undefined),'utf8');
  mkdirSync(path.join(configHome,'projects','fixture'),{recursive:true});
  writeFileSync(path.join(configHome,'projects','fixture',sessionId+'.jsonl'),JSON.stringify({type:'user',version:'2.1.328',sessionId})+'\n','utf8');

  const command=[process.execPath,wrapped?wrapper:native];
  writeConfiguration(home,[{key:'hosts.claude.command',value:command},{key:'hosts.claude.home',value:configHome}],'setup');
  const config={...DEFAULT_CONFIG,claudeHome:configHome,claudeCommand:command},peer={...store.placeholder('claude',home),sessionId};
  t.after(async()=>{
    const record=claudeChild(home,peer.id);
    for(const identity of [record?.native,record?.wrapper,record?.worker])if(identity&&!await gone(identity))try{process.kill(identity.pid,'SIGKILL');}catch{}
    store.close();await temp.cleanup();
  });
  return{home,configHome,config,peer,otherHome,
    start:()=>ensureClaudeChild(home,config,peer),
    holdRegistration:(publication:'empty'|'partial'='partial')=>writeFileSync(path.join(configHome,'hold-registration'),publication,'utf8'),
    publishRegistration:()=>unlinkSync(path.join(configHome,'hold-registration')),
    next:(mode:string)=>writeFileSync(path.join(configHome,'native-mode'),mode,'utf8'),
    call:(method:'status'|'interrupt',record:ClaudeChildRecord)=>childCall<WorkerStatus>(home,record,method)};
}

test('恢复包装器改写原生配置目录时，不认领其中同一会话的登记',linux,async t=>{
  const {home,config,configHome,otherHome,peer}=await managedWorker(t,true,true),adapter=new ClaudeAdapter(config,home);
  t.after(()=>adapter.close());
  const relativeHistory=path.join('projects','fixture',peer.sessionId+'.jsonl');
  mkdirSync(path.join(otherHome,'projects','fixture'),{recursive:true});
  const history=readFileSync(path.join(configHome,relativeHistory),'utf8');
  writeFileSync(path.join(otherHome,relativeHistory),history,'utf8');
  const observation={version:1 as const,id:'原生恢复回执',home,peerId:peer.id,configHome,sessionId:peer.sessionId,
    phase:'failed' as const,failure:NATIVE_RESUME_HANDBACK+'测试交接',handle:'fedcba98',createdAt:Date.now()};
  saveNativeOwnership(observation);
  saveClaudeBackground(home,config,{available:false,checkedAt:Date.now()});
  await assert.rejects(adapter.wake(peer,undefined,undefined,undefined,{configHome}),{code:'original_home_changed'});
  const failed=claudeChild(home,peer.id);
  assert.equal(failed?.phase,'failed');assert.equal(failed.sessionId,peer.sessionId);assert.equal(failed.configHome,configHome);
  assert.equal(failed.registration,undefined);assert.equal(nativeOwnership(home,peer.id),undefined);
  assert.ok(failed.native);
  const rejectedRegistration=JSON.parse(readFileSync(path.join(otherHome,'sessions',failed.native.pid+'.json'),'utf8'));
  assert.equal(rejectedRegistration.sessionId,peer.sessionId);
  await until(async()=>await gone(failed.native)&&await gone(failed.wrapper)&&await gone(failed.worker),'应回收本次启动的 worker、包装器和原生子进程');
  assert.equal(readFileSync(path.join(configHome,relativeHistory),'utf8'),history);
  assert.equal(readFileSync(path.join(otherHome,relativeHistory),'utf8'),history);
});

for(const action of ['create','wake'] as const)test(`已交还的原生回执让位于新 worker，${action} 后可以按 worker 归属释放`,linux,async t=>{
  const f=await managedWorker(t),{home,config,configHome,peer}=f,adapter=new ClaudeAdapter(config,home);
  t.after(()=>adapter.close());
  saveClaudeBackground(home,config,{available:false,checkedAt:Date.now()});
  const observation={version:1 as const,id:'原生恢复回执',home,peerId:peer.id,configHome,sessionId:peer.sessionId,
    phase:'failed' as const,failure:NATIVE_RESUME_HANDBACK+'测试交接',handle:'fedcba98',createdAt:Date.now()};
  saveNativeOwnership(observation);
  t.mock.method(adapter,'list',async()=>assert.fail('未核验的原生句柄不能参与 worker 释放'));
  const refused=Error('成员资格已变化');
  const launch=(beforeLaunch?:()=>void)=>action==='create'?adapter.create(peer,beforeLaunch):adapter.wake(peer,undefined,undefined,beforeLaunch);
  await assert.rejects(launch(()=>{throw refused;}),error=>error===refused);
  assert.deepEqual(nativeOwnership(home,peer.id),observation);
  assert.equal(claudeChild(home,peer.id),undefined);
  await launch();
  const active=claudeChild(home,peer.id);
  assert.equal(active?.phase,'active');assert.equal(active.sessionId,peer.sessionId);
  assert.equal(nativeOwnership(home,peer.id),undefined);
  if(action==='wake')saveNativeOwnership(observation);
  await adapter.release(peer);
  assert.equal(claudeChild(home,peer.id)?.phase,'released');
  assert.equal(await gone(active.native),true);
});

for(const copiedHistory of [false,true])test(`worker 恢复沿用交接目录（${copiedHistory?'另一个目录也有相同会话':'只有原目录有会话'}）`,linux,async t=>{
  const {home,config,configHome,peer}=await managedWorker(t),otherHome=path.join(path.dirname(configHome),'另一个 Claude');
  mkdirSync(path.join(otherHome,'projects','fixture'),{recursive:true});
  const history=path.join(otherHome,'projects','fixture',peer.sessionId+'.jsonl'),copy='另一份会话历史\n';
  if(copiedHistory)writeFileSync(history,copy,'utf8');
  const observation={version:1 as const,id:'原生恢复回执',home,peerId:peer.id,configHome,sessionId:peer.sessionId,
    phase:'failed' as const,failure:NATIVE_RESUME_HANDBACK+'测试交接',handle:'fedcba98',createdAt:Date.now()};
  saveNativeOwnership(observation);
  const adapterConfig:BridgeConfig={...config,claudeHome:otherHome},adapter=new ClaudeAdapter(adapterConfig,home);
  t.after(()=>adapter.close());
  saveClaudeBackground(home,adapterConfig,{available:false,checkedAt:Date.now()});
  const affinity={configHome,executable:process.execPath};
  const wake=()=>adapter.wake(peer,undefined,undefined,undefined,affinity);
  await assert.rejects(wake(),{code:'original_home_changed'});
  assert.deepEqual(nativeOwnership(home,peer.id),observation);
  assert.equal(claudeChild(home,peer.id),undefined);
  if(copiedHistory){

    await assert.rejects(adapter.create(peer),{code:'original_home_changed'});
    assert.deepEqual(nativeOwnership(home,peer.id),observation);
    assert.equal(claudeChild(home,peer.id),undefined);
  }
  assert.equal(existsSync(path.join(otherHome,'sessions')),false);

  const previousHome=process.env.CLAUDE_CONFIG_DIR;
  t.after(()=>{if(previousHome===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=previousHome;});
  process.env.CLAUDE_CONFIG_DIR=otherHome;
  adapterConfig.claudeHome=undefined;
  writeConfiguration(home,[{key:'hosts.claude.home'}],'setup');
  saveClaudeBackground(home,adapterConfig,{available:false,checkedAt:Date.now()});
  await wake();
  const active=claudeChild(home,peer.id);
  assert.equal(active?.phase,'active');assert.equal(active.sessionId,peer.sessionId);
  assert.equal(active.configHome,configHome);assert.equal(active.registration?.endpoint.configHome,configHome);
  assert.equal(nativeOwnership(home,peer.id),undefined);
  assert.equal(existsSync(path.join(otherHome,'sessions')),false);
  if(copiedHistory)assert.equal(readFileSync(history,'utf8'),copy);
  await adapter.release(peer);
  assert.equal(await gone(active.native),true);
});

for(const publication of ['empty','partial'] as const)test('原生登记先截断后补完时保留同一启动中的进程，完整后才采用：'+publication,linux,async t=>{
  const f=await managedWorker(t);f.holdRegistration(publication);
  const starting=f.start();let rejected:unknown;void starting.catch(error=>{rejected=error;});
  await until(()=>!!claudeChild(f.home,f.peer.id)?.native,'worker 未观察到原生身份');
  const before=claudeChild(f.home,f.peer.id)!;await delay(300);
  assert.equal(rejected,undefined);assert.equal(await gone(before.native),false);assert.equal(claudeChild(f.home,f.peer.id)?.phase,'starting');
  f.publishRegistration();const active=await starting;
  assert.equal(active.phase,'active');assert.equal(active.worker?.startedAt,before.worker?.startedAt);assert.equal(active.native?.startedAt,before.native?.startedAt);
  assert.equal((await stopClaudeChild(f.home,active)).phase,'released');
});

test('原生登记一直未写完时只等待原十八秒预算，随后明确失败并回收本次启动',linux,async t=>{
  const f=await managedWorker(t);f.holdRegistration();
  const starting=f.start().then(()=>undefined,error=>error as {code?:string});
  await until(()=>!!claudeChild(f.home,f.peer.id)?.native,'worker 未观察到原生身份');
  const before=claudeChild(f.home,f.peer.id)!,began=performance.now(),error=await starting;
  assert.ok(error&&['claude_child_failed','claude_child_pending'].includes(error.code??''));
  assert.ok(performance.now()-began>=15000,'一次半条登记不能直接终止原生进程');
  await until(()=>claudeChild(f.home,f.peer.id)?.phase==='failed','登记超时后未发布明确失败',10000);
  assert.ok(claudeChild(f.home,f.peer.id)?.error?.includes('完整的会话登记'));
  await until(()=>gone(before.native),'超时失败后未回收本次原生进程');
});

test('等待原生登记时仍能接管停止，迟到读取不能覆盖 handoff 或拖住 worker',linux,async t=>{
  const f=await managedWorker(t);f.holdRegistration('empty');
  const starting=f.start().then(()=>undefined,error=>error as {code?:string});
  await until(()=>!!claudeChild(f.home,f.peer.id)?.native,'worker 未观察到原生身份');
  const before=claudeChild(f.home,f.peer.id)!,handoff='startup-handoff';
  assert.equal((await stopClaudeChild(f.home,before,handoff)).phase,'handoff');
  assert.equal(await gone(before.worker),true);assert.equal(await gone(before.native),true);
  const result=await starting;assert.equal(result?.code,'claude_child_pending');
  const after=claudeChild(f.home,f.peer.id)!;assert.equal(after.phase,'handoff');assert.equal(after.handoffId,handoff);
});

test('原生关闭输入管道后控制写入只让本次请求失败，worker 继续服务并能停止原生进程',linux,async t=>{
  const f=await managedWorker(t),record=await f.start();
  assert.equal(record.phase,'active');
  f.next('close-stdin');await f.call('interrupt',record);
  await until(()=>{try{lstatSync(`/proc/${record.native!.pid}/fd/0`);return false;}catch{return true;}},'原生替身未关闭输入管道');

  await assert.rejects(f.call('interrupt',record));
  const status=await f.call('status',record);
  assert.equal(status.phase,'active');assert.equal(await gone(record.native),false);
  const stopped=await stopClaudeChild(f.home,status);
  assert.equal(stopped.phase,'released');assert.equal(await gone(record.native),true);assert.equal(await gone(record.worker),true);
});

test('精确退役请求由真实 worker 核验启动与进程代次，再确认原生子进程完整退出',linux,async t=>{
  const f=await managedWorker(t),record=await f.start(),adapter=new ClaudeAdapter(f.config,f.home);
  t.after(()=>adapter.close());
  const generation:ClaudeReleaseGeneration={kind:'child',peerId:f.peer.id,sessionId:record.sessionId,configHome:record.configHome!,
    address:record.address,launchId:record.launchId!,bootId:record.bootId,worker:record.worker!,native:record.native!,wrapper:record.wrapper};
  for(const expected of [{...generation,launchId:'obsolete-launch'},{...generation,native:{...generation.native,startedAt:'obsolete-generation'}}]){
    await assert.rejects(childCall(f.home,record,'stop',{expected}),{code:'process_record_changed'});
    assert.equal((await f.call('status',record)).phase,'active');
    assert.equal(await gone(record.native),false);
  }
  let settled=0;
  await adapter.release(f.peer,undefined,{generation,guard:()=>{},settled:()=>{settled++;}});
  assert.equal(settled,1);assert.equal(claudeChild(f.home,f.peer.id)?.phase,'released');
  assert.equal(await gone(record.native),true);assert.equal(await gone(record.worker),true);
});

test('超过上限的原生输出行只丢弃该行，同一分块里紧随的控制回执和后续流照常处理',linux,async t=>{
  const f=await managedWorker(t),record=await f.start();
  const emit=async(length:number)=>{f.next('line:'+length);await f.call('interrupt',record);return f.call('status',record);};

  for(const length of [LINE_LIMIT-16,LINE_LIMIT])assert.equal((await emit(length)).health?.turnId,'line-'+length);
  for(const [index,length] of [LINE_LIMIT+1,3*LINE_LIMIT].entries()){
    const status=await emit(length);
    assert.equal(status.health?.turnId,'line-'+LINE_LIMIT,'超限行不能被部分解析');
    assert.equal(status.outputDropped?.count,index+1);assert.equal(status.error,undefined,'丢弃记录不能变成常驻错误');
  }
  await f.call('interrupt',record);
  assert.equal((await stopClaudeChild(f.home,await f.call('status',record))).phase,'released');
});

test('原生进程先退出时由巡检独占回收，拒绝并发接管并保留失败退出码',linux,async t=>{
  const spawn=childProcess.spawn;let workerExit:ReturnType<typeof once>|undefined;
  t.mock.method(childProcess,'spawn',(...args:any[])=>{
    const child=Reflect.apply(spawn,childProcess,args) as ReturnType<typeof spawn>;
    if(Array.isArray(args[1])&&args[1].includes('claude-worker'))workerExit=once(child,'close');
    return child;
  });syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  const f=await managedWorker(t,true),record=await f.start();
  assert.ok(record.wrapper&&record.native&&record.wrapper.pid!==record.native.pid&&workerExit);
  f.next('line:1000');await f.call('interrupt',record);
  const {health}=await f.call('status',record);assert.ok(health);
  process.kill(record.native!.pid,'SIGKILL');
  const signals=path.join(f.configHome,'wrapper-sigterm');
  await until(()=>{try{return readFileSync(signals,'utf8')==='1';}catch{return false;}},'巡检未开始回收原生包装器');
  await assert.rejects(childCall(f.home,record,'stop',{handoffId:'concurrent-stop',idle:{native:record.native,lastEventAt:health.lastEventAt}}),{code:'claude_child_stopping'});
  await until(()=>gone(record.worker),'worker 未在原生退出后结束',20000);
  assert.deepEqual(await workerExit,[1,null]);
  assert.equal(readFileSync(signals,'utf8'),'1');
  assert.equal(claudeChild(f.home,f.peer.id)?.phase,'failed');
});
