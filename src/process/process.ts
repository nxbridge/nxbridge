import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import {BridgeError} from '../shared/errors.js';
import { readWindowsHookIdentity, readWindowsProcessArguments, readWindowsProcessGenerations, readWindowsJobMembers, readWindowsAncestors } from './windows/windows-hook-identity.js';
import { remainingTime } from '../shared/time-budget.js';
import { normalizePsStart,parsePsProcess,PS_IDENTITY_FIELDS,psEnvironment,readLinuxProcess,readPosixAncestry,selectLinuxProcesses } from './posix/posix-process.js';
import {readDarwinArguments} from './posix/darwin-native.js';
export { parsePsProcess, PS_IDENTITY_FIELDS } from './posix/posix-process.js';

const execute = promisify(execFile);
const ps=()=>process.platform==='darwin'?'/bin/ps':'ps';
export interface ProcessIdentity {
  pid: number;
  parentPid: number;
  name: string;
  startedAt: string;
  procStart?: string;
  procStartFt?: string;
  image?: string;
  launchImage?:string;
  state?: string;
}

export interface ProcessAncestry {
  ancestors:ProcessIdentity[];
  complete:boolean;
  reason:string;
  source?:'native'|'proc'|'ps';
}

export function liveProcess(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}




export async function nativeConfigHome(identity:ProcessIdentity,host:'codex'|'claude'):Promise<string|undefined>{
  if(process.platform!=='linux')return;
  let configured:string|undefined;
  try{
    const environment=readFileSync('/proc/'+identity.pid+'/environ','utf8').split('\0'),get=(key:string)=>environment.find(value=>value.startsWith(key+'='))?.slice(key.length+1);
    const value=get(host==='codex'?'CODEX_HOME':'CLAUDE_CONFIG_DIR'),userHome=get('HOME');
    configured=value&&path.isAbsolute(value)?value:!value&&userHome&&path.isAbsolute(userHome)?path.join(userHome,host==='codex'?'.codex':'.claude'):undefined;
  }catch{return;}
  const current=await processIdentity(identity.pid);if(current.startedAt!==identity.startedAt)throw new BridgeError('process_identity_unknown','配置目录观察期间原生进程代次改变。');
  return configured;
}

export async function processAncestry(pid:number,depth=1,timeout=10000):Promise<ProcessAncestry>{
  if(!Number.isSafeInteger(pid)||pid<=0||!Number.isSafeInteger(depth)||depth<=0)throw new BridgeError('process_identity_invalid','进程 PID 或祖先深度无效。');
  const deadline=performance.now()+timeout;
  const value=process.platform==='win32'?await windowsAncestry(pid,depth,remainingTime(deadline,timeout)):await readPosixAncestry(pid,depth,deadline);
  if(value.source==='proc'||value.source==='ps'){
    ancestryDiagnostics[value.source]++;
    if(!value.complete&&value.reason!=='depth')ancestryDiagnostics.unknown++;
    ancestryDiagnostics.last={source:value.source,reason:value.reason,durationMs:performance.now()-(deadline-timeout)};
  }
  if(!value.ancestors.length&&!value.complete)throw new BridgeError('process_identity_unknown','进程祖先身份不可核验（'+value.source+'/'+value.reason+'）。');
  return value;
}
export async function processAncestors(pid:number,depth=1,timeout=10000):Promise<ProcessIdentity[]>{
  return(await processAncestry(pid,depth,timeout)).ancestors;
}

let ownIdentity:Promise<ProcessIdentity>|undefined;
export function processIdentity(pid:number):Promise<ProcessIdentity>;
export function processIdentity(pid:number,options:{deadline?:number}):Promise<ProcessIdentity>;
export async function processIdentity(pid:number,options?:{deadline?:number}):Promise<ProcessIdentity> {
  const read=async()=>{
    const result = (await processAncestors(pid,1,remainingTime(options?.deadline,10000)))[0];
    if (!result) throw new BridgeError('process_missing', '会话进程已经结束。');
    return result;
  };

  if(pid!==process.pid||options?.deadline!==undefined)return read();
  if(!ownIdentity){ownIdentity=read();void ownIdentity.catch(()=>{ownIdentity=undefined;});}
  return ownIdentity;
}

