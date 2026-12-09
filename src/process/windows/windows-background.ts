import {execFileSync,spawn} from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { retireDeadOwnedProcess, recordSpawnedProcess, rememberOwnedChild, ownedRecordState, completeOwnedContainer, type OwnedProcessRecord, type OwnedProcessRole } from '../owned-processes.js';
import { ownedProcessState } from '../process-stop.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import { deferBackgroundRetry } from '../../hosts/background-state.js';
import {preparedWindowsHelper,windowsHookIdentityHelper} from './windows-hook-identity.js';
import { remainingTime } from '../../shared/time-budget.js';
import { randomUUID } from 'node:crypto';
import { processRegistryDirectory } from '../owned-processes.js';

export const WINDOWS_BACKGROUND_TIMEOUT_MS=20000;
export const WINDOWS_BACKGROUND_EXIT_TIMEOUT_MS=3000;

export function windowsArgument(value:string):string{
  let result='"',slashes=0;
  for(const ch of value){if(ch==='\\'){slashes++;continue;}if(ch==='"'){result+='\\'.repeat(slashes*2+1)+'"';slashes=0;continue;}result+='\\'.repeat(slashes)+ch;slashes=0;}
  return result+'\\'.repeat(slashes*2)+'"';
}

function backgroundRequest(cwd:string,logfile:string,completionFile:string,executable:string,args:string[]):string{
  const fields=[cwd,logfile,completionFile,executable,...args];
  if(fields.some(value=>value.includes('\0')))throw new BridgeError('launch_command_invalid','Windows 启动路径和参数不能包含 NUL 字符。');
  return Buffer.from(fields.join('\0'),'utf16le').toString('base64')+'\n';
}


export function launchCachedWindowsMaintenance(executable:string,args:string[],cwd:string,env:NodeJS.ProcessEnv,logfile:string,deadline?:number):boolean{
  const binary=preparedWindowsHelper(cwd);
  if(!binary)return false;
  execFileSync(binary,['background','broker'],{env,windowsHide:true,maxBuffer:8192,timeout:remainingTime(deadline,350),
    input:backgroundRequest(cwd,logfile,'',executable,args)+'resume\n'});
  return true;
}


