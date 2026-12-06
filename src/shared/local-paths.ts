import { homedir, tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import {BridgeError} from './errors.js';

export const bridgeHome=()=>path.resolve(process.env.NXBRIDGE_HOME||path.join(homedir(),'.nxbridge'));
export const codexHome=()=>path.resolve(process.env.CODEX_HOME||path.join(homedir(),'.codex'));
export const claudeHome=()=>path.resolve(process.env.CLAUDE_CONFIG_DIR||path.join(homedir(),'.claude'));

const ownedSocketSuffix='x'.repeat(24);
const ownedSocketMaxBytes=99;
const socketBytes=(directory:string,suffix:string,paths=path.posix)=>Buffer.byteLength(paths.join(directory,suffix));
const persistentSocketName=(root:string)=>'.nxb-'+createHash('sha256').update(root).digest('hex').slice(0,12);
const legacySocketName=(home:string)=>'nxb-'+createHash('sha256').update(home+userInfo().username).digest('hex').slice(0,16);

type SocketDirectoryRecord={version:1;kind:'legacy'|'persistent'|'windows';directory:string;legacyDirectory?:string;home?:string};
export type OwnedSocketSelection={directory:string;kind?:SocketDirectoryRecord['kind'];legacyDirectory?:string;pending?:SocketDirectoryRecord;windowsAlternatives?:string[]};
export const socketDirectoryRecordFile=(home:string)=>path.join(home,'run','socket-directory.json');
export const persistentOwnedSocketDirectory=(home:string,userHome=homedir())=>persistentSocketLocation(home,ownedSocketSuffix,userHome,ownedSocketMaxBytes);

export function persistentSocketLocation(home:string,socketSuffix:string,userHome=homedir(),maxBytes=103):string{
  const root=path.posix.resolve(home),local=path.posix.join(root,'run');
  const fits=(directory:string)=>socketBytes(directory,socketSuffix)<=maxBytes;
  if(fits(local))return local;
  const directory=path.posix.resolve(userHome,persistentSocketName(root));
  if(!fits(directory))throw new BridgeError('socket_path_too_long','持久 Unix socket 路径过长，请将 NXBRIDGE_HOME 设置为较短的绝对路径。');
  return directory;
}

export function legacyOwnedSocketDirectory(home:string,temporary=tmpdir(),platform:NodeJS.Platform=process.platform):string{
  const paths=platform==='win32'?path.win32:path.posix;
  let directory=paths.join(home,'run');
  const fits=(value:string)=>socketBytes(value,ownedSocketSuffix,paths)<=ownedSocketMaxBytes;
  if(!fits(directory)){
    const name=legacySocketName(home);
    directory=paths.join(temporary,name);
    if(!fits(directory)&&platform!=='win32')directory=paths.join('/tmp',name);
    if(!fits(directory))throw new BridgeError('socket_path_too_long','没有找到满足 Unix socket 长度限制的临时目录。');
  }
  return directory;
}

export function checkPrivateSocketDirectory(directory:string,platform=process.platform):boolean{
  const info=lstatSync(directory,{throwIfNoEntry:false});
  if(info&&(!info.isDirectory()||platform!=='win32'&&(info.uid!==userInfo().uid||(info.mode&0o077)!==0)))
    throw new BridgeError('socket_directory_conflict',`Unix socket 需要当前用户独用的实际目录：${directory}`);
  return !!info;
}

function socketDirectoryMatches(directory:unknown,name:string,paths=path.posix):boolean{
  return typeof directory==='string'&&paths.isAbsolute(directory)&&paths.basename(directory)===name&&
    socketBytes(directory,ownedSocketSuffix,paths)<=ownedSocketMaxBytes;
}

function windowsSocketCandidates(home:string,temporary:string,userHome:string):string[]{
  const paths=path.win32,name=legacySocketName(home),appData=paths.resolve(process.env.LOCALAPPDATA||paths.join(userHome,'AppData','Local'));
  return [...new Set([paths.join(appData,'nxb',name.slice(4)),paths.join(appData,name),paths.resolve(temporary,name)])]
    .filter(directory=>socketBytes(directory,ownedSocketSuffix,paths)<=ownedSocketMaxBytes);
}

function readSocketDirectoryRecord(home:string,platform:NodeJS.Platform):SocketDirectoryRecord|undefined{
  const file=socketDirectoryRecordFile(home);
  let raw:string;
  try{raw=readFileSync(file,'utf8');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  const invalid=()=>new BridgeError('socket_directory_conflict',`Unix socket 位置记录无效：${file}`);
  let record:SocketDirectoryRecord;
  try{record=JSON.parse(raw);}catch{throw invalid();}
  if(record?.version!==1)throw invalid();
  if(platform==='win32'){

    if(record.kind!=='windows'||typeof record.home!=='string'||!path.win32.isAbsolute(record.home)||
      path.win32.resolve(record.home).toLowerCase()!==path.win32.resolve(home).toLowerCase()||
      typeof record.directory!=='string'||path.win32.resolve(record.directory)!==record.directory||record.legacyDirectory!==undefined)throw invalid();
    const name=legacySocketName(record.home);
    if(!socketDirectoryMatches(record.directory,name,path.win32)&&!(path.win32.basename(path.win32.dirname(record.directory))==='nxb'&&
      socketDirectoryMatches(record.directory,name.slice(4),path.win32)))throw invalid();
    return record;
  }
  if(record.kind!=='legacy'&&record.kind!=='persistent')throw invalid();
  const expected=record.kind==='legacy'?legacySocketName(home):persistentSocketName(path.posix.resolve(home));
  if(!socketDirectoryMatches(record.directory,expected))throw invalid();
  if(record.legacyDirectory!==undefined&&(record.kind!=='persistent'||!socketDirectoryMatches(record.legacyDirectory,legacySocketName(home))))throw invalid();
  return record;
}

function shortOwnedSocketDirectory(home:string,platform:NodeJS.Platform):string|undefined{
  const paths=platform==='win32'?path.win32:path.posix,local=paths.join(home,'run');
  if(socketBytes(local,ownedSocketSuffix,paths)<=ownedSocketMaxBytes)return local;
}

export function ownedSocketSelection(home:string,temporary=tmpdir(),platform:NodeJS.Platform=process.platform,userHome=homedir()):OwnedSocketSelection{
  const shortDirectory=shortOwnedSocketDirectory(home,platform);
  if(shortDirectory)return{directory:shortDirectory};
  let record=readSocketDirectoryRecord(home,platform);
  if(platform==='win32'){
    if(record)return{kind:'windows',directory:record.directory};
    const original=path.win32.resolve(home),[directory,...windowsAlternatives]=windowsSocketCandidates(original,temporary,userHome);
    if(!directory)throw new BridgeError('socket_path_too_long','没有找到满足 Windows Unix socket 长度限制的目录。');
    return{kind:'windows',directory,pending:{version:1,kind:'windows',directory,home:original},windowsAlternatives};
  }
  if(!record){

    const local=path.join(home,'run');
    const prior=existsSync(path.join(local,'token'))||existsSync(path.join(local,'auth-token'))||
      existsSync(path.join(home,'bin','runtime.json'))||existsSync(path.join(home,'setup-state.json'));

    if(prior)record=readSocketDirectoryRecord(home,platform);
    if(!record){
      const kind=prior?'legacy':'persistent';
      const directory=prior?legacyOwnedSocketDirectory(home,temporary,platform):persistentOwnedSocketDirectory(home,userHome);
      if(!path.posix.isAbsolute(directory))throw new BridgeError('socket_directory_conflict',`Unix socket 目录必须使用绝对路径：${directory}`);
      return{directory,kind,pending:{version:1,kind,directory}};
    }
  }
  return{directory:record.directory,kind:record.kind,legacyDirectory:record.legacyDirectory};
}

export function ownedSocketDirectory(home:string,temporary=tmpdir(),platform:NodeJS.Platform=process.platform,userHome=homedir()):string{
  const selection=ownedSocketSelection(home,temporary,platform,userHome);
  if(selection.kind)checkPrivateSocketDirectory(selection.directory,platform);
  return selection.directory;
}


export function ownedSocketDirectories(home:string,includeUnpinnedWindows=false):string[]{
  if(process.platform==='win32'){
    const shortDirectory=shortOwnedSocketDirectory(home,'win32');
    if(shortDirectory)return[shortDirectory];
    const record=readSocketDirectoryRecord(home,'win32'),directories=record?[record.directory]:[];
    if(!includeUnpinnedWindows)return directories;

    const legacy=path.win32.resolve(tmpdir(),legacySocketName(record?.home??home));
    if(socketBytes(legacy,ownedSocketSuffix,path.win32)<=ownedSocketMaxBytes&&legacy.toLowerCase()!==record?.directory.toLowerCase())directories.push(legacy);
    return directories;
  }
  const selection=ownedSocketSelection(home),directories=[selection.directory];
  if(selection.kind)checkPrivateSocketDirectory(selection.directory);
  if(selection.legacyDirectory)try{
    if(checkPrivateSocketDirectory(selection.legacyDirectory))directories.push(selection.legacyDirectory);
  }catch(error){
    if(!['socket_directory_conflict','EACCES','EPERM','ENOTDIR'].includes((error as {code?:string}).code??''))throw error;
  }
  return directories;
}
export function ipcAddress(home:string):string{
  return process.platform==='win32'?`\\\\.\\pipe\\nxbridge-${createHash('sha256').update(home).digest('hex').slice(0,24)}`:path.join(ownedSocketDirectory(home),'broker.sock');
}