export interface ProcessContainer {identity:ProcessIdentity;windowsJob?:string;posixGroup?:true}
export async function processDescendants(root:Pick<ProcessIdentity,'pid'|'startedAt'>,container?:ProcessContainer):Promise<ProcessIdentity[]>{
  if(process.platform==='win32'){
    if(!container?.windowsJob)throw new BridgeError('launch_owner_unverified','没有本次启动的 Job 证据，不能发现或认领未登记的后代。');
    return(await readWindowsJobMembers(container.windowsJob,root)).filter(value=>value.pid!==root.pid);
  }
  let identity:ProcessIdentity;
  try{identity=await processIdentity(root.pid);if(identity.startedAt!==root.startedAt)return[];}
  catch(error){if((error as BridgeError).code!=='process_missing')throw error;if(!container?.posixGroup)return[];throw new BridgeError('launch_owner_unverified','监督进程已经退出，数字组号不能证明原代次的后代归属。');}
  const unavailable=()=>new BridgeError('launch_owner_unverified','监督进程或原启动进程组无法核验，不能继续认领后代。');
  if(container?.posixGroup&&['Z','X'].includes(identity.state??''))throw unavailable();
  let rows:ProcessIdentity[];
  if(process.platform==='linux'){
    const before=readLinuxProcess(root.pid,false);
    if(!before||before.startedAt!==root.startedAt||!before.group||container?.posixGroup&&(before.group!==root.pid||before.session!==root.pid))throw unavailable();
    rows=await selectLinuxProcesses(row=>row.group===before.group&&row.session===before.session,performance.now()+3000);
    const after=readLinuxProcess(root.pid,false);
    if(!after||after.startedAt!==root.startedAt||after.group!==before.group||after.session!==before.session||['Z','X'].includes(after.state??''))throw unavailable();
  }else{
    const group=container?.posixGroup?String(root.pid):(await execute(ps(),['-o','pgid=','-p',String(root.pid)],{env:psEnvironment(),timeout:3000})).stdout.trim();
    if(!/^\d+$/.test(group))throw unavailable();
    try{

      const members=new Set((await execute('/usr/bin/pgrep',['-g',group],{env:psEnvironment(),timeout:3000})).stdout.trim().split(/\s+/).filter(Boolean));
      members.add(String(root.pid));
      const {stdout}=await execute(ps(),['-ww','-p',[...members].join(','),'-o','pgid=,'+PS_IDENTITY_FIELDS],{env:psEnvironment(),timeout:3000});
      rows=stdout.split('\n').flatMap(line=>{const match=/^\s*(\d+)\s+(.+)$/.exec(line),value=match?.[1]===group?parsePsProcess(match[2]!):undefined;return value&&!['Z','X'].includes(value.state??'')?[value]:[];});
    }catch(error){if((error as {code?:number}).code===1)return[];throw error;}
    if(!rows.some(value=>value.pid===root.pid&&value.startedAt===identity.startedAt))throw unavailable();
  }


  const refresh=async(values:ProcessIdentity[])=>process.platform!=='darwin'?values:(await Promise.all(values.map(async value=>{
    if(value.image)return[value];
    try{const current=await processIdentity(value.pid);return current.startedAt===value.startedAt&&current.parentPid===value.parentPid?[current]:[];}
    catch(error){if((error as BridgeError).code==='process_missing')return[];throw error;}
  }))).flat();
  if(container?.posixGroup)return refresh(rows.filter(value=>value.pid!==root.pid));
  const found=new Map<number,ProcessIdentity>([[root.pid,identity]]);let added:boolean;
  do{added=false;for(const row of rows){if(found.has(row.pid)||!found.has(row.parentPid))continue;const parent=found.get(row.parentPid)!;if(process.platform==='linux'?BigInt(row.startedAt)<BigInt(parent.startedAt):Date.parse(row.startedAt+' UTC')<Date.parse(parent.startedAt+' UTC'))continue;found.set(row.pid,row);added=true;}}while(added);
  return refresh([...found.values()].filter(value=>value.pid!==root.pid));
}

