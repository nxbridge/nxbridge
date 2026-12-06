import {embeddedSource} from "../shared/embedded-source.js";
import { randomUUID } from 'node:crypto';
import { writeFileSync, renameSync, unlinkSync, linkSync, statSync, openSync, closeSync, fchmodSync, fsyncSync } from 'node:fs';
import {execFile,execFileSync} from 'node:child_process';
import {link,open,rename,stat,unlink,writeFile,type FileHandle} from 'node:fs/promises';
import path from 'node:path';
import { windowsFileLockOwners,windowsFileLockOwnersAsync } from '../process/windows/windows-file-lock.js';
import {syncDirectory,syncDirectoryAsync} from './state-directory.js';
import {delay} from '../shared/time.js';
import {windowsPowerShell} from '../shared/windows-tools.js';

const BACKOFF=[20,40,80,160,320,640];
const sleeper=new Int32Array(new SharedArrayBuffer(4));
type FileOperation<T=unknown>={sync:()=>T;async:()=>Promise<T>};
type FileSteps<T>=Generator<FileOperation,T,unknown>;
type RetryOptions<Wait,Diagnosis>={platform?:NodeJS.Platform;wait?:(ms:number)=>Wait;diagnose?:(file:string)=>Diagnosis};


function* perform<T>(sync:()=>T,asynchronous:()=>Promise<T>):FileSteps<T>{return(yield{sync,async:asynchronous}) as T;}
function runSync<T>(steps:FileSteps<T>):T{
  let step=steps.next();
  while(!step.done){
    let result:unknown;
    try{result=step.value.sync();}catch(error){step=steps.throw(error);continue;}
    step=steps.next(result);
  }
  return step.value;
}
async function runAsync<T>(steps:FileSteps<T>):Promise<T>{
  let step=steps.next();
  while(!step.done){
    let result:unknown;
    try{result=await step.value.async();}catch(error){step=steps.throw(error);continue;}
    step=steps.next(result);
  }
  return step.value;
}

function* retry<T>(operation:FileOperation<T>,filename:string,sync:RetryOptions<void,string>={},async:RetryOptions<Promise<void>,Promise<string>>={}):FileSteps<T>{
  for(let attempt=0;;attempt++)try{return yield* perform(operation.sync,operation.async);}catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if((sync.platform??async.platform??process.platform)!=='win32'||!['EPERM','EBUSY','EACCES'].includes(code??''))throw error;
    if(attempt>=BACKOFF.length){
      if(error instanceof Error){
        const owners=yield* perform(()=> (sync.diagnose??windowsFileLockOwners)(filename),()=> (async.diagnose??windowsFileLockOwnersAsync)(filename));
        error.message=`${filename}：${error.message}；${owners} 未删除或绕过目标文件；请关闭占用后重新运行原命令。`;
      }
      throw error;
    }
    const ms=BACKOFF[attempt]!;
    yield* perform(()=>{if(sync.wait)sync.wait(ms);else Atomics.wait(sleeper,0,0,ms);},()=> (async.wait??delay)(ms));
  }
}
export function retryWindowsFileOperation<T>(operation:()=>T,filename:string,options:RetryOptions<void,string>={}):T{
  return runSync(retry({sync:operation,async:async()=>operation()},filename,options));
}
export function retryWindowsFileOperationAsync<T>(operation:()=>Promise<T>,filename:string,options:RetryOptions<Promise<void>,Promise<string>>={}):Promise<T>{
  return runAsync(retry({sync:()=>{throw new Error('异步文件操作不能同步执行');},async:operation},filename,{},options));
}

export interface AtomicWriteOptions {exclusive?:boolean;durability?:'durable'|'buffered';temporaryToken?:string;preservePermissions?:boolean}


export function atomicWriteText(filename:string,text:string,options:AtomicWriteOptions={}):void{
  atomicWriteFile(filename,text,options);
}

export function atomicWriteFile(filename:string,content:string|Buffer,options:AtomicWriteOptions={}):void{
  runSync(writeSteps(filename,content,options));
}
export function atomicWriteFileAsync(filename:string,content:string|Buffer,options:AtomicWriteOptions={}):Promise<void>{
  return runAsync(writeSteps(filename,content,options));
}


