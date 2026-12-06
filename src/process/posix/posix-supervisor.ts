import {embeddedSource} from "../../shared/embedded-source.js";
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import {mkdtempSync,lstatSync,unlinkSync,rmdirSync} from 'node:fs';
import {constants as osConstants,tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {BridgeError} from '../../shared/errors.js';
import {persistentSocketDirectory} from './persistent-socket-directory.js';
import {persistentSocketLocation} from '../../shared/local-paths.js';
import {normalizePsStart} from './posix-process.js';


export const posixSupervisorSource=                                 embeddedSource("javascript", `
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
const normalizePsStart=${normalizePsStart.toString()},execute=promisify(execFile);
const env={...process.env,LC_ALL:undefined,LC_TIME:'C',TZ:'UTC'};
const live=row=>row&&!/^[ZX]/.test(row.state);
function linuxIdentity(pid){
 try{
  const text=readFileSync('/proc/'+pid+'/stat','utf8'),open=text.indexOf('('),close=text.lastIndexOf(')'),fields=text.slice(close+2).trim().split(/\\s+/);
  if(open<0||close<open||Number(text.slice(0,open))!==pid||!/^\\d+$/.test(fields[19])||!/^\\d+$/.test(fields[2]))throw Error('无法解析进程身份');
  return {pid,group:Number(fields[2]),startedAt:fields[19],state:fields[0],image:text.slice(open+1,close)};
 }catch(error){if(['ENOENT','ESRCH'].includes(error.code))return;throw error;}
}
async function macIdentities(pids){
 let stdout;
 try{({stdout}=await execute('/bin/ps',['-ww','-p',pids.join(','),'-o','pid=,pgid=,stat=,lstart=,comm='],{env,encoding:'utf8',timeout:2000}));}
 catch(error){if(error.code===1&&!error.stdout?.trim()&&!error.stderr?.trim())return[];throw error;}
 return stdout.split('\\n').filter(line=>line.trim()).map(line=>{
  const row=/^\\s*(\\d+)\\s+(\\d+)\\s+(\\S+)\\s+([A-Z][a-z]{2}\\s+[A-Z][a-z]{2}\\s+\\d+\\s+\\d+:\\d+:\\d+\\s+\\d{4})\\s+(.+?)\\s*$/.exec(line);
  if(!row)throw Error('无法解析进程身份');
  return {pid:Number(row[1]),group:Number(row[2]),state:row[3],startedAt:normalizePsStart(row[4]),image:row[5].split('/').at(-1)};
 });
}
export async function identity(pid){return process.platform==='linux'?linuxIdentity(pid):(await macIdentities([pid])).find(row=>row.pid===pid);}
export function supervise(onTerminate,completionFile,beforeExit,beforeComplete) {
 let stopping=false,requested=false;
 const stop=(grace=2000)=>{
  if(stopping)return;stopping=true;

  const kill=()=>{beforeExit?.();process.kill(-process.pid,'SIGKILL');};
  if(!grace){kill();return;}
  const deadline=performance.now()+grace;
  process.kill(-process.pid,'SIGTERM');
  void settle(grace,true).then(async rows=>{
   if(rows.length){kill();return;}
   if(!completionFile)await beforeComplete?.(deadline-performance.now());

   if(completionFile)try{writeFileSync(completionFile,'',{flag:'wx',encoding:'utf8'});}catch(error){if(error.code!=='EEXIST')throw error;}
   process.exit(process.exitCode??0);
  }).catch(error=>{process.stderr.write(String(error)+'\\n');kill();});
 };
 const terminate=()=>{if(stopping||requested)return;requested=true;Promise.resolve().then(()=>onTerminate?.()).finally(()=>stop()).catch(error=>process.stderr.write(String(error)+'\\n'));};
 process.on('SIGTERM',terminate);process.on('SIGINT',terminate);
 const members=async()=>{
  const included=row=>live(row)&&row.group===process.pid&&row.pid!==process.pid;
  if(process.platform==='linux')return readdirSync('/proc').filter(name=>/^\\d+$/.test(name)).map(name=>linuxIdentity(Number(name))).filter(included);
  try{
   const {stdout}=await execute('/usr/bin/pgrep',['-g',String(process.pid)],{env,encoding:'utf8',timeout:2000});
   const pids=stdout.trim().split(/\\s+/).filter(value=>/^\\d+$/.test(value)).map(Number);
   return pids.length?(await macIdentities(pids)).filter(included):[];
  }catch(error){if(error.code===1&&!error.stdout?.trim()&&!error.stderr?.trim())return[];throw error;}
 };
 const settle=async(grace,draining=false)=>{
  const deadline=performance.now()+grace;let rows=await members();
  for(;;){
   if(stopping&&!draining)return[];if(!rows.length||performance.now()>=deadline)return rows.map(row=>row.image);
   await new Promise(resolve=>setTimeout(resolve,Math.min(50,Math.max(0,deadline-performance.now()))));
   const current=new Map((process.platform==='linux'?rows.map(row=>linuxIdentity(row.pid)):(await macIdentities(rows.map(row=>row.pid)))).filter(live).map(row=>[row.pid,row]));
   rows=rows.filter(row=>{const found=current.get(row.pid);return found?.startedAt===row.startedAt&&found.group===row.group;});

   if(!rows.length||performance.now()>=deadline)rows=await members();
  }
 };
 return{stop,settle,completion:file=>{completionFile=file;},get stopping(){return stopping;}};
}
`);

interface PosixSupervisor {stop:(grace?:number)=>void;settle:(grace:number)=>Promise<string[]>;completion:(file:string)=>void;readonly stopping:boolean}
let implementation:Promise<{supervise:(onTerminate?:()=>Promise<void>)=>PosixSupervisor}>|undefined,current:PosixSupervisor|undefined;
export async function supervisePosixGroup(onTerminate?:()=>Promise<void>):Promise<PosixSupervisor>{
  implementation??=import('data:text/javascript;base64,'+Buffer.from(posixSupervisorSource).toString('base64'));
  return current=(await implementation).supervise(onTerminate);
}

export interface NativeProcessExit {code:number|null;signal:NodeJS.Signals|null}
interface SupervisorMetadata {posixControl:string}
const exits=new WeakMap<ChildProcess,NativeProcessExit>(),metadata=new WeakMap<ChildProcess,SupervisorMetadata>();
export const posixSupervisorExit=(child:ChildProcess)=>exits.get(child);
export function posixSupervisorMetadata(child:ChildProcess):{posixControl?:string}{
  return metadata.get(child)??{};
}


export function cleanupPosixControl(home:string,address:string,legacyReceipt=false):void{
  if(process.platform==='win32'||!path.isAbsolute(home)||!path.isAbsolute(address))return;
  const directory=path.dirname(address),root=path.dirname(directory);let expected:string|undefined;
  try{expected=persistentSocketLocation(home,'ps-XXXXXX/native.sock');}catch{                                }
  const current=root===expected&&/^ps-[A-Za-z0-9]{6}$/.test(path.basename(directory));
  const legacy=legacyReceipt&&root===tmpdir()&&/^nxbridge-supervisor-[A-Za-z0-9]{6}$/.test(path.basename(directory));
  if(path.basename(address)!=='native.sock'||!current&&!legacy)return;
  try{
    const uid=process.getuid?.(),parent=lstatSync(root),stat=lstatSync(directory);
    if(!parent.isDirectory()||current&&(parent.uid!==uid||(parent.mode&0o777)!==0o700)||!stat.isDirectory()||stat.uid!==uid||(stat.mode&0o777)!==0o700)return;
    try{const socket=lstatSync(address);if(!socket.isSocket()||socket.uid!==uid)return;unlinkSync(address);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    rmdirSync(directory);
  }catch(error){if(!['ENOENT','ENOTEMPTY','EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code??''))throw error;}
}
export function configurePosixCompletion(file:string,child?:ChildProcess):void{
  if(!child){current?.completion(file);return;}
  const stream=child.stdio[3] as NodeJS.WritableStream|undefined;
  if(stream?.writable)stream.write(JSON.stringify({completionFile:file})+'\n');
}
export async function startPosixNative(child:ChildProcess):Promise<void>{
  const stream=child.stdio[3] as NodeJS.WritableStream|undefined;
  if(!stream?.writable)throw new BridgeError('launch_owner_unverified','启动监督通道已关闭，未授权原生进程启动。');
  await new Promise<void>((resolve,reject)=>stream.write('{"start":true}\n',error=>error?reject(error):resolve()));
}
export async function declarePosixNative(address:string,root:{pid:number;startedAt:string},native:{pid:number;startedAt:string}):Promise<void>{
  await new Promise<void>((resolve,reject)=>{
    const socket=net.createConnection(address);let buffer='';
    const finish=(error?:Error)=>{socket.removeAllListeners();socket.on('error',()=>{});socket.destroy();error?reject(error):resolve();};
    socket.setTimeout(10000,()=>finish(new BridgeError('launch_owner_unverified','监督进程未确认原生宿主交接，保留启动证据。')));
    socket.once('connect',()=>socket.write(JSON.stringify({root,native})+'\n'));
    socket.on('data',chunk=>{buffer+=chunk.toString('utf8');const end=buffer.indexOf('\n');if(end<0)return;try{const reply=JSON.parse(buffer.slice(0,end));finish(reply.ok?undefined:new BridgeError('process_launch_unverified','原生宿主交接被拒绝：'+reply.error));}catch(error){finish(error as Error);}});
    socket.once('error',error=>finish(new BridgeError('launch_owner_unverified','无法连接原启动监督进程：'+error.message)));
    socket.once('close',()=>finish(new BridgeError('launch_owner_unverified','监督进程在确认宿主前断开，保留启动证据。')));
  });
}
export async function watchPosixNative(child:ChildProcess,identity:{pid:number;startedAt:string}):Promise<void>{
  const value=metadata.get(child);if(!value)throw new BridgeError('launch_owner_unverified','原监督进程没有可重连的交接通道。');
  const {processIdentity}=await import('../process.js');await declarePosixNative(value.posixControl,await processIdentity(child.pid!),identity);
}


export function spawnPosixSupervisor(command:string,args:string[],options:SpawnOptions&({waitForNative?:false;home?:never;startGated?:never}|{waitForNative:boolean;home:string;startGated?:boolean})={}):ChildProcess{
  const source=                                 embeddedSource("javascript", `
import {spawn} from 'node:child_process';
import {Socket,createServer} from 'node:net';
import {lstatSync,unlinkSync,rmdirSync} from 'node:fs';
import {dirname} from 'node:path';
const request=JSON.parse(Buffer.from(process.argv[1],'base64').toString('utf8')),{identity,supervise}=await import(request.supervisorModule);
let socketStamp;
const cleanup=()=>{
 if(!request.posixControl)return;
 try{
  if(socketStamp){
   try{const file=lstatSync(request.posixControl,{bigint:true});if(file.dev===socketStamp.dev&&file.ino===socketStamp.ino&&file.isSocket())unlinkSync(request.posixControl);}
   catch(error){if(error.code!=='ENOENT')throw error;}
  }
  rmdirSync(dirname(request.posixControl));
 }catch(error){if(!['ENOENT','ENOTEMPTY'].includes(error.code))process.stderr.write(String(error)+'\\n');}
};
process.once('exit',cleanup);
let configured=false,openGate,finishRegistration;
const gate=request.startGated?new Promise(resolve=>{openGate=resolve;}):undefined;
const owner=new Socket({fd:3,readable:true,writable:true});owner.on('error',()=>{});owner.on('end',()=>owner.destroy());
const waitForRegistration=milliseconds=>{
 if(configured||owner.destroyed||milliseconds<=0)return;

 return new Promise(resolve=>{
  const done=()=>{clearTimeout(timer);finishRegistration=undefined;resolve();},timer=setTimeout(done,milliseconds);
  finishRegistration=done;
 });
};
const supervisor=supervise(undefined,request.completionFile,cleanup,waitForRegistration);
owner.on('close',()=>{
 finishRegistration?.();
 if(!configured||openGate)supervisor.stop();
});
const report=result=>{if(!owner.destroyed)owner.write(JSON.stringify(result)+'\\n');};
let ownerBuffer='';owner.on('data',chunk=>{
 ownerBuffer+=chunk.toString('utf8');let end;
 while((end=ownerBuffer.indexOf('\\n'))>=0){
  try{
   const value=JSON.parse(ownerBuffer.slice(0,end));
   if(value.completionFile){supervisor.completion(value.completionFile);configured=true;finishRegistration?.();}
   if(value.start===true&&configured&&openGate){openGate();openGate=undefined;}
  }catch(error){process.stderr.write(String(error)+'\\n');}
  ownerBuffer=ownerBuffer.slice(end+1);
 }
});
if(gate)await gate;
owner.unref();
let native,child;
if(request.waitForNative){
 const root=await identity(process.pid);let timer,observing=false,reported=false,declaring=Promise.resolve();
 const observe=async()=>{
  if(observing||supervisor.stopping)return;observing=true;
  try{
   const value=await identity(native.pid),alive=value?.startedAt===native.startedAt&&value.group===process.pid&&!/^[ZX]/.test(value.state);
   if(!alive){clearInterval(timer);supervisor.stop();}reported=false;
  }catch(error){if(!reported)process.stderr.write('原生宿主状态暂不可核验：'+String(error)+'\\n');reported=true;}
  finally{observing=false;}
 };
 const declare=async value=>{
  if(supervisor.stopping)throw Error('监督进程正在结束');
  if(value?.root?.pid!==root.pid||value.root.startedAt!==root.startedAt)throw Error('监督进程代次不符');
  const requested=value.native;
  if(!Number.isSafeInteger(requested?.pid)||requested.pid<=0||typeof requested.startedAt!=='string')throw Error('原生宿主身份无效');
  if(native){if(native.pid!==requested.pid||native.startedAt!==requested.startedAt)throw Error('已经声明另一个原生宿主');return;}
  const found=await identity(requested.pid);
  if(!found||found.startedAt!==requested.startedAt||found.group!==process.pid||/^[ZX]/.test(found.state)||found.pid===process.pid)throw Error('原生宿主不是此容器内的存活代次');
  native={pid:found.pid,startedAt:found.startedAt};

  if(native.pid===child.pid){if(child.exitCode!==null||child.signalCode!==null)supervisor.stop();}
  else timer=setInterval(()=>void observe(),500);
 };
 const server=createServer(socket=>{
  let buffer='',received=false;socket.on('error',()=>{});socket.setTimeout(10000,()=>socket.destroy());
  socket.on('data',chunk=>{
   if(received)return;buffer+=chunk.toString('utf8');const end=buffer.indexOf('\\n');if(end<0){if(buffer.length>8192)socket.destroy();return;}received=true;
   declaring=declaring.then(async()=>{try{await declare(JSON.parse(buffer.slice(0,end)));socket.end(JSON.stringify({ok:true})+'\\n');}catch(error){socket.end(JSON.stringify({ok:false,error:error.message})+'\\n');}});
  });
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(request.posixControl,resolve);});
 socketStamp=lstatSync(request.posixControl,{bigint:true});
}
if(!supervisor.stopping){
child=spawn(request.command,request.args,{stdio:[0,1,2]});
child.once('error',error=>{process.stderr.write(String(error)+'\\n');report({code:1,signal:null,error:{message:error.message,code:error.code,syscall:error.syscall,path:error.path,spawnargs:error.spawnargs}});supervisor.stop();});
child.once('exit',async(code,signal)=>{
 report({code,signal});
 if(!request.waitForNative||native?.pid===child.pid)supervisor.stop();
 else if(!native&&!supervisor.stopping)try{if(!(await supervisor.settle(0)).length)supervisor.stop();}catch(error){process.stderr.write(String(error)+'\\n');}

});
}
`);
  const {waitForNative,home,startGated,...settings}=options,mode=settings.stdio??'pipe',stdio=typeof mode==='string'?[mode,mode,mode]:mode;
  const directory=waitForNative?mkdtempSync(path.join(persistentSocketDirectory(home,'ps-XXXXXX/native.sock'),'ps-')):undefined;
  const posixControl=directory?path.join(directory,'native.sock'):undefined;
  let child:ChildProcess;
  try{child=spawn(process.execPath,['--input-type=module','-e',source,Buffer.from(JSON.stringify({command,args,waitForNative,startGated,posixControl,supervisorModule:'data:text/javascript;base64,'+Buffer.from(posixSupervisorSource).toString('base64')})).toString('base64')],{...settings,detached:true,stdio:[...stdio.slice(0,3),'pipe'],shell:false});}
  catch(error){if(posixControl)cleanupPosixControl(home!,posixControl);throw error;}
  if(posixControl){
    metadata.set(child,{posixControl});
    const cleanup=()=>{try{cleanupPosixControl(home!,posixControl);}catch(error){process.stderr.write(String(error)+'\n');}};

    child.once('exit',cleanup);child.once('close',cleanup);
  }
  const status=child.stdio[3] as net.Socket|undefined;
  if(status){
    let buffer='',received=false;
    const reportError=(error:Error)=>{if(child.listenerCount('error'))child.emit('error',error);};
    const invalid=()=>{
      received=true;buffer='';exits.set(child,{code:1,signal:null});
      reportError(new BridgeError('process_status_invalid','启动监督进程的退出回执无效或不完整。'));
    };
    status.setEncoding('utf8').on('data',(chunk:string)=>{
      if(received)return;
      const end=chunk.indexOf('\n'),length=end<0?chunk.length:end;
      if(buffer.length+length>1024*1024){invalid();return;}
      buffer+=end<0?chunk:chunk.slice(0,end);
      if(end<0)return;
      let value:any;try{value=JSON.parse(buffer);}catch{invalid();return;}
      const {code,signal,error}=value??{};
      if(!(Number.isInteger(code)&&code>=0&&signal===null||code===null&&typeof signal==='string'&&Object.hasOwn(osConstants.signals,signal))||
        error!==undefined&&typeof error?.message!=='string'){invalid();return;}
      received=true;buffer='';exits.set(child,{code,signal});
      if(error)reportError(Object.assign(Error(error.message),error));
    });

    const ended=()=>{if(!received&&buffer)invalid();};
    status.once('end',ended);status.once('close',ended);status.on('error',ended);status.unref();
  }
  return child;
}