export async function nativeDescendant(rootPid:number,host:'codex'|'claude',startedAt:number,endpoint?:string,container?:ProcessContainer):Promise<ProcessIdentity>{
  let rows:ProcessIdentity[];
  const minimum=process.platform==='win32'?BigInt(startedAt-2000)*10000n+116444736000000000n:undefined;
  {

    try{
      let root:ProcessIdentity|undefined;
      try{root=await processIdentity(rootPid);}catch(error){if((error as BridgeError).code!=='process_missing'||!container)throw error;}
      if(root&&container&&root.startedAt!==container.identity.startedAt)throw new BridgeError('launch_owner_unverified','启动入口代次已改变，未沿用原容器。');

      if(root&&!['Z','X'].includes(root.state??'')&&(!minimum||BigInt(root.startedAt)>=minimum)&&
        (endpoint?codexDedicatedEndpointArguments(await codexArguments(root),endpoint):new RegExp('^'+host+'(?:\\.exe)?$','i').test(root.name)))return root;
      rows=[...(root?[root]:[]),...await processDescendants(container?.identity??root!,container)];
    }
    catch(error){if((error as BridgeError).code==='process_missing')throw new BridgeError('launch_owner_unverified','启动进程已退出，无法确认唯一一个原生宿主。');throw error;}
  }
  const byPid=new Map(rows.map(value=>[value.pid,value]));
  const descendants=rows.filter(value=>{
    if(['Z','X'].includes(value.state??''))return false;
    if((!endpoint&&!new RegExp('^'+host+'(?:\\.exe)?$','i').test(value.name))||minimum&&BigInt(value.startedAt)<minimum)return false;
    if(container?.windowsJob||container?.posixGroup)return true;
    let current=value;const seen=new Set<number>();
    while(!seen.has(current.pid)){if(current.pid===rootPid||current.parentPid===rootPid)return true;seen.add(current.pid);const parent=byPid.get(current.parentPid);if(!parent)return false;current=parent;}return false;
  });
  const candidates:ProcessIdentity[]=[];
  for(const value of descendants){
    if(!endpoint){candidates.push(value);continue;}
    try{
      if(codexDedicatedEndpointArguments(await codexArguments(value),endpoint))candidates.push(value);
    }catch(error){if((error as BridgeError).code!=='process_missing'&&!['ENOENT','ESRCH'].includes((error as NodeJS.ErrnoException).code??''))throw error;}
  }

  const native=selectNativeHost(candidates,rows);
  return native;
}


export function selectNativeHost(candidates:ProcessIdentity[],rows:ProcessIdentity[]):ProcessIdentity{
  const byPid=new Map(rows.map(value=>[value.pid,value])),ids=new Set(candidates.map(value=>value.pid));
  const roots=candidates.filter(value=>{
    let current=byPid.get(value.parentPid);const seen=new Set<number>();
    while(current&&!seen.has(current.pid)){if(ids.has(current.pid))return false;seen.add(current.pid);current=byPid.get(current.parentPid);}
    return true;
  });
  if(roots.length!==1)throw new BridgeError('launch_owner_unverified','没能通过启动父链确认唯一一个原生宿主；请核对自定义启动命令，未停止任何进程。');
  return roots[0]!;
}

