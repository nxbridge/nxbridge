import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {lstatSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import childProcess from 'node:child_process';
import {once} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {Store} from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {writeConfiguration} from '../config/configuration.js';
import {childCall,claudeChild,ensureClaudeChild,stopClaudeChild,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {ensureHome} from '../ipc/home.js';
import {liveProcess,processIdentity,type ProcessIdentity} from '../process/process.js';
import {delay} from '../shared/time.js';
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
  process.title='claude';
  const home=process.env.CLAUDE_CONFIG_DIR,mode=path.join(home,'native-mode'),stat=fs.readFileSync('/proc/self/stat','utf8');
  fs.mkdirSync(path.join(home,'sessions'),{recursive:true});
  fs.writeFileSync(path.join(home,'sessions',process.pid+'.json'),JSON.stringify({sessionId:value('--resume')??value('--session-id'),cwd:process.cwd(),pid:process.pid,procStart:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],messagingSocketPath:value('--messaging-socket-path')??path.join(home,'inbox.sock')}));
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

const wrapperSource=(native:string)=>String.raw`
const {spawn}=require('node:child_process'),fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2),child=spawn(process.execPath,[${JSON.stringify(native)},...args],{stdio:'inherit'});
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

async function managedWorker(t:TestContext,wrapped=false){
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude'),store=new Store(':memory:');
  const sessionId='00000000-0000-4000-8000-0000000000b1',native=path.join(temp.directory,'claude.cjs'),wrapper=path.join(temp.directory,'wrapper.cjs');
  await ensureHome(home);writeFileSync(native,nativeSource,'utf8');writeFileSync(wrapper,wrapperSource(native),'utf8');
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
  return{home,configHome,peer,
    start:()=>ensureClaudeChild(home,config,peer),
    next:(mode:string)=>writeFileSync(path.join(configHome,'native-mode'),mode,'utf8'),
    call:(method:'status'|'interrupt',record:ClaudeChildRecord)=>childCall<WorkerStatus>(home,record,method)};
}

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