const replace=                                 embeddedSource("powershell", `
$ErrorActionPreference='Stop'
$acl=[IO.FileInfo]::new($env:NXBRIDGE_REPLACE_TARGET).GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
$acl.SetAccessRuleProtection($true,$true)
$stage=[IO.FileStream]::new($env:NXBRIDGE_REPLACE_SOURCE,[IO.FileMode]::CreateNew,[Security.AccessControl.FileSystemRights]::WriteData,[IO.FileShare]::None,4096,[IO.FileOptions]::WriteThrough,$acl)
try{
  try{[Console]::OpenStandardInput().CopyTo($stage);$stage.Flush($true)}finally{$stage.Dispose()}
  [IO.File]::Replace($env:NXBRIDGE_REPLACE_SOURCE,$env:NXBRIDGE_REPLACE_TARGET,[NullString]::Value,$false)
}catch{
  try{[IO.File]::Delete($env:NXBRIDGE_REPLACE_SOURCE)}catch{[Console]::Error.WriteLine($_.Exception.Message)}
  throw
}
`);
function* replaceWindowsProfile(filename:string,temporary:string,content:string|Buffer):FileSteps<void>{
  const executable=windowsPowerShell(),args=['-NoLogo','-NoProfile','-NonInteractive','-Command',replace];
  const options={env:{...process.env,NXBRIDGE_REPLACE_SOURCE:temporary,NXBRIDGE_REPLACE_TARGET:filename},windowsHide:true,timeout:5000};
  try{
    yield* perform(()=>{execFileSync(executable,args,{...options,input:content,stdio:['pipe','pipe','pipe']});},()=>new Promise<void>((resolve,reject)=>{
      const child=execFile(executable,args,options,error=>{if(error)reject(error);else resolve();});
      child.stdin!.on('error',()=>{});child.stdin!.end(content);
    }));
  }catch(error){
    if(error instanceof Error)error.message+=` 如替换进程被中断，请核对暂存路径 ${temporary}。`;
    throw error;
  }
}

async function existingFile(filename:string){try{return await stat(filename);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}}
function* writeSteps(filename:string,content:string|Buffer,options:AtomicWriteOptions):FileSteps<void>{
  const exclusive=options.exclusive??false,durable=options.durability!=='buffered';
  const original=options.preservePermissions?yield* perform(()=>statSync(filename,{throwIfNoEntry:false}),()=>existingFile(filename)):undefined;
  const temporary=filename+'.'+(options.temporaryToken??randomUUID())+'.tmp';
  let failure:unknown,temporaryPresent=false;
  try{
    if(original&&process.platform==='win32'&&!exclusive){
      yield* replaceWindowsProfile(filename,temporary,content);
    }else{
      const preserveMode=original&&process.platform!=='win32'?original.mode&0o777:undefined;
      const mode=options.preservePermissions&&preserveMode===undefined?0o666:0o600;
      const stage=yield* perform<{fd:number;handle?:FileHandle}>(()=>({fd:openSync(temporary,'wx',mode)}),async()=>{
        const handle=await open(temporary,'wx',mode);return{fd:handle.fd,handle};
      });
      temporaryPresent=true;
      try{
        const writeOptions={encoding:'utf8' as const,flush:durable&&preserveMode===undefined};
        yield* perform(()=>writeFileSync(stage.fd,content,writeOptions),()=>writeFile(stage.handle!,content,writeOptions));
        if(preserveMode!==undefined){
          yield* perform(()=>fchmodSync(stage.fd,preserveMode),()=>stage.handle!.chmod(preserveMode));
          if(durable)yield* perform(()=>fsyncSync(stage.fd),()=>stage.handle!.sync());
        }
      }finally{yield* perform(()=>closeSync(stage.fd),()=>stage.handle!.close());}
      yield* retry({sync:()=>exclusive?linkSync(temporary,filename):renameSync(temporary,filename),
        async:()=>exclusive?link(temporary,filename):rename(temporary,filename)},filename);
      if(!exclusive)temporaryPresent=false;
    }

    if(durable)yield* perform(()=>syncDirectory(path.dirname(filename)),()=>syncDirectoryAsync(path.dirname(filename)));
  }catch(error){failure=error;throw error;}
  finally{
    try{if(temporaryPresent)yield* retry({sync:()=>unlinkSync(temporary),async:()=>unlink(temporary)},temporary);}catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT'){
        if(failure instanceof Error)failure.message+=` 临时文件待清理：${temporary}。`;
        else if(!failure)throw error;
      }
    }
  }
}