export async function claudeBackgroundHost(native:ProcessIdentity,sessionId?:string,deadline?:number):Promise<ProcessIdentity|undefined>{
  if(sessionId&&!/^[a-f0-9-]{36}$/i.test(sessionId))return;
  const parent=(await processAncestors(native.pid,2,remainingTime(deadline,10000)))[1];if(!parent||!/^claude(?:\.exe)?$/i.test(parent.name))return;
  const args=await codexArguments(parent,remainingTime(deadline,10000));


  if(args.includes('--bg-pty-host')&&(!sessionId||args.some((arg,index)=>['--session-id','--resume'].includes(arg)&&args[index+1]===sessionId||['--session-id=','--resume='].some(flag=>arg===flag+sessionId))))return parent;
}

export function matchesProcess(record: { procStart?: string; procStartFt?: string }, process: ProcessIdentity): boolean {
  if (record.procStartFt !== undefined) return record.procStartFt === process.procStartFt;

  return record.procStart !== undefined && (record.procStart === process.procStart || record.procStart === process.procStartFt);
}

type ProbeState='alive'|'dead'|'unknown';
interface ProbeRequest {records:{pid:number;procStart:string}[];resolve:(states:ProbeState[])=>void;reject:(error:unknown)=>void}
const probeBatches=new Map<number,ProbeRequest[]>();
const probeDiagnostics:{batches:number;requests:number;nativeQueries:number;nativeDurationMs:number;last?:{at:number;durationMs:number;pidCount:number;outcome:'ok'|'timeout'|'failed';code?:string}}={batches:0,requests:0,nativeQueries:0,nativeDurationMs:0};
export const processProbeStatus=()=>({...probeDiagnostics,...(probeDiagnostics.last?{last:{...probeDiagnostics.last}}:{})});

export function probeProcesses(records:{pid:number;procStart:string}[],timeout=1500,deadline?:number):Promise<ProbeState[]>{
  if(!records.length)return Promise.resolve([]);probeDiagnostics.requests++;

  if(deadline!==undefined)return probeProcessesNow(records,timeout,deadline);
  return new Promise((resolve,reject)=>{
    const pending=probeBatches.get(timeout);if(pending){pending.push({records,resolve,reject});return;}
    const batch:ProbeRequest[]=[{records,resolve,reject}];probeBatches.set(timeout,batch);
    setImmediate(()=>{
      probeBatches.delete(timeout);probeDiagnostics.batches++;
      void probeProcessesNow(batch.flatMap(r=>r.records),timeout).then(states=>{let offset=0;for(const request of batch){request.resolve(states.slice(offset,offset+request.records.length));offset+=request.records.length;}},error=>{for(const request of batch)request.reject(error);});
    });
  });
}

async function probeProcessesNow(records:{pid:number;procStart:string}[],timeout:number,deadline?:number):Promise<ProbeState[]>{
  if(!records.length)return[];
  const identities=new Map<number,{generation:string;ticks?:string;localTicks?:string}>(),missing=new Set<number>();
  const valid=(pid:number)=>Number.isSafeInteger(pid)&&pid>0;
  const pids=[...new Set(records.map(r=>r.pid).filter(pid=>valid(pid)&&liveProcess(pid)))];
  if(process.platform==='win32'&&pids.length){
    const began=performance.now();
    try{
      for(const row of await readWindowsProcessGenerations(pids,remainingTime(deadline,timeout)))if(row.missing)missing.add(row.pid);else if(row.generation)identities.set(row.pid,{generation:row.generation,ticks:row.ticks,localTicks:row.localTicks});
      probeDiagnostics.last={at:Date.now(),durationMs:performance.now()-began,pidCount:pids.length,outcome:'ok'};
    }catch(error){
      const detail=error as {killed?:boolean;code?:string};probeDiagnostics.last={at:Date.now(),durationMs:performance.now()-began,pidCount:pids.length,outcome:detail.killed||detail.code==='ETIMEDOUT'||detail.code==='timeout'?'timeout':'failed',...(typeof detail.code==='string'?{code:detail.code}:{})};

    }finally{
      probeDiagnostics.nativeQueries++;
      probeDiagnostics.nativeDurationMs+=performance.now()-began;
    }
  }else{
    await Promise.all(pids.map(async pid=>{
      try{const identity=await processIdentity(pid,{deadline});if(['Z','X'].includes(identity.state??''))missing.add(pid);else identities.set(pid,{generation:identity.startedAt});}
      catch(error){if((error as BridgeError).code==='process_missing')missing.add(pid);}
    }));
  }
  return records.map(record=>{
    if(!valid(record.pid))return'unknown';
    if(!liveProcess(record.pid)||missing.has(record.pid))return'dead';
    const identity=identities.get(record.pid);if(!identity||!record.procStart)return'unknown';
    return identity.generation===record.procStart||identity.ticks===record.procStart||identity.localTicks===record.procStart?'alive':'dead';
  });
}

