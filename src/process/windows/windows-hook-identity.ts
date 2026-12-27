import {embeddedSource} from "../../shared/embedded-source.js";
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { copyFile, mkdtemp, writeFile, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import {bridgeHome} from '../../shared/local-paths.js';
import {readJson} from '../../shared/files.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import { remainingTime } from '../../shared/time-budget.js';
import { delay } from '../../shared/time.js';
import { windowsFileBackoff, windowsPowerShell } from '../../shared/windows-tools.js';
import type { ProcessAncestry, ProcessIdentity } from '../process.js';
import type { WindowsIdentitySession,WindowsHostIdentity,WindowsIdentityMode,WindowsGeneration } from './windows-identity-session.js';
import { WINDOWS_IDENTITY_REVISION } from './identity-revision.js';

const execute=promisify(execFile);
declare const __NXBRIDGE_IDENTITY_REVISION__:string;
declare const __NXBRIDGE_BUNDLED__:boolean;

const identityHomes=new AsyncLocalStorage<{home:string;session?:WindowsIdentitySession}>();
export function withWindowsIdentityHome<T>(home:string,work:()=>Promise<T>,session?:WindowsIdentitySession):Promise<T>{
  return identityHomes.run({home,session},work);
}
export function windowsIdentitySession(home?:string):WindowsIdentitySession|undefined{
  const scope=identityHomes.getStore();
  if(home===undefined||home===scope?.home)return scope?.session;
}
const identityHome=()=>identityHomes.getStore()?.home??(process.env.NXBRIDGE_TEST_SCOPE&&process.env.NXBRIDGE_PROCESS_REGISTRY?path.join(process.env.NXBRIDGE_PROCESS_REGISTRY,'native-identity'):bridgeHome());
const stampFor=(binary:string)=>binary+'.sha256';
const verified=new Map<string,string>();
const preparing=new Map<string,Promise<string>>();
const defaultHelperPreparationMs=10000;
const revision=typeof __NXBRIDGE_IDENTITY_REVISION__==='string'?__NXBRIDGE_IDENTITY_REVISION__:WINDOWS_IDENTITY_REVISION;
const helperBinary=(home:string)=>path.resolve(home,'run','hook-identity-'+revision,'identity.exe');
function testIdentityTemplate(binary:string):string|undefined{
  const fixtures=process.env.NXBRIDGE_TEST_WINDOWS_FIXTURES;
  if(!fixtures||!process.env.NXBRIDGE_TEST_SCOPE||!process.env.NXBRIDGE_PROCESS_REGISTRY)return;
  const template=helperBinary(fixtures);
  if(template!==binary&&existsSync(template))return template;
}
export function windowsHelperStatus(home=identityHome()):{revision:string;binary:string;prepared:boolean}{
  const binary=helperBinary(home);
  return{revision,binary,prepared:existsSync(binary)&&existsSync(stampFor(binary))};
}


const prepareHelperDirectory=                                 embeddedSource("powershell", `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted=@($sid,'S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
try{
  Import-Module ([IO.Path]::Combine($PSHOME,'Modules\\Microsoft.PowerShell.LocalAccounts')) -ErrorAction Stop
  $trusted+=@(Microsoft.PowerShell.LocalAccounts\\Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object {$_.SID.Value})
}catch{}
function Read-Attributes($item) {
  try{return [IO.File]::GetAttributes($item.FullName)}
  catch [IO.FileNotFoundException],[IO.DirectoryNotFoundException]{return $null}
}
function Assert-Trusted($item,$directory,$privateContents) {
  if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw ('Native helper path is a reparse point: '+$item.FullName)}
  $acl=$item.GetAccessControl()
  if($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value){throw ('Native helper path has an untrusted owner: '+$item.FullName)}
  if($null -eq [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0).DiscretionaryAcl){throw ('Native helper path has a null DACL: '+$item.FullName)}
  $mask=if($directory){0x500D0150}else{0x500D0116}
  if($privateContents){$mask=$mask -bor 6}
  foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
    if($rule.AccessControlType -eq 'Allow' -and ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -eq 0 -and ($rule.FileSystemRights -band $mask) -ne 0 -and $trusted -notcontains $rule.IdentityReference.Value){throw ('Native helper path permits untrusted writes: '+$item.FullName)}
  }
}
function Assert-Cache($cache) {
  $attributes=Read-Attributes $cache
  if($null -eq $attributes){return}
  if(($attributes -band [IO.FileAttributes]::Directory) -eq 0){throw ('Native helper cache is not a directory: '+$cache.FullName)}
  Assert-Trusted $cache $true $true
  foreach($name in @('identity.exe','identity.exe.sha256')){
    $file=[IO.FileInfo]::new([IO.Path]::Combine($cache.FullName,$name))
    if($null -ne (Read-Attributes $file)){Assert-Trusted $file $false}
  }
}
$acl=[Security.AccessControl.DirectorySecurity]::new()
$user=[Security.Principal.SecurityIdentifier]::new($sid)
$acl.SetOwner($user);$acl.SetAccessRuleProtection($true,$false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
$temporary=$env:NXBRIDGE_NATIVE_STAGE
$socketMode=$env:NXBRIDGE_NATIVE_SOCKET_MODE
$directory=if($socketMode){$env:NXBRIDGE_NATIVE_CACHE}elseif($temporary){
                                        
  $base=[Environment]::GetFolderPath('LocalApplicationData')
  if(!$base){$base=[Environment]::GetFolderPath('UserProfile')}
  if(!$base -or [IO.Path]::GetFullPath($base) -ne $base){throw 'No absolute Windows profile path for native helper staging.'}
  [IO.Path]::Combine($base,$temporary)
}else{$env:NXBRIDGE_NATIVE_DIRECTORY}
if($temporary -and [IO.Directory]::Exists($directory)){throw 'The private staging directory already exists.'}
$chain=[Collections.Generic.Stack[IO.DirectoryInfo]]::new()
for($item=[IO.DirectoryInfo]::new($directory);$null -ne $item;$item=$item.Parent){$chain.Push($item)}
while($chain.Count -gt 0){
  $item=$chain.Pop()
  $socketLeaf=$socketMode -and $chain.Count -eq 0
  if($socketMode){
    $attributes=Read-Attributes $item
    if($null -eq $attributes){
      if($socketMode -eq 'verify'){[Console]::WriteLine($false);return}
      $item.Create($acl);$item.Refresh();$attributes=[IO.File]::GetAttributes($item.FullName)
    }
    if(($attributes -band [IO.FileAttributes]::Directory) -eq 0){throw ('Native socket path is not a directory: '+$item.FullName)}
  }elseif(!$item.Exists){$item.Create($acl);$item.Refresh()}
  Assert-Trusted $item $true $socketLeaf
}
if($socketMode){[Console]::WriteLine($true);return}
if(!$temporary){Assert-Cache ([IO.DirectoryInfo]::new($env:NXBRIDGE_NATIVE_CACHE))}
[Console]::WriteLine($directory)
`);

const verifyTestTemplateDirectory=                                 embeddedSource("powershell", `
$template=[IO.DirectoryInfo]::new($env:NXBRIDGE_NATIVE_TEST_TEMPLATE)
for($item=$template.Parent;$null -ne $item;$item=$item.Parent){Assert-Trusted $item $true}
Assert-Cache $template
`);

async function trustedDirectory(deadline:number,directory?:string,socketMode?:'verify'|'prepare',template?:string):Promise<string>{
  try{
    const env:NodeJS.ProcessEnv={...process.env,NXBRIDGE_NATIVE_DIRECTORY:directory&&path.dirname(directory),NXBRIDGE_NATIVE_CACHE:directory,NXBRIDGE_NATIVE_SOCKET_MODE:socketMode,NXBRIDGE_NATIVE_STAGE:directory?undefined:'nxb-'+randomUUID().replaceAll('-','').slice(0,12)};
    let script=prepareHelperDirectory;
    if(typeof __NXBRIDGE_BUNDLED__==='undefined'&&template){
      script+=verifyTestTemplateDirectory;
      env['NXBRIDGE_NATIVE_TEST_TEMPLATE']=path.dirname(template);
    }
    const {stdout}=await execute(windowsPowerShell(),['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{
      windowsHide:true,timeout:remainingTime(deadline,Number.MAX_SAFE_INTEGER),encoding:'utf8',
      env,
    });
    return stdout.trim();
  }catch(error){
    const detail=error as {stderr?:string;code?:string|number;syscall?:string};
    if(detail.stderr?.trim())throw new BridgeError('native_identity_unavailable',detail.stderr.split(/\r?\n所在位置|\r?\nAt line:/)[0]!.trim());
    if(detail.syscall?.startsWith('spawn '))throw new BridgeError('native_identity_unavailable','无法启动系统 PowerShell 验证 Windows 助手目录（'+detail.code+'）。');
    throw error;
  }
}


export async function windowsTemporaryDirectory(timeout=10000):Promise<string>{
  return trustedDirectory(performance.now()+timeout);
}


export async function windowsSocketDirectoryAccess(directory:string,mode:'verify'|'prepare',timeout=10000):Promise<boolean>{
  const result=await trustedDirectory(performance.now()+timeout,directory,mode);
  if(result!=='True'&&result!=='False')throw new BridgeError('native_identity_unavailable','Windows 套接字目录核验没有返回完整结果。');
  return result==='True';
}

async function compileHelper(directory:string,deadline:number):Promise<string>{
  const windows=process.env.SystemRoot??process.env.WINDIR??'C:\\Windows',compiler=['Framework64','Framework'].map(name=>path.join(windows,'Microsoft.NET',name,'v4.0.30319','csc.exe')).find(existsSync);
  if(!compiler)throw new BridgeError('native_identity_unavailable','系统 .NET 编译器不可用，无法准备 Windows 原生身份助手。');
  const {windowsHookIdentitySource}=await import('./native-sources.js');
  const source=path.join(directory,'identity.cs'),output=path.join(directory,'identity.exe');await writeFile(source,windowsHookIdentitySource,{encoding:'utf8',flag:'wx'});
  await execute(compiler,['/nologo','/target:exe','/optimize+','/platform:anycpu','/codepage:65001','/out:'+output,source],{windowsHide:true,timeout:remainingTime(deadline,Number.MAX_SAFE_INTEGER)});
  await rm(source);
  return output;
}

function helperGeneration(binary:string):string|undefined{
  try{
    return [binary,stampFor(binary)].map(file=>{
      const stat=lstatSync(file,{bigint:true});
      if(!stat.isFile()||stat.nlink!==1n)throw new BridgeError('native_identity_unavailable','Windows 原生助手路径并非本次准备的普通文件：'+file);
      return [stat.dev,stat.ino,stat.size,stat.ctimeNs,stat.mtimeNs].join(':');
    }).join('/');
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
}
const helperHash=(file:string)=>createHash('sha256').update(readFileSync(file)).digest('hex');
export function preparedWindowsHelper(home=identityHome()):string|undefined{
  const binary=helperBinary(home),generation=helperGeneration(binary);
  if(generation&&verified.get(binary)===generation)return binary;
}
function verifyHelper(binary:string):boolean{
  const generation=helperGeneration(binary);if(!generation)return false;
  if(readFileSync(stampFor(binary),'utf8').trim()!==helperHash(binary))return false;
  verified.set(binary,generation);return true;
}

async function prepareHelper(binary:string,home:string,deadline:number,installing:boolean):Promise<string>{
  const directory=path.dirname(binary),state=path.join(home,'setup-state.json');
  if(!installing&&!windowsHelperStatus(home).prepared&&existsSync(state)&&readJson<{disabled?:boolean}>(state).disabled)throw new BridgeError('uninstalled','nxbridge 已卸载，未创建原生身份助手。');

  const template=typeof __NXBRIDGE_BUNDLED__==='undefined'?testIdentityTemplate(binary):undefined;
  const parent=await trustedDirectory(deadline,directory,undefined,template);
  if(verifyHelper(binary))return binary;
  const staging=await mkdtemp(path.join(parent,'identity-build-'));
  let displaced:string|undefined;
  try{
    if(typeof __NXBRIDGE_BUNDLED__==='undefined'&&template){

      const output=path.join(staging,path.basename(binary));
      if(!helperGeneration(template))throw new BridgeError('native_identity_unavailable','测试助手模板缺少校验文件。');
      await copyFile(template,output,constants.COPYFILE_EXCL);
      await copyFile(stampFor(template),stampFor(output),constants.COPYFILE_EXCL);
      if(!verifyHelper(output))throw new BridgeError('native_identity_unavailable','测试助手模板校验失败。');
      verified.delete(output);
    }else{
      const output=await compileHelper(staging,deadline);
      await writeFile(stampFor(output),helperHash(output)+'\n',{flag:'wx',flush:true});
    }


    let replace=existsSync(directory);
    for(let attempt=0;;attempt++){
      if(verifyHelper(binary))return binary;
      try{
        if(replace){
          const previous=directory+'.invalid-'+randomUUID();
          try{await rename(directory,previous);displaced=previous;}
          catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
          replace=false;
        }
        await rename(staging,directory);
        break;
      }catch(error){
        const wait=windowsFileBackoff(error)?.[attempt];
        if(wait===undefined||performance.now()+wait>=deadline){
          if(verifyHelper(binary))return binary;
          throw error;
        }
        await delay(wait);
        remainingTime(deadline,Infinity);
      }
    }
    if(!verifyHelper(binary))throw new BridgeError('native_identity_unavailable','Windows 原生助手校验失败。');
    return binary;
  }finally{
    await rm(staging,{recursive:true,force:true});
    if(displaced)await rm(displaced,{recursive:true,force:true});
  }
}

export async function windowsHookIdentityHelper(home=identityHome(),timeout=defaultHelperPreparationMs,installing=false):Promise<string>{
  const deadline=performance.now()+timeout,binary=helperBinary(home);
  try{
    if(preparedWindowsHelper(home))return binary;
    let task=preparing.get(binary);
    if(!task){

      task=prepareHelper(binary,home,performance.now()+Math.max(timeout,defaultHelperPreparationMs),installing).finally(()=>preparing.delete(binary));
      preparing.set(binary,task);
    }
    let timer:NodeJS.Timeout|undefined;
    try{
      return await Promise.race([task,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new BridgeError('timeout','Windows 原生助手准备超时。')),remainingTime(deadline,timeout));
      })]);
    }finally{clearTimeout(timer);}
  }catch(error){
    if(error instanceof BridgeError&&(error.code==='uninstalled'||error.code==='timeout'))throw error;
    const stderr=(error as {stderr?:string}).stderr?.trim();
    throw new BridgeError('native_identity_unavailable','Windows 原生助手准备失败，请运行 nxbridge update 重新准备：'+(stderr||describeError(error)));
  }
}