export async function probeIndependentWindows(executable:string,env:NodeJS.ProcessEnv):Promise<void>{
  if(process.platform!=='win32')return;
  const unavailable=(cause:string)=>new BridgeError('bootstrap_context_unavailable','当前环境无法启动独立后台，原协调器未改变。请在 Claude/Codex 之外的普通 PowerShell 执行 nxbridge bootstrap。原因：'+cause);
  const deadline=performance.now()+WINDOWS_BACKGROUND_TIMEOUT_MS,binary=await windowsHookIdentityHelper(undefined,WINDOWS_BACKGROUND_TIMEOUT_MS).catch(error=>{throw unavailable(describeError(error));});
  const timeout=remainingTime(deadline,WINDOWS_BACKGROUND_TIMEOUT_MS);
  const tempDirectory=mkdtempSync(path.join(path.dirname(binary),'context-probe-')),logfile=path.join(tempDirectory,'probe.log');
  const helper=spawn(binary,['background','probe'],{env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  let stdout='',stderr='',expired=false;
  helper.stdout.setEncoding('utf8');helper.stderr.setEncoding('utf8');
  helper.stdout.on('data',chunk=>{if(stdout.length<16384)stdout+=chunk.toString('utf8');});helper.stderr.on('data',chunk=>{if(stderr.length<8192)stderr+=chunk.toString('utf8');});helper.stdin.on('error',()=>{});
  const ended=new Promise<number>((resolve,reject)=>{helper.once('error',reject);helper.once('close',code=>resolve(code??1));});
  const timer=setTimeout(()=>{expired=true;helper.kill();},timeout);
  try{
    helper.stdin.end(backgroundRequest(tempDirectory,logfile,'',executable,['-e','']));
    const code=await ended,proof=stdout.split(/\r?\n/).filter(Boolean).map(line=>{try{return JSON.parse(line);}catch{return undefined;}}).find(value=>value?.independent&&value.stopped);
    if(code!==0||!proof||expired)throw unavailable(stderr.trim()||stdout.trim()||'启动环境核验超时');
  }finally{
    clearTimeout(timer);
    try{unlinkSync(logfile);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    try{rmdirSync(tempDirectory);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')process.stderr.write('启动环境探针临时文件清理未完成：'+tempDirectory+'：'+describeError(error)+'\n');}
  }
}

export async function launchIndependentWindows(options:{home:string;executable:string;args:string[];cwd:string;env:NodeJS.ProcessEnv;logfile:string;role:OwnedProcessRole;launchId:string;peerId?:string;configHome?:string;deadline?:number}):Promise<OwnedProcessRecord>{
  if(process.platform!=='win32')throw new BridgeError('background_platform','此启动器仅用于 Windows。');

  const deadline=Math.min(options.deadline??Infinity,performance.now()+WINDOWS_BACKGROUND_TIMEOUT_MS);
  const binary=await windowsHookIdentityHelper(options.home,remainingTime(deadline,WINDOWS_BACKGROUND_TIMEOUT_MS)).catch(error=>{
    const detail=describeError(error);deferBackgroundRetry(options.home,detail);throw new BridgeError('bootstrap_required',detail);
  });
  const mode=options.role==='broker'?'broker':options.role==='codex-runtime'?'handoff':'direct';
  const recordId=randomUUID(),completionFile=mode==='broker'?undefined:path.join(processRegistryDirectory(options.home),recordId+'.json.done');
  const helper=spawn(binary,['background',mode],{env:options.env,windowsHide:true,stdio:['pipe','pipe','pipe']});
  const lines=createInterface({input:helper.stdout}),queue:unknown[]=[];let waiter:((value:any)=>void)|undefined,stderr='',ended=false;
  lines.on('line',line=>{let value:unknown;try{value=JSON.parse(line);}catch{return;}if(waiter){const done=waiter;waiter=undefined;done(value);}else queue.push(value);});
  helper.stderr.setEncoding('utf8');helper.stderr.on('data',data=>{if(stderr.length<8192)stderr+=data;});
  const fail=(error:string)=>{waiter?.({error});waiter=undefined;};
  const exit=new Promise<number>(resolve=>{helper.once('error',error=>{stderr+=describeError(error);ended=true;fail(stderr);resolve(1);});helper.once('close',code=>{ended=true;fail(stderr||'launcher exited');resolve(code??1);});});
  helper.stdin.on('error',error=>{stderr+=describeError(error);fail(stderr);});
  let expired=false;
  const finishInput=(command:string)=>{if(!helper.stdin.destroyed&&!helper.stdin.writableEnded)helper.stdin.end(command+'\n');};
  const next=async():Promise<any>=>queue.length?queue.shift():expired?{error:'launcher timed out'}:ended?{error:stderr||'launcher exited'}:new Promise(resolve=>{waiter=resolve;});
  const left=(limit:number)=>options.deadline===undefined?limit:Math.max(0,Math.min(limit,options.deadline-performance.now()));
  const timer=setTimeout(()=>{expired=true;finishInput('cancel');fail('launcher timed out');},Math.max(0,deadline-performance.now()));
  const boundedExit=async()=>{
    let timeout:NodeJS.Timeout|undefined;
    try{return await Promise.race([exit,new Promise<undefined>(resolve=>{timeout=setTimeout(()=>resolve(undefined),left(WINDOWS_BACKGROUND_EXIT_TIMEOUT_MS));})]);}
    finally{clearTimeout(timeout);}
  };
  let record:OwnedProcessRecord|undefined,resumeSent=false;
  try{
    const helperRecord=await rememberOwnedChild(options.home,helper,'host-control',{},options.launchId);
    if(!helperRecord)throw new BridgeError('background_launch_failed','启动助手未完成原生身份登记。');
    if(expired)throw new BridgeError('bootstrap_required','独立后台启动助手超时，未提交入口执行。');
    helper.stdin.write(backgroundRequest(options.cwd,options.logfile,completionFile??'',options.executable,options.args));
    const ready=await next();
    if(!ready.error)record=await recordSpawnedProcess(options.home,{role:options.role,identity:{pid:ready.pid,parentPid:helper.pid!,name:path.basename(options.executable),image:options.executable,startedAt:ready.generation,procStartFt:ready.generation},parent:helperRecord.identity,proof:{kind:'spawn',launchId:options.launchId},windowsJob:ready.job,windowsHolder:ready.holder,completionFile,...(ready.independent?{windowsIndependent:true as const}:{}),...(options.peerId?{peerId:options.peerId}:{}),...(options.configHome?{configHome:options.configHome}:{})},recordId);
    if(!ready.independent||!record||expired)throw new BridgeError('bootstrap_required','无法核验独立后台：'+(ready.error??stderr));
    resumeSent=true;finishInput('resume');
    const ack=await next();if(!ack.resumed)throw new BridgeError('background_launch_unconfirmed','独立后台启动结果未确认，保留归属记录：'+(ack.error??stderr));
    if(await boundedExit()!==0)throw new BridgeError('background_launch_unconfirmed','启动助手退出异常或未退出，后台状态需核对：'+stderr);
    return record;
  }catch(error){
    finishInput('cancel');const helperExit=await boundedExit();

    const state=record?await (resumeSent?ownedRecordState(record):ownedProcessState(record.identity)):undefined;
    if(record&&state==='dead'){if(!resumeSent)completeOwnedContainer(record);await retireDeadOwnedProcess(record);}
    if(resumeSent||helperExit===undefined||record&&state!=='dead'||stderr.includes('child cleanup unconfirmed:'))throw new BridgeError('background_launch_unconfirmed','入口执行或回收结果未确认，保留启动证据：'+describeError(error));
    deferBackgroundRetry(options.home,describeError(error));throw new BridgeError('bootstrap_required',describeError(error));
  }finally{
    clearTimeout(timer);lines.close();
    if(!ended){
      helper.unref();
      for(const stream of [helper.stdin,helper.stdout,helper.stderr])(stream as unknown as {unref?:()=>void}).unref?.();
    }
  }
}