export function windowsArguments(line:string):string[]{
  const args:string[]=[];let value='',quoted=false,started=false;
  for(let i=0;i<line.length;i++){
    const ch=line[i]!;
    if(ch==='\\'){
      let count=1;while(line[i+1]==='\\'){count++;i++;}
      if(line[i+1]==='"'){value+='\\'.repeat(Math.floor(count/2));if(count%2){value+='"';i++;}else{quoted=!quoted;i++;}}
      else value+='\\'.repeat(count);
      started=true;
    }else if(ch==='"'){quoted=!quoted;started=true;}
    else if(/\s/.test(ch)&&!quoted){if(started){args.push(value);value='';started=false;}}
    else{value+=ch;started=true;}
  }
  if(started)args.push(value);return args;
}
const codexOptionsWithValues=new Set(['-c','--config','--profile','-p','--enable','--disable','-C','--cd','--model','-m','--sandbox','-s','--ask-for-approval','-a']);
function codexCommandIndex(args:string[]):number{
  for(let i=1;i<args.length;i++){
    const arg=args[i]!;if(arg==='--')break;
    if(!arg.startsWith('-'))return i;
    if(codexOptionsWithValues.has(arg))i++;
  }
  return -1;
}
export function codexAppServerArguments(args:string[]):boolean{
  return args[codexCommandIndex(args)]==='app-server';
}
export function codexDedicatedEndpointArguments(args:string[],endpoint:string):boolean{
  return codexAppServerArguments(args)&&args.some((arg,index)=>arg==='--listen'&&args[index+1]===endpoint||arg==='--listen='+endpoint);
}
export function codexStartupArguments(args:string[]):{appServer:boolean;appServerListener?:string;resumeSessionId?:string}{
  const commandIndex=codexCommandIndex(args),appServer=args[commandIndex]==='app-server';
  if(appServer){
    const options=args.slice(commandIndex+1),delimiter=options.indexOf('--');
    const listeners=options.slice(0,delimiter===-1?options.length:delimiter)
      .flatMap((arg,index,values)=>arg==='--listen'?[values[index+1]]:arg.startsWith('--listen=')?[arg.slice('--listen='.length)]:[]);
    return{appServer,...(listeners.length===1&&listeners[0]?{appServerListener:listeners[0]}:{})};
  }
  if(args[commandIndex]!=='resume'||args.includes('--fork'))return{appServer};
  const id=args[commandIndex+1];
  return{appServer,...(id&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)?{resumeSessionId:id}:{})};
}
export async function codexProcessIdentity(timeout=10000,originPid=process.ppid,windowsRead=readWindowsHookIdentity,skipOrigin=false): Promise<ReturnType<typeof codexStartupArguments>&{pid:number;procStart:string;managedDaemon:boolean}> {
  const deadline=performance.now()+timeout;
  if(process.platform==='win32'){
    const found=await windowsRead(originPid,undefined,'codex',remainingTime(deadline,timeout),skipOrigin);
    const args=windowsArguments(found.commandLine);return{pid:found.pid,procStart:found.procStart,...codexStartupArguments(args),managedDaemon:codexAppServerArguments(args)&&args.includes('--managed-daemon')};
  }
  const found = (await processAncestors(originPid, skipOrigin?11:10,remainingTime(deadline,timeout))).slice(skipOrigin?1:0).find(p => /^codex(?:\.exe)?$/i.test(p.name));
  if (!found) throw new BridgeError('codex_process_missing', '无法确认是哪个 Codex 进程发起了这次调用。');
  const args=await codexArguments(found,remainingTime(deadline,timeout));return { pid: found.pid, procStart: found.startedAt,...codexStartupArguments(args),managedDaemon:codexAppServerArguments(args)&&args.includes('--managed-daemon') };
}

