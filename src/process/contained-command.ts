import {embeddedSource} from "../shared/embedded-source.js";
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { windowsHookIdentityHelper } from './windows/windows-hook-identity.js';
import {BridgeError} from '../shared/errors.js';
import { bridgeHome } from '../shared/local-paths.js';
import { rotateLog } from '../storage/logs.js';
import { posixSupervisorSource, type NativeProcessExit } from './posix/posix-supervisor.js';
import {remainingTime} from '../shared/time-budget.js';

const failures=new WeakMap<ChildProcess,Error>();
const exits=new WeakMap<ChildProcess,NativeProcessExit>();
const startedChildren=new WeakSet<ChildProcess>();
type CommandRole='command'|'hook-trust'|'codex-config'|'version'|'agy'|'agy-usage'|'agy-plugin'|'agy-login'|'claude-inbox';
const starts=new Map<CommandRole,number>();

export const controlCommandStarts=()=>Object.fromEntries(starts);
export const CONTAINED_COMMAND_EXIT_GRACE_MS=2000;
export const containedCommandFailure=(child:ChildProcess)=>failures.get(child);
export const containedCommandExit=(child:ChildProcess,code=child.exitCode,signal=child.signalCode):NativeProcessExit=>exits.get(child)??{code,signal};
const controlSurvivorLog=(home:string)=>path.join(home,'run','control-survivors.log');
export const rotateContainedCommandLog=(home:string)=>rotateLog(controlSurvivorLog(home),128*1024,1);
export function containedCommandStatus(home=bridgeHome()):{observedReapings:number;recent:unknown[]}{
  const file=controlSurvivorLog(home),events:unknown[]=[];
  for(const name of [file+'.1',file])try{for(const line of readFileSync(name,'utf8').split('\n').filter(Boolean))try{events.push(JSON.parse(line));}catch{}}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  return{observedReapings:events.length,recent:events.slice(-10)};
}
function receiveStatus(child:ChildProcess,stream:NodeJS.ReadWriteStream,home:string,command:string):void{
  let buffer='';stream.setEncoding('utf8');stream.on('error',()=>{});stream.on('data',chunk=>{
    buffer+=chunk;let at:number;while((at=buffer.indexOf('\n'))>=0){
    const line=buffer.slice(0,at);buffer=buffer.slice(at+1);
    try{
      const value=JSON.parse(line);
      if(value.kind==='started'){startedChildren.add(child);child.emit('command-spawn');}
      else if(value.kind==='exit')exits.set(child,{code:value.code,signal:value.signal});
      else if(value.kind==='survivors'){
        const event={at:Date.now(),command:path.basename(command),count:value.images.length,images:value.images},file=controlSurvivorLog(home);
        try{mkdirSync(path.dirname(file),{recursive:true});appendFileSync(file,JSON.stringify(event)+'\n','utf8');}catch(error){process.stderr.write('控制容器后代诊断写入失败：'+String(error)+'\n');}
      }
      else{
        const code=process.platform==='win32'?({2:'ENOENT',3:'ENOENT',5:'EACCES',8:'ENOMEM',14:'ENOMEM',193:'ENOEXEC',206:'ENAMETOOLONG',740:'EACCES',1450:'EAGAIN'} as Record<number,string>)[value.code]??'UNKNOWN':value.code;
        failures.set(child,value.kind==='spawn'?Object.assign(Error(value.message),{code,syscall:'spawn '+value.command,nativeCode:value.code}):new BridgeError('host_ownership_unknown',value.message));
      }
      if(process.platform==='win32'||value.kind==='survivors'||value.kind==='ownership')stream.write('ok\n');
    }catch{failures.set(child,new BridgeError('host_ownership_unknown','控制容器返回了无效的启动状态。'));}
    }
  });
}


const posixCommandSource=                                 embeddedSource("javascript", `
import {spawn} from 'node:child_process';
import {Socket} from 'node:net';
const {command,args,grace,supervisorModule,role}=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8')),{supervise}=await import(supervisorModule);
process.title='nx-'+role;
const owner=new Socket({fd:3,readable:true,writable:true}),supervisor=supervise();
owner.on('end',()=>supervisor.stop());owner.on('error',()=>supervisor.stop());owner.resume();
const child=spawn(command,args,{stdio:[0,1,2]});
child.once('spawn',()=>owner.write(JSON.stringify({kind:'started'})+'\\n'));
child.once('error',error=>{owner.end(JSON.stringify({kind:'spawn',code:error.code,message:error.message,command})+'\\n',()=>owner.destroy());process.exitCode=125;});
child.once('exit',async(code,signal)=>{
 owner.write(JSON.stringify({kind:'exit',code,signal})+'\\n');
 if(supervisor.stopping)return;
 let images;try{images=await supervisor.settle(grace);}catch(error){owner.once('data',()=>supervisor.stop(0));owner.write(JSON.stringify({kind:'ownership',message:String(error)})+'\\n');return;}
 if(supervisor.stopping)return;
 if(images.length){owner.once('data',()=>supervisor.stop(0));owner.write(JSON.stringify({kind:'survivors',images})+'\\n');}
 else{owner.end(()=>{owner.destroy();if(signal){process.removeAllListeners(signal);process.kill(process.pid,signal);}else process.exitCode=code??1;});}
});
`);


