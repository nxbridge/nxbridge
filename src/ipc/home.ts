import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,unlinkSync,lstatSync,readdirSync} from 'node:fs';
import {userInfo} from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {BridgeError} from '../shared/errors.js';
import {privateDirectory} from '../process/permissions.js';
import {sameDirectory} from '../shared/files.js';
import {windowsPowerShell} from '../shared/windows-tools.js';
import {windowsSocketDirectoryAccess} from '../process/windows/windows-hook-identity.js';
import {bridgeHome,checkPrivateSocketDirectory,ownedSocketDirectories,ownedSocketSelection,persistentOwnedSocketDirectory,socketDirectoryRecordFile,type OwnedSocketSelection} from '../shared/local-paths.js';
import {atomicWriteFileAsync} from '../storage/atomic-file.js';
import {codexSocketAlias} from './unix-socket.js';
import {ipcTokenFile,ipcAuthTokenFile} from './token.js';
import {initializeLegacyAdmission} from './legacy-admission.js';
const execute=promisify(execFile);
export async function ensureHome(home = bridgeHome(),repair=false): Promise<void> {
  await privateDirectory(home,repair,repair);
  const run=path.join(home,'run');
  await privateDirectory(run,repair);
  if(process.platform!=='win32'||repair&&existsSync(socketDirectoryRecordFile(home))){
    const location=await pinSocketDirectory(home);
    if(location.kind!=='legacy'&&location.directory!==run)await prepareSocketDirectory(location,repair);
  }
  const tokenPath=ipcTokenFile(home);
  const upgrading=existsSync(tokenPath),authPath=ipcAuthTokenFile(home);
  initializeLegacyAdmission(home,upgrading&&!existsSync(authPath));
  for(const file of [tokenPath,authPath]){
    if(existsSync(file))continue;
    try { await atomicWriteFileAsync(file,randomBytes(32).toString('hex'),{exclusive:true}); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
}

async function pinSocketDirectory(home:string):Promise<OwnedSocketSelection>{
  let location=ownedSocketSelection(home);
  if(!location.pending)return location;
  if(location.kind==='persistent')checkPrivateSocketDirectory(location.directory);
  if(location.kind==='windows'){
    const {directory,pending,windowsAlternatives}=location;let lastError:BridgeError|undefined;
    for(const candidate of [directory,...windowsAlternatives??[]])try{
      await windowsSocketDirectoryAccess(candidate,'prepare');
      location={kind:'windows',directory:candidate,pending:{...pending,directory:candidate}};lastError=undefined;break;
    }catch(error){
      if(!(error instanceof BridgeError)||error.code!=='native_identity_unavailable')throw error;
      lastError=error;
    }
    if(lastError)throw new BridgeError('socket_directory_conflict','无法找到可核实归属的 Windows 套接字目录。'+lastError.message);
  }
  await privateDirectory(path.join(home,'run'));
  const file=socketDirectoryRecordFile(home);
  try{await atomicWriteFileAsync(file,JSON.stringify(location.pending)+'\n',{exclusive:true});}
  catch(error){
    if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;
    const published=ownedSocketSelection(home);
    if(published.pending)throw new BridgeError('socket_directory_conflict','Unix socket 位置记录正在改变，请重试。');
    return published;
  }
  return location;
}

async function prepareSocketDirectory({kind,directory,pending}:OwnedSocketSelection,repair=false):Promise<string>{
  if(kind==='windows'){

    if(!pending)await windowsSocketDirectoryAccess(directory,'prepare');
    if(repair)await privateDirectory(directory,true,true);
    return directory;
  }
  if(kind){
    if(!checkPrivateSocketDirectory(directory)&&kind==='legacy')
      throw new BridgeError('socket_directory_conflict',`旧 Unix socket 目录已丢失，无法继续使用原连接位置：${directory}`);
  }else if(process.platform!=='win32'&&existsSync(directory)){
    const stat=lstatSync(directory);
    if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==userInfo().uid)throw new BridgeError('socket_directory_conflict','Unix socket 目录不属于当前用户或不是实际目录，未修改。');
  }
  await privateDirectory(directory,repair,repair);return directory;
}

export async function socketDirectory(home = bridgeHome(),repair=false):Promise<string> {
  return prepareSocketDirectory(await pinSocketDirectory(home),repair);
}


export async function moveBrokerSocketDirectory(home:string,legacyDirectory:string):Promise<void>{
  const directory=persistentOwnedSocketDirectory(home);
  await prepareSocketDirectory({kind:'persistent',directory});
  await atomicWriteFileAsync(socketDirectoryRecordFile(home),JSON.stringify({version:1,kind:'persistent',directory,legacyDirectory})+'\n');
}

export function ownedSocketFile(home:string,endpoint:string,includeUnpinnedWindows=false):string|undefined{
  if(!endpoint.startsWith('unix://'))return;
  const filename=path.resolve(endpoint.slice(7)),directory=path.dirname(filename);
  if(path.extname(filename)!=='.sock'||!ownedSocketDirectories(home,includeUnpinnedWindows).some(owned=>process.platform==='win32'
    ?directory.toLowerCase()===path.resolve(owned).toLowerCase():sameDirectory(directory,owned)))return;
  return filename;
}

export async function removeOwnedSocket(home:string,endpoint:string):Promise<string|undefined>{
  const filename=ownedSocketFile(home,endpoint);
  const retained=()=>{
    const displayPath=endpoint.slice(7).replace(/[\u0000-\u001f\u007f-\u009f]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
    return'保留了一个没能核实归属的旧本机通信文件：'+displayPath+'（不确定是否由这次停止的进程留下，所以没有删除）。进程本身已按核验结果单独处理，无需处理这个文件。';
  };
  if(!filename)return endpoint.startsWith('unix://')?retained():undefined;
  if(process.platform==='win32'&&path.dirname(filename).toLowerCase()!==path.resolve(home,'run').toLowerCase())try{
    if(!await windowsSocketDirectoryAccess(path.dirname(filename),'verify'))return retained();
  }catch(error){
    if(error instanceof BridgeError&&error.code==='native_identity_unavailable')return retained();
    throw error;
  }
  if(process.platform!=='win32')try{
    const entry=lstatSync(filename);
    if(entry.isSymbolicLink()){
      if(entry.uid!==(process.geteuid?.()??process.getuid?.()))throw new BridgeError('socket_owner_changed','socket 入口已不属于当前用户，保留文件。');
      codexSocketAlias(filename);
    }else if(!entry.isSocket())throw new BridgeError('socket_type_changed','socket 入口已被其他文件替换，保留文件。');
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}


  try{unlinkSync(filename);}catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    if(code==='ENOENT')return;
    if(process.platform!=='win32'||!['EACCES','EPERM'].includes(code??''))throw error;
    await execute(windowsPowerShell(),['-NoLogo','-NoProfile','-NonInteractive','-Command','Remove-Item -LiteralPath $env:NXBRIDGE_SOCKET_FILE -Force -ErrorAction Stop'],{windowsHide:true,timeout:10000,env:{...process.env,NXBRIDGE_SOCKET_FILE:filename},encoding:'utf8'});
  }
}


export function removeDanglingCodexSockets(home:string):string[]{
  if(process.platform==='win32')return[];
  return ownedSocketDirectories(home).flatMap(removeDanglingSocketAliases);
}

function removeDanglingSocketAliases(directory:string):string[]{
  const removed:string[]=[];let names:string[];
  try{names=readdirSync(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}
  for(const name of names.filter(value=>/^cx-[a-f0-9]{16}\.sock$/.test(value))){
    const filename=path.join(directory,name);let entry;
    try{
      entry=lstatSync(filename);if(!entry.isSymbolicLink()||entry.uid!==(process.geteuid?.()??process.getuid?.()))continue;
      const target=codexSocketAlias(filename);
      try{lstatSync(target);continue;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      const current=lstatSync(filename);if(current.dev!==entry.dev||current.ino!==entry.ino||!current.isSymbolicLink())continue;
      unlinkSync(filename);removed.push(filename);
    }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT'||error instanceof BridgeError&&error.code==='shared_backend')continue;throw error;}
  }
  return removed;
}
