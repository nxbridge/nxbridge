import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import {BridgeError} from '../shared/errors.js';
import {codexOptionsWithValues} from '../shared/codex-options.js';
export {codexOptionsWithValues};
import { readWindowsHookIdentity, readWindowsProcessArguments, readWindowsProcessGenerations, readWindowsJobMembers, readWindowsAncestors, windowsIdentitySession } from './windows/windows-hook-identity.js';
import { remainingTime } from '../shared/time-budget.js';
import { normalizePsStart,parsePsProcess,PS_IDENTITY_FIELDS,psEnvironment,readLinuxProcess,readPosixAncestry,selectLinuxProcesses } from './posix/posix-process.js';
import {readDarwinArguments} from './posix/darwin-native.js';
import {claudeBinaryImage,claudeNodeImage,claudeNpmEntry} from './claude-entry.js';
export { parsePsProcess, PS_IDENTITY_FIELDS } from './posix/posix-process.js';

const execute = promisify(execFile);
const ps=()=>process.platform==='darwin'?'/bin/ps':'ps';

export interface ProcessGeneration {
  pid: number;
  parentPid: number;
  startedAt: string;
  generationFormat?:GenerationFormat;
  procStart?: string;
  procStartFt?: string;
  state?: string;
}

export interface ProcessIdentity extends ProcessGeneration {
  name: string;
  image?: string;
  launchImage?:string;
}

export interface ProcessAncestry<T extends ProcessGeneration=ProcessIdentity> {
  ancestors:T[];
  complete:boolean;
  reason:string;
  source?:'native'|'proc'|'ps';
}

export function pidPresence(pid:number):ProbeState{
  try{process.kill(pid,0);return'alive';}
  catch(error){
    const code=(error as NodeJS.ErrnoException).code;

    return code==='ESRCH'?'dead':code==='EPERM'?'alive':'unknown';
  }
}
export function liveProcess(pid: number): boolean {
  return pidPresence(pid)==='alive';
}




export async function nativeConfigHome(identity:ProcessIdentity,host:'codex'|'claude'):Promise<string|undefined>{
  if(process.platform!=='linux')return;
  let configured:string|undefined;
  try{
    const environment=readFileSync('/proc/'+identity.pid+'/environ','utf8').split('\0'),get=(key:string)=>environment.find(value=>value.startsWith(key+'='))?.slice(key.length+1);
    const value=get(host==='codex'?'CODEX_HOME':'CLAUDE_CONFIG_DIR'),userHome=get('HOME');
    configured=value&&path.isAbsolute(value)?value:!value&&userHome&&path.isAbsolute(userHome)?path.join(userHome,host==='codex'?'.codex':'.claude'):undefined;
  }catch{return;}
  const current=await processGeneration(identity.pid);if(current.startedAt!==identity.startedAt)throw new BridgeError('process_identity_unknown','配置目录观察期间原生进程代次改变。');
  return configured;
}

function observeAncestry(pid:number,depth:number,timeout:number,detail:'image'):Promise<ProcessAncestry>;
function observeAncestry(pid:number,depth:number,timeout:number,detail:'generation'):Promise<ProcessAncestry<ProcessGeneration>>;
async function observeAncestry(pid:number,depth:number,timeout:number,detail:'image'|'generation'):Promise<ProcessAncestry<ProcessGeneration>>{
  if(!Number.isSafeInteger(pid)||pid<=0||!Number.isSafeInteger(depth)||depth<=0)throw new BridgeError('process_identity_invalid','进程 PID 或祖先深度无效。');
  const deadline=performance.now()+timeout;
  const value=process.platform==='win32'?await windowsAncestry(pid,depth,remainingTime(deadline,timeout)):await readPosixAncestry(pid,depth,deadline,undefined,detail);
  if(value.source==='proc'||value.source==='ps'){
    ancestryDiagnostics[value.source]++;
    if(!value.complete&&value.reason!=='depth')ancestryDiagnostics.unknown++;
    ancestryDiagnostics.last={source:value.source,reason:value.reason,durationMs:performance.now()-(deadline-timeout)};
  }
  if(!value.ancestors.length&&!value.complete)throw new BridgeError('process_identity_unknown','进程祖先身份不可核验（'+value.source+'/'+value.reason+'）。');
  return value;
}
export function processAncestry(pid:number,depth=1,timeout=10000):Promise<ProcessAncestry>{
  return observeAncestry(pid,depth,timeout,'image');
}
export async function processAncestors(pid:number,depth=1,timeout=10000):Promise<ProcessIdentity[]>{
  return(await processAncestry(pid,depth,timeout)).ancestors;
}
export async function ancestorGenerations(pid:number,depth:number,timeout:number):Promise<ProcessGeneration[]>{
  return(await observeAncestry(pid,depth,timeout,'generation')).ancestors;
}

function requireProcess<T extends ProcessGeneration>(result:T|undefined):T{
  if(!result)throw new BridgeError('process_missing','会话进程已经结束。');
  return result;
}
export async function processGeneration(pid:number,options:{deadline?:number}={}):Promise<ProcessGeneration>{

  if(process.platform==='win32')return processIdentity(pid,options);
  return requireProcess((await ancestorGenerations(pid,1,remainingTime(options.deadline,10000)))[0]);
}