const ancestryDiagnostics:{native:number;proc:number;ps:number;unknown:number;last?:{source:string;reason:string;durationMs:number}}={native:0,proc:0,ps:0,unknown:0};
export const processAncestryStatus=()=>({...ancestryDiagnostics,...(ancestryDiagnostics.last?{last:{...ancestryDiagnostics.last}}:{})});
export async function windowsAncestry(pid:number,depth:number,timeout:number,read=readWindowsAncestors):Promise<ProcessAncestry>{
  const began=performance.now();
  try{
    const value=await read(pid,depth,timeout);ancestryDiagnostics.native++;
    if(!value.complete&&value.reason!=='depth')ancestryDiagnostics.unknown++;
    ancestryDiagnostics.last={source:value.source??'native',reason:value.reason,durationMs:performance.now()-began};
    return value;
  }catch(error){
    ancestryDiagnostics.unknown++;ancestryDiagnostics.last={source:'native',reason:(error as BridgeError).code??'failed',durationMs:performance.now()-began};throw error;
  }
}
export async function processArguments(found:ProcessIdentity,timeout=10000):Promise<string[]>{
  const deadline=performance.now()+timeout;
  let args:string[];
  if(process.platform==='win32'){
    args=windowsArguments(await readWindowsProcessArguments(found,remainingTime(deadline,timeout)));
  }else if(process.platform==='linux'){
    args=readFileSync('/proc/'+found.pid+'/cmdline','utf8').split('\0');
    if(args.at(-1)==='')args.pop();
  }
  else return readDarwinProcessArguments(found,deadline);
  if(!args.length||process.platform!=='win32'&&(await processAncestors(found.pid,1,remainingTime(deadline,2000)))[0]?.startedAt!==found.startedAt)throw new BridgeError('process_identity_unknown','原生进程身份在读取期间改变。');
  return args;
}
export const codexArguments=processArguments;
export async function readDarwinProcessArguments(found:ProcessIdentity,deadline:number,read=readDarwinArguments,identities=processAncestors):Promise<string[]>{
  let args:string[]|undefined,failure:unknown;
  try{args=await read(found.pid,remainingTime(deadline,2000));}catch(error){failure=error;}
  const [current]=await identities(found.pid,1,remainingTime(deadline,2000));
  if(!current||['Z','X'].includes(current.state??''))throw new BridgeError('process_missing','会话进程已经结束。');
  if(normalizePsStart(current.startedAt)!==normalizePsStart(found.startedAt)||found.image&&current.image&&found.image!==current.image)
    throw new BridgeError('process_identity_unknown','macOS 进程代次或映像在读取参数时改变。');
  if(!args)throw failure;
  return args;
}
export async function codexIsAppServer(found:ProcessIdentity):Promise<boolean>{return codexAppServerArguments(await codexArguments(found));}
export async function codexIsManagedDaemon(found:ProcessIdentity):Promise<boolean>{const args=await codexArguments(found);return codexAppServerArguments(args)&&args.includes('--managed-daemon');}