export async function spawnContainedCommand(command:string,args:string[],options:SpawnOptions&{role?:CommandRole;home?:string;beforeSpawn?:()=>void|Promise<void>;deadline?:number}={}):Promise<ChildProcess>{
  const {home,beforeSpawn,deadline,role='command',...settings}=options;
  const launch=async(executable:string,argv:string[],spawnOptions:SpawnOptions)=>{
    const checked=beforeSpawn?.();if(checked)await checked;
    if(deadline!==undefined)remainingTime(deadline,Infinity);
    const child=spawn(executable,argv,spawnOptions);
    child.once('command-spawn',()=>starts.set(role,(starts.get(role)??0)+1));
    return child;
  };
  if(process.platform==='win32'){
    const helper=await windowsHookIdentityHelper(home,deadline===undefined?undefined:remainingTime(deadline,10000));
    const pipe='nxbridge-command-'+process.pid+'-'+randomUUID(),connections=new Set<net.Socket>();let child:ChildProcess|undefined;
    const server=net.createServer(socket=>{
      if(!child){socket.destroy();return;}
      connections.add(socket);receiveStatus(child,socket,home??bridgeHome(),command);socket.once('close',()=>connections.delete(socket));
    });
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen('\\\\.\\pipe\\'+pipe,resolve);});
    try{child=await launch(helper,['run',String(process.pid),pipe,command,...args],{...settings,windowsHide:true,shell:false});}
    catch(error){server.close();throw error;}
    child.once('close',()=>{for(const socket of connections)socket.destroy();server.close();});
    return child;
  }
  const encoded=Buffer.from(JSON.stringify({command,args,role,grace:CONTAINED_COMMAND_EXIT_GRACE_MS,supervisorModule:'data:text/javascript;base64,'+Buffer.from(posixSupervisorSource).toString('base64')})).toString('base64');
  const child=await launch(process.execPath,['--input-type=module','-e',posixCommandSource,encoded],{...settings,detached:true,stdio:['pipe','pipe','pipe','pipe'],shell:false});
  receiveStatus(child,child.stdio[3] as unknown as NodeJS.ReadWriteStream,home??bridgeHome(),command);return child;
}


export async function closeContainedCommand(child:ChildProcess,grace=1000+CONTAINED_COMMAND_EXIT_GRACE_MS):Promise<void>{
  if(child.exitCode!==null||child.signalCode!==null)return;
  await new Promise<void>((resolve,reject)=>{
    const force=setTimeout(()=>child.kill(),grace);
    const deadline=setTimeout(()=>{finish();reject(new BridgeError('process_stop_pending','控制容器尚未退出。'));},grace+5000);
    const finish=()=>{clearTimeout(force);clearTimeout(deadline);child.off('close',closed);};
    const closed=()=>{finish();resolve();};child.once('close',closed);child.stdin?.end();
  });
}

export async function executeContainedCommand(command:string,args:string[],options:{role?:CommandRole;input?:string;signal?:AbortSignal;cwd?:string;env?:NodeJS.ProcessEnv;home?:string;timeout:number;deadline?:number;maxBuffer:number;beforeSpawn?:()=>void|Promise<void>;onSpawn?:()=>void}):Promise<{stdout:string;stderr:string}>{
  let child:ChildProcess;
  try{child=await spawnContainedCommand(command,args,{role:options.role,cwd:options.cwd,env:options.env,home:options.home,beforeSpawn:options.beforeSpawn,deadline:options.deadline,stdio:['pipe','pipe','pipe']});}catch(error){throw Object.assign(Error('控制进程容器准备失败'),{ownershipError:error});}
  const stdout:Buffer[]=[],stderr:Buffer[]=[],sizes={stdout:0,stderr:0};
  let failure:Error|undefined,killed=false;
  const collect=(kind:'stdout'|'stderr',chunk:Buffer)=>{
    const remaining=options.maxBuffer-sizes[kind];
    if(chunk.length>remaining){
      failure=Object.assign(Error(kind+' maxBuffer exceeded'),{code:'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'});child.kill();killed=true;
      chunk=chunk.subarray(0,Math.max(0,remaining));
    }
    if(chunk.length){(kind==='stdout'?stdout:stderr).push(chunk);sizes[kind]+=chunk.length;}
  };
  child.stdout!.on('data',chunk=>collect('stdout',chunk));child.stderr!.on('data',chunk=>collect('stderr',chunk));child.stdin!.on('error',()=>{});child.stdin!.end(options.input);
  child.once('command-spawn',()=>options.onSpawn?.());
  const ended=new Promise<{stdout:string;stderr:string}>((resolve,reject)=>{
    child.once('error',error=>{failure=error;});
    child.once('close',(code,signal)=>{
      ({code,signal}=containedCommandExit(child,code,signal));
      const output={stdout:Buffer.concat(stdout,sizes.stdout).toString('utf8'),stderr:Buffer.concat(stderr,sizes.stderr).toString('utf8')};
      failure??=containedCommandFailure(child);
      if(!failure&&!startedChildren.has(child)&&code===125&&output.stderr.startsWith('nxbridge command ownership: '))failure=new BridgeError('host_ownership_unknown',output.stderr.trim());
      if(failure||code!==0||signal)reject(Object.assign(failure??Error('控制命令退出'),{...output,code:(failure as NodeJS.ErrnoException|undefined)?.code??code,signal,killed}));else resolve(output);
    });
  });
  void ended.catch(()=>{});
  const timeout=options.deadline===undefined?options.timeout:Math.max(1,Math.min(options.timeout,Math.floor(options.deadline-performance.now())));
  const timer=setTimeout(()=>{killed=true;failure??=Object.assign(Error('控制命令超时'),{code:'ETIMEDOUT'});child.kill();},timeout);
  const abort=()=>{killed=true;failure??=Error('控制命令已取消');child.kill();};
  if(options.signal?.aborted)abort();else options.signal?.addEventListener('abort',abort,{once:true});
  try{return await ended;}finally{clearTimeout(timer);options.signal?.removeEventListener('abort',abort);}
}