let ownIdentity:Promise<ProcessIdentity>|undefined;
export function processIdentity(pid:number):Promise<ProcessIdentity>;
export function processIdentity(pid:number,options:{deadline?:number}):Promise<ProcessIdentity>;
export async function processIdentity(pid:number,options?:{deadline?:number}):Promise<ProcessIdentity> {
  const read=async()=>requireProcess((await processAncestors(pid,1,remainingTime(options?.deadline,10000)))[0]);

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
  const named=new RegExp('^'+host+'(?:\\.exe)?$','i');
  const matches=async(value:ProcessIdentity)=>{
    if(endpoint)return codexDedicatedEndpointArguments(await codexArguments(value),endpoint);

    if(named.test(value.name))return true;
    if(host!=='claude'||!value.image)return false;
    if(claudeBinaryImage(value.image))return true;
    return claudeNodeImage(value.image)&&!!claudeNpmEntry(await processArguments(value));
  };
  const minimum=process.platform==='win32'?BigInt(startedAt-2000)*10000n+116444736000000000n:undefined;
  {

    try{
      let root:ProcessIdentity|undefined;
      try{root=await processIdentity(rootPid);}catch(error){if((error as BridgeError).code!=='process_missing'||!container)throw error;}
      if(root&&container&&root.startedAt!==container.identity.startedAt)throw new BridgeError('launch_owner_unverified','启动入口代次已改变，未沿用原容器。');

      if(root&&!['Z','X'].includes(root.state??'')&&(!minimum||BigInt(root.startedAt)>=minimum)&&
        await matches(root))return root;
      rows=[...(root?[root]:[]),...await processDescendants(container?.identity??root!,container)];
    }
    catch(error){if((error as BridgeError).code==='process_missing')throw new BridgeError('launch_owner_unverified','启动进程已退出，无法确认唯一一个原生宿主。');throw error;}
  }
  const byPid=new Map(rows.map(value=>[value.pid,value]));
  const descendants=rows.filter(value=>{
    if(host==='claude'&&value.pid===rootPid||['Z','X'].includes(value.state??''))return false;
    if(minimum&&BigInt(value.startedAt)<minimum)return false;
    if(container?.windowsJob||container?.posixGroup)return true;
    let current=value;const seen=new Set<number>();
    while(!seen.has(current.pid)){if(current.pid===rootPid||current.parentPid===rootPid)return true;seen.add(current.pid);const parent=byPid.get(current.parentPid);if(!parent)return false;current=parent;}return false;
  });
  const candidates:ProcessIdentity[]=[];
  for(const value of descendants){
    try{
      if(await matches(value))candidates.push(value);
    }catch(error){if((error as BridgeError).code!=='process_missing')throw error;}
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

export async function claudeBackgroundHost(native:ProcessIdentity,sessionId?:string,deadline?:number,nativeScript?:string):Promise<ProcessIdentity|undefined>{
  if(sessionId&&!/^[a-f0-9-]{36}$/i.test(sessionId))return;
  const [current,parent]=await processAncestors(native.pid,2,remainingTime(deadline,10000));
  if(!parent||current?.startedAt!==native.startedAt||parent.pid!==native.parentPid)return;
  const node=claudeNodeImage(parent.image);
  if(!node&&!/^claude(?:\.exe)?$/i.test(parent.name)&&!(parent.image&&claudeBinaryImage(parent.image)))return;
  const args=await processArguments(parent,remainingTime(deadline,10000));
  const script=node?claudeNpmEntry(args):undefined;
  if(node&&!script||nativeScript&&script!==nativeScript)return;


  if(args.includes('--bg-pty-host')&&(!sessionId||args.some((arg,index)=>['--session-id','--resume'].includes(arg)&&args[index+1]===sessionId||['--session-id=','--resume='].some(flag=>arg===flag+sessionId))))return parent;
}

export function matchesProcess(record: { procStart?: string; procStartFt?: string }, process: ProcessGeneration): boolean {
  if (record.procStartFt !== undefined) return record.procStartFt === process.procStartFt;

  return record.procStart !== undefined && (record.procStart === process.procStart || record.procStart === process.procStartFt);
}

export type GenerationFormat='win-filetime'|'linux-starttime'|'darwin-lstart';
export const generationFormat:GenerationFormat=process.platform==='win32'?'win-filetime':process.platform==='darwin'?'darwin-lstart':'linux-starttime';
interface ProbeIdentity {pid:number;procStart:string;generationFormat?:GenerationFormat}

export function nativeProcessProbe({pid,startedAt}:Pick<ProcessGeneration,'pid'|'startedAt'>):ProbeIdentity{
  return{pid,procStart:startedAt,generationFormat};
}
type ProbeState='alive'|'dead'|'unknown';

export function compareGeneration(saved:unknown,format:GenerationFormat|undefined,current:{generation:string;ticks?:string;localTicks?:string},native=generationFormat):ProbeState{
  if(typeof saved!=='string'||!saved||!current.generation)return 'unknown';
  const normalize=native==='darwin-lstart'?normalizePsStart:(value:string)=>value;
  const prior=normalize(saved),live=normalize(current.generation);
  const valid=(value:string)=>{
    if(native!=='darwin-lstart')return /^(0|[1-9]\d{0,19})$/.test(value)
      &&BigInt(value)<=(native==='win-filetime'?0x7fffffffffffffffn:0xffffffffffffffffn);
    const date=new Date(value+' UTC');
    if(!Number.isFinite(date.getTime()))return false;
    const [dayOfWeek,day,month,year,time]=date.toUTCString().split(' ');
    return value===[dayOfWeek!.slice(0,3),month,day!.replace(/^0/,' '),time,year].join(' ');
  };
  if(!valid(prior)||!valid(live))return 'unknown';
  if(prior===live)return 'alive';
  if(format===native)return 'dead';
  if(native==='win-filetime'&&(prior===current.ticks||prior===current.localTicks))return 'alive';
  return 'unknown';
}
interface ProbeRequest {records:ProbeIdentity[];resolve:(states:ProbeState[])=>void;reject:(error:unknown)=>void}
const probeBatches=new Map<number,ProbeRequest[]>();
const sessionBatches=new WeakMap<object,typeof probeBatches>();
const probeDiagnostics:{batches:number;requests:number;nativeQueries:number;nativeDurationMs:number;last?:{at:number;durationMs:number;pidCount:number;outcome:'ok'|'timeout'|'failed';code?:string}}={batches:0,requests:0,nativeQueries:0,nativeDurationMs:0};
export const processProbeStatus=()=>({...probeDiagnostics,...(probeDiagnostics.last?{last:{...probeDiagnostics.last}}:{})});

export function probeProcesses(records:ProbeIdentity[],timeout=1500,deadline?:number):Promise<ProbeState[]>{
  if(!records.length)return Promise.resolve([]);probeDiagnostics.requests++;

  if(deadline!==undefined)return probeProcessesNow(records,timeout,deadline);

  const session=process.platform==='win32'?windowsIdentitySession():undefined;
  let batches=probeBatches;
  if(session){
    batches=sessionBatches.get(session)??new Map();
    sessionBatches.set(session,batches);
  }
  return new Promise((resolve,reject)=>{
    const pending=batches.get(timeout);if(pending){pending.push({records,resolve,reject});return;}
    const batch:ProbeRequest[]=[{records,resolve,reject}];batches.set(timeout,batch);
    setImmediate(()=>{
      batches.delete(timeout);probeDiagnostics.batches++;
      void probeProcessesNow(batch.flatMap(r=>r.records),timeout).then(states=>{let offset=0;for(const request of batch){request.resolve(states.slice(offset,offset+request.records.length));offset+=request.records.length;}},error=>{for(const request of batch)request.reject(error);});
    });
  });
}

async function probeProcessesNow(records:ProbeIdentity[],timeout:number,deadline?:number):Promise<ProbeState[]>{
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
    const until=Math.min(deadline??Infinity,performance.now()+timeout);
    await Promise.all(pids.map(async pid=>{
      try{const identity=await processGeneration(pid,{deadline:until});if(['Z','X'].includes(identity.state??''))missing.add(pid);else identities.set(pid,{generation:identity.startedAt});}
      catch(error){if((error as BridgeError).code==='process_missing')missing.add(pid);}
    }));
  }
  return records.map(record=>{
    if(!valid(record.pid))return'unknown';
    if(missing.has(record.pid))return'dead';
    const presence=pidPresence(record.pid);
    if(presence!=='alive')return presence;
    const identity=identities.get(record.pid);if(!identity||!record.procStart)return'unknown';
    return compareGeneration(record.procStart,record.generationFormat,identity);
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
  return codexStartupArguments(args).appServerListener===endpoint;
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
  if(process.platform==='win32'){
    const args=windowsArguments(await readWindowsProcessArguments(found,remainingTime(deadline,timeout)));
    if(!args.length)throw new BridgeError('process_identity_unknown','原生进程身份在读取期间改变。');
    return args;
  }
  if(process.platform!=='linux')return readDarwinProcessArguments(found,deadline);

  let cmdline='';
  try{cmdline=readFileSync('/proc/'+found.pid+'/cmdline','utf8');}
  catch(error){if(!['ENOENT','ESRCH'].includes((error as NodeJS.ErrnoException).code??''))throw error;}
  const current=requireProcess((await ancestorGenerations(found.pid,1,remainingTime(deadline,2000)))[0]);
  if(current.startedAt!==found.startedAt)throw new BridgeError('process_identity_unknown','原生进程身份在读取期间改变。');
  if(['Z','X'].includes(current.state??''))throw new BridgeError('process_missing','会话进程已经结束。');
  const args=cmdline.split('\0');
  if(args.at(-1)==='')args.pop();
  if(!args.some(Boolean))throw new BridgeError('process_identity_unknown','Linux 原生进程仍在运行，无法核验命令行。');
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