export async function withWindowsDirectoryHelper<T>(action:(binary:string)=>Promise<T>):Promise<T>{
  const deadline=performance.now()+30000;
  let binary:string;
  try{binary=await windowsHookIdentityHelper(undefined,remainingTime(deadline,10000));}
  catch(error){
    if((error as BridgeError).code!=='native_identity_unavailable'&&(error as BridgeError).code!=='uninstalled')throw error;
    const directory=await trustedDirectory(deadline);
    try{return await action(await compileHelper(directory,deadline));}
    finally{await rm(directory,{recursive:true,force:true});}
  }
  return action(binary);
}

const readComplete='\nNXBRIDGE_READ_COMPLETE\n';
export function parseWindowsProcessSnapshot<T>(contents:string):T{
  if(contents.endsWith(readComplete)){
    try{return JSON.parse(contents.slice(0,-readComplete.length)) as T;}catch{                       }
  }
  throw new BridgeError('process_census_incomplete','Windows 原生进程查询没有返回完整快照，未采用部分结果。');
}

async function readProcessSnapshot<T>(helper:string,args:string[],deadline:number):Promise<T>{
  try{
    const {stdout}=await execute(helper,['read-result',...args],{
      windowsHide:true,encoding:'utf8',timeout:remainingTime(deadline,Number.MAX_SAFE_INTEGER),maxBuffer:16*1024*1024,
    });
    return parseWindowsProcessSnapshot<T>(stdout);
  }catch(error){
    const detail=error as {code?:string;signal?:string;killed?:boolean};
    if(detail.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER'||detail.code==='ETIMEDOUT'||detail.code==='timeout'||detail.killed||detail.signal)
      throw new BridgeError('process_census_incomplete','Windows 原生进程查询在完整输出前结束，未采用部分结果。');
    throw error;
  }
}

export async function readWindowsAncestors(pid:number,depth:number,timeout=10000,home=identityHome()):Promise<ProcessAncestry>{
  if(!Number.isSafeInteger(pid)||pid<=0||!Number.isSafeInteger(depth)||depth<=0)throw new BridgeError('process_identity_invalid','Windows 祖先查询参数无效。');
  const session=windowsIdentitySession(home);
  if(session&&!session.takeSingleShot())return{...await session.ancestors(pid,depth,timeout),source:'native'};
  const deadline=performance.now()+timeout;let helper:string;
  try{helper=await windowsHookIdentityHelper(home,remainingTime(deadline,timeout));}
  catch(error){
    if((error as BridgeError).code==='uninstalled'||(error as BridgeError).code==='timeout')throw error;
    throw new BridgeError('native_identity_unavailable','Windows 原生祖先助手准备未完成。');
  }
  let value:ProcessAncestry;
  try{value=await readProcessSnapshot(helper,['ancestors',String(pid),String(depth)],deadline);}
  catch(error){
    if((error as BridgeError).code==='process_census_incomplete')throw error;
    throw windowsAncestryFailure(error);
  }
  return{...value,source:'native'};
}

export function windowsAncestryFailure(error:unknown):BridgeError{
  const detail=error as {code?:string|number;stderr?:string;syscall?:string};

  const spawnFailed=typeof detail.code==='string'&&detail.syscall?.startsWith('spawn ');
  if(spawnFailed||detail.code===1&&detail.stderr?.trim()==='invalid ancestor pid')return new BridgeError('native_identity_unavailable','Windows 原生祖先助手不可用或版本较旧。');
  return new BridgeError('process_identity_unknown','Windows 原生祖先查询未完成，未改用较弱来源。');
}

export async function readWindowsHookIdentity(pid:number,home=identityHome(),host:'codex'|'claude'='codex',timeout=12000,skipOrigin=false):Promise<WindowsHostIdentity>{
  return readWindowsIdentity(pid,home,skipOrigin?`${host}-hook`:host,timeout);
}


export async function readWindowsProcessArguments(identity:Pick<ProcessIdentity,'pid'|'startedAt'>,timeout=10000):Promise<string>{
  const native=await readWindowsIdentity(identity.pid,identityHome(),'process',timeout);
  if(native.pid!==identity.pid||native.procStart!==identity.startedAt)throw new BridgeError('process_identity_unknown','原生参数查询期间进程代次改变。');
  return native.commandLine;
}

async function readWindowsIdentity(pid:number,home:string,host:WindowsIdentityMode,timeout:number):Promise<WindowsHostIdentity>{
  const session=windowsIdentitySession(home);
  if(session&&(host!=='process'||!session.takeSingleShot()))return session.identify(pid,host,timeout);
  const deadline=performance.now()+timeout,helper=await windowsHookIdentityHelper(home,remainingTime(deadline,10000)),began=performance.now();
  try{
    return await readProcessSnapshot(helper,[host,String(pid)],deadline);
  }
  catch(error){
    if((error as BridgeError).code==='process_census_incomplete')throw error;
    const detail=error as Error&{code?:string|number;signal?:string;killed?:boolean;stderr?:string};
    if(host==='process'&&detail.code===1&&detail.stderr?.trim()==='native exact process missing')
      throw new BridgeError('process_missing','会话进程已经结束。');
    throw new BridgeError('process_identity_unknown',`Windows 原生身份查询未完成（耗时 ${Math.round(performance.now()-began)}ms，退出码 ${detail.code??'未知'}，信号 ${detail.signal??'无'}，终止 ${detail.killed===true}）：${detail.stderr?.trim()||detail.message}`);
  }
}

export async function readWindowsProcessGenerations(pids:number[],timeout:number):Promise<WindowsGeneration[]>{
  const session=windowsIdentitySession();
  if(session&&!session.takeSingleShot())return session.probe(pids,timeout);
  const deadline=performance.now()+timeout,helper=await windowsHookIdentityHelper(identityHome(),timeout);
  return readProcessSnapshot(helper,['probe',...pids.map(String)],deadline);
}


export async function windowsBrokerPipeOwner(address:string|undefined,identity:Pick<ProcessIdentity,'pid'|'startedAt'>,deadline:number):Promise<boolean>{
  const name=address?.slice('\\\\.\\pipe\\'.length)??'';
  const helper=await windowsHookIdentityHelper(undefined,remainingTime(deadline,3000));
  return readProcessSnapshot<boolean>(helper,['broker-pipe-owner',name,String(identity.pid),identity.startedAt,
    String(remainingTime(deadline,1000))],deadline);
}

export async function windowsDirectoryBusy(home:string,directory:string,resources:readonly string[]=[]):Promise<boolean>{
  const helper=await windowsHookIdentityHelper(home,10000);
  const code=await readProcessSnapshot<number>(helper,['directory-busy',directory,...resources],performance.now()+3000);
  if(code===5)throw new BridgeError('agy_plugin_access_denied','没有权限改动 '+directory+'。');
  if(code===32||code===33)return true;
  if(code===0)return false;
  throw new BridgeError('agy_plugin_unverified','无法确认 Gemini 插件目录能否移动，暂缓更新。');
}

export async function readWindowsFileOwners(filename:string,deadline:number):Promise<{pid:number;startedAt:string}[]>{
  const helper=await windowsHookIdentityHelper(undefined,remainingTime(deadline,3000));
  return readProcessSnapshot(helper,['file-owners',filename],deadline);
}


export async function stopWindowsProcess(identity:Pick<ProcessIdentity,'pid'|'startedAt'>,timeout:number,options:{deadline?:number;beforeSignal?:()=>void|false}={}):Promise<void>{
  const helper=await windowsHookIdentityHelper(identityHome());
  if(options.beforeSignal?.()===false)return;
  const remaining=options.deadline===undefined?timeout:options.deadline-Date.now();
  if(remaining<=0)throw new BridgeError('process_stop_pending','停止期限已到，保留自有进程和归属记录。');
  const absolute=options.deadline===undefined?[]:[String(BigInt(options.deadline)*10000n+116444736000000000n)];
  const {stdout}=await execute(helper,['stop',String(identity.pid),identity.startedAt,String(remaining),...absolute],{windowsHide:true,timeout:remaining+2000});
  if(JSON.parse(stdout)==='pending')throw new BridgeError('process_stop_pending','自有进程尚未退出，保留归属记录，稍后可重试。');
}

export async function readWindowsJobMembers(job:string,root:{pid:number;startedAt:string},timeout=10000):Promise<ProcessIdentity[]>{
  const deadline=performance.now()+timeout,helper=await windowsHookIdentityHelper(identityHome(),timeout);
  return readProcessSnapshot(helper,['job-members',job,String(root.pid),root.startedAt],deadline);
}

export async function stopWindowsJob(job:string,root:{pid:number;startedAt:string},timeout=5000,beforeSignal?:()=>void,holder?:{pid:number;startedAt:string}):Promise<void>{
  const helper=await windowsHookIdentityHelper(identityHome());
  beforeSignal?.();
  try{
    const {stdout}=await execute(helper,['job-stop',job,String(root.pid),root.startedAt,String(timeout),...(holder?[String(holder.pid),holder.startedAt]:[])],{windowsHide:true,timeout:timeout+2000});
    if(JSON.parse(stdout)==='pending')throw new BridgeError('process_stop_pending','自有 Job 尚未退出，保留归属记录。');
  }catch(error){if((error as {stderr?:string}).stderr?.includes('job_contains_caller'))throw new BridgeError('process_is_caller','要停止的 Job 包含当前命令，未停止。请在外部终端重新执行。');throw error;}
}

export async function readWindowsJobState(job:string,root:{pid:number;startedAt:string},holder:{pid:number;startedAt:string},timeout=10000):Promise<'alive'|'dead'>{
  const session=windowsIdentitySession();
  if(session&&!session.takeSingleShot())return session.jobState(job,root,holder,timeout);
  const deadline=performance.now()+timeout,helper=await windowsHookIdentityHelper(identityHome(),timeout);
  return readProcessSnapshot(helper,['job-state',job,String(root.pid),root.startedAt,String(holder.pid),holder.startedAt],deadline);
}


export async function assignGatedWindowsJob(identity:Pick<ProcessIdentity,'pid'|'startedAt'>,completionFile:string,mode:'direct'|'passive'='direct'):Promise<{name:string;holder:{pid:number;startedAt:string};completionFile:string}>{
  const helper=await windowsHookIdentityHelper(identityHome());
  const {stdout}=await execute(helper,[mode==='passive'?'job-observe':'job-attach',String(identity.pid),identity.startedAt,completionFile],{windowsHide:true,timeout:10000});return JSON.parse(stdout);
}

export async function watchWindowsJobNative(job:string,identity:Pick<ProcessIdentity,'pid'|'startedAt'>,holder?:{pid:number;startedAt:string}):Promise<void>{
  const helper=await windowsHookIdentityHelper(identityHome());
  try{await execute(helper,['job-root',job,String(identity.pid),identity.startedAt,...(holder?[String(holder.pid),holder.startedAt]:[])],{windowsHide:true,timeout:12000});}
  catch(error){throw new BridgeError('launch_owner_unverified','无法交接同一次启动的原生宿主句柄：'+describeError(error));}
}
