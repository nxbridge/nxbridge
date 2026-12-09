import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {lstatSync,readFileSync,readdirSync,readlinkSync,realpathSync,type Stats} from 'node:fs';
import path from 'node:path/posix';
import {promisify} from 'node:util';
import {readMacProcessOutput} from '../hosts/macos-tui.js';
import {parseLsofFields,readDarwinListeners} from '../process/posix/darwin-native.js';
import {psEnvironment} from '../process/posix/posix-process.js';
import {processIdentity,type ProcessIdentity} from '../process/process.js';
import {BridgeError,describeError} from '../shared/errors.js';
import {delay} from '../shared/time.js';
import {remainingTime} from '../shared/time-budget.js';

type SocketStat=Pick<Stats,'dev'|'ino'|'uid'|'mode'|'isSocket'|'isDirectory'|'isSymbolicLink'>;
export interface UnixSocketIo {
  realpath:(file:string)=>string;lstat:(file:string)=>SocketStat;readlink:(file:string)=>string;uid:number;
  identity:(pid:number)=>Promise<ProcessIdentity>;listener:(file:string,pid:number)=>Promise<boolean>;
}
const uid=()=>process.geteuid?.()??process.getuid?.()??-1;
const filesystem=():Pick<UnixSocketIo,'realpath'|'lstat'|'readlink'|'uid'>=>({realpath:realpathSync.native,lstat:lstatSync,readlink:readlinkSync,uid:uid()});
const stamp=(stat:SocketStat)=>[stat.dev,stat.ino].join(':');
const execute=promisify(execFile);


export function literalSocketPath(file:string):string{
  try{return path.join(realpathSync.native(path.dirname(file)),path.basename(file));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return path.resolve(file);throw error;}
}

function linuxSocketAddressBound(matches:(name:string)=>boolean):boolean{
  const [header,...rows]=readFileSync('/proc/net/unix','utf8').trimEnd().split('\n');
  if(!header?.includes('Inode Path'))throw new BridgeError('socket_address_unverified','Unix 套接字表无法核验。');
  for(const line of rows){
    const row=/^\S+:\s+(?:\S+\s+){5}\d+(?:\s+(.*))?$/.exec(line);
    if(!row)throw new BridgeError('socket_address_unverified','Unix 套接字表返回未知记录。');
    if(row[1]&&matches(row[1]))return true;
  }
  return false;
}


export async function requireSocketAddressUnbound(address:string,deadline:number):Promise<void>{
  const expected=literalSocketPath(address),basename=path.basename(expected);
  const matches=(name:string)=>name===address||name.startsWith('/')&&path.basename(name)===basename&&literalSocketPath(name)===expected;
  const occupied=()=>new BridgeError('socket_address_occupied','原公开路径仍有内核套接字绑定，保留入口。');
  if(process.platform==='linux'){

    const until=Math.min(deadline,performance.now()+1500);
    remainingTime(until,1500);
    do{
      if(!linuxSocketAddressBound(matches))return;
      const remaining=until-performance.now();
      if(remaining<=0)break;
      await delay(Math.min(50,remaining));
    }while(performance.now()<until);
    throw occupied();
  }
  if(process.platform==='darwin'){
    try{
      const {stdout,stderr}=await execute('/usr/sbin/lsof',['-nP','-U','-F0pfn'],{
        env:psEnvironment('darwin'),timeout:remainingTime(deadline,5000),maxBuffer:8*1024*1024
      });
      if(stderr.trim()||stdout.trim()&&!stdout.includes('\0'))throw new Error('套接字清单不完整');
      for(const field of stdout.split('\0')){
        const line=field.replace(/^\n+/,'');
        if(line.startsWith('n')&&matches(line.slice(1)))throw occupied();
      }
      return;
    }catch(error){
      if(error instanceof BridgeError)throw error;
      throw new BridgeError('socket_address_unverified','无法确认 macOS 的公开路径已经解除所有绑定。');
    }
  }
  throw new BridgeError('socket_address_unverified','当前系统无法核验 Unix 套接字绑定。');
}


export function codexSocketTarget(filename:string,io:Pick<UnixSocketIo,'realpath'|'uid'>=filesystem()):string{
  const advertised=path.join(io.realpath(path.dirname(filename)),path.basename(filename));
  return path.join(io.realpath('/tmp'),'codex-daemon-'+io.uid,createHash('sha256').update(advertised).digest('hex'));
}


export function codexSocketAlias(filename:string,io:Pick<UnixSocketIo,'realpath'|'readlink'|'uid'>=filesystem()):string{
  const expected=codexSocketTarget(filename,io),target=path.resolve(path.dirname(filename),io.readlink(filename));
  if(target!==expected)throw new BridgeError('shared_backend','App Server socket 链接不符合原生入口派生规则，未授权停止或清理：'+JSON.stringify({requested:filename,resolved:target,expected}));
  return expected;
}


export function linuxSocketListener(table:string,fds:string[],filename:string,canonical:(file:string)=>string=realpathSync.native):boolean{
  return linuxSocketListenerInode(table,fds,filename,canonical)!==undefined;
}
function linuxSocketListenerInode(table:string,fds:string[],filename:string,canonical:(file:string)=>string=realpathSync.native):string|undefined{
  const listeners=linuxSocketListenerInodes(table,filename,canonical);
  return listeners.length===1&&fds.includes('socket:['+listeners[0]+']')?listeners[0]:undefined;
}

function linuxSocketListenerInodes(table:string,filename:string,canonical:(file:string)=>string):string[]{
  return table.split('\n').flatMap(line=>{
    const row=/^\s*\S+\s+\S+\s+\S+\s+([a-f0-9]+)\s+([a-f0-9]+)\s+\S+\s+(\d+)\s+(.+?)\s*$/i.exec(line);
    if(!row||!(parseInt(row[1]!,16)&0x10000)||parseInt(row[2]!,16)!==1)return[];
    try{return canonical(row[4]!)===filename?[row[3]!]:[];}catch{return[];}
  });
}


export function linuxHistoricalSocketListener(table:string,fds:string[],filename:string,canonical:(file:string)=>string=literalSocketPath):boolean{
  const held=new Set(fds);
  return linuxSocketListenerInodes(table,filename,canonical).some(inode=>held.has('socket:['+inode+']'));
}

function linuxSocketDescriptors(pid:number):string[]{
  const directory='/proc/'+pid+'/fd';
  return readdirSync(directory).flatMap(name=>{try{return[readlinkSync(path.join(directory,name))];}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}});
}

function linuxLoopbackRows(endpoint:string,pid:number):string[][]{
  const port=Number(/^ws:\/\/127\.0\.0\.1:(\d+)$/.exec(endpoint)?.[1]);
  if(process.platform!=='linux'||!Number.isInteger(port)||port<1||port>65535||
    readlinkSync('/proc/'+pid+'/ns/net')!==readlinkSync('/proc/self/ns/net'))return[];
  const hex=port.toString(16).toUpperCase().padStart(4,'0');
  const local='0100007F:'+hex,wildcard='00000000:'+hex;
  return readFileSync('/proc/'+pid+'/net/tcp','utf8').split('\n').map(line=>line.trim().split(/\s+/))
    .filter(fields=>fields[1]===local||fields[1]===wildcard);
}


export function linuxLoopbackListenerInode(endpoint:string,pid:number):string|undefined{
  const listeners=linuxLoopbackRows(endpoint,pid).filter(fields=>fields[3]==='0A');
  const [listener]=listeners;
  if(listeners.length===1&&listener?.[1]?.startsWith('0100007F:')&&linuxSocketDescriptors(pid).includes('socket:['+listener[9]+']'))return listener[9];
}
export function linuxOwnsLoopbackListener(endpoint:string,pid:number):boolean{
  return linuxLoopbackListenerInode(endpoint,pid)!==undefined;
}


export function linuxOwnsOnlyLoopbackConnection(endpoint:string,pid:number,clientPort:number):boolean{
  if(!Number.isInteger(clientPort)||clientPort<1||clientPort>65535)return false;
  const peer='0100007F:'+clientPort.toString(16).toUpperCase().padStart(4,'0');
  const active=linuxLoopbackRows(endpoint,pid).filter(fields=>!['0A','06','07'].includes(fields[3]!)),[connection]=active;
  return active.length===1&&connection?.[3]==='01'&&connection[1]!.startsWith('0100007F:')&&connection[2]===peer&&
    linuxSocketDescriptors(pid).includes('socket:['+connection[9]+']');
}

function linuxUnixSocketSnapshot(pid:number):{table:string;fds:string[]}|undefined{
  if(process.platform==='linux'&&readlinkSync('/proc/'+pid+'/ns/net')===readlinkSync('/proc/self/ns/net'))
    return{table:readFileSync('/proc/'+pid+'/net/unix','utf8'),fds:linuxSocketDescriptors(pid)};
}
export function linuxUnixListenerInode(filename:string,pid:number,canonical:(file:string)=>string=realpathSync.native):string|undefined{
  const snapshot=linuxUnixSocketSnapshot(pid);
  if(snapshot)return linuxSocketListenerInode(snapshot.table,snapshot.fds,filename,canonical);
}
export async function macSocketListener(filename:string,pid:number,read=readMacProcessOutput,inspect=readDarwinListeners,canonical:(file:string)=>string=realpathSync.native):Promise<boolean>{
  const files=parseLsofFields(await read('/usr/sbin/lsof',['-nP','-a','-p',String(pid),'-U','-F0pft']));
  const descriptors=files.flatMap(file=>file.pid===pid&&file.type==='unix'&&/^\d+$/.test(file.fd)?[Number(file.fd)]:[]);

  const listeners=await inspect(pid,[...new Set(descriptors)]);
  return listeners.some(file=>{try{return canonical(file)===filename;}catch{return false;}});
}
export async function unixSocketListener(filename:string,pid:number,canonical:(file:string)=>string=realpathSync.native):Promise<boolean>{
  if(process.platform==='linux'){
    return linuxUnixListenerInode(filename,pid,canonical)!==undefined;
  }
  if(process.platform==='darwin')return macSocketListener(filename,pid,undefined,undefined,canonical);
  return false;
}


export async function unixHistoricalSocketListener(address:string,pid:number):Promise<boolean>{
  const filename=literalSocketPath(address);
  if(process.platform==='linux'){
    const snapshot=linuxUnixSocketSnapshot(pid);
    return !!snapshot&&linuxHistoricalSocketListener(snapshot.table,snapshot.fds,filename);
  }
  if(process.platform==='darwin')return macSocketListener(filename,pid,undefined,undefined,literalSocketPath);
  return false;
}

export interface UnixSocketProof {requested:string;resolved:string;kind:'direct'|'codex-alias';pid:number;generation:string;entryStamp:string;socketStamp:string}


export function codexSocketTargetMissing(filename:string,proof?:UnixSocketProof,io=filesystem()):boolean{
  try{
    const target=codexSocketTarget(filename,io);
    if(proof&&(proof.kind!=='codex-alias'||proof.requested!==filename||proof.resolved!==target))return false;
    try{
      const entry=io.lstat(filename);
      if(!entry.isSymbolicLink()||entry.uid!==io.uid||codexSocketAlias(filename,io)!==target||proof&&stamp(entry)!==proof.entryStamp)return false;
    }catch(error){
      if(!proof||(error as NodeJS.ErrnoException).code!=='ENOENT')return false;
    }
    try{io.lstat(target);return false;}catch(error){return(error as NodeJS.ErrnoException).code==='ENOENT';}
  }catch{return false;}
}


export function codexSocketPathMissing(filename:string,io=filesystem()):boolean{
  try{
    const entry=io.lstat(filename);
    if(!entry.isSymbolicLink()||entry.uid!==io.uid)return false;
    const target=codexSocketAlias(filename,io);
    try{io.lstat(target);return false;}catch(error){return(error as NodeJS.ErrnoException).code==='ENOENT';}
  }catch(error){return(error as NodeJS.ErrnoException).code==='ENOENT';}
}


export function currentCodexSocketAlias(proof:UnixSocketProof,io=filesystem()):boolean{
  if(proof.kind!=='codex-alias')return false;
  try{
    const entry=io.lstat(proof.requested),directory=io.lstat(path.dirname(proof.resolved)),socket=io.lstat(proof.resolved);
    return entry.isSymbolicLink()&&entry.uid===io.uid&&codexSocketAlias(proof.requested,io)===proof.resolved
      &&directory.isDirectory()&&directory.uid===io.uid&&(directory.mode&0o777)===0o700
      &&socket.isSocket()&&socket.uid===io.uid&&stamp(entry)===proof.entryStamp&&stamp(socket)===proof.socketStamp;
  }catch{return false;}
}
export function currentUnixSocketProof(proof:UnixSocketProof,io=filesystem()):boolean{
  if(proof.kind==='codex-alias')return currentCodexSocketAlias(proof,io);
  try{const entry=io.lstat(proof.requested);return entry.isSocket()&&io.realpath(proof.requested)===proof.resolved&&stamp(entry)===proof.entryStamp;}
  catch{return false;}
}

export async function proveUnixCodexSocket(filename:string,native:ProcessIdentity,io:UnixSocketIo={...filesystem(),identity:processIdentity,listener:unixSocketListener}):Promise<UnixSocketProof>{
  const details:Record<string,unknown>={requested:filename,expectedPid:native.pid,expectedGeneration:native.startedAt};
  try{
    const before=await io.identity(native.pid);details.observedGeneration=before.startedAt;
    if(before.startedAt!==native.startedAt||before.image!==native.image)throw new Error('进程代次或映像已改变');
    const entry=io.lstat(filename),alias=entry.isSymbolicLink();
    details.resolved=alias?path.resolve(path.dirname(filename),io.readlink(filename)):io.realpath(filename);details.kind=alias?'codex-alias':'direct';
    if(alias)details.expectedTarget=codexSocketTarget(filename,io);
    const resolved=alias?codexSocketAlias(filename,io):io.realpath(filename);
    const socket=alias?io.lstat(resolved):entry;

    if(!socket.isSocket()||socket.isSymbolicLink())throw new Error('目标不是实际 socket');
    const entryStamp=stamp(entry),socketStamp=stamp(socket);
    details.listenerVerified=await io.listener(resolved,native.pid);
    if(!details.listenerVerified)throw new Error('记录的进程没有持有该监听 socket');
    const after=await io.identity(native.pid);details.observedGeneration=after.startedAt;
    if(after.startedAt!==native.startedAt||after.image!==native.image)throw new Error('监听核验期间进程代次或映像改变');
    if(stamp(io.lstat(filename))!==entryStamp||stamp(io.lstat(resolved))!==socketStamp||io.realpath(filename)!==resolved)throw new Error('监听核验期间端点或链接改变');
    return{requested:filename,resolved,kind:alias?'codex-alias':'direct',pid:native.pid,generation:native.startedAt,entryStamp,socketStamp};
  }catch(error){
    throw Object.assign(new BridgeError('shared_backend','无法核验专用 App Server socket：'+describeError(error)+'；核验信息：'+JSON.stringify(details)),{socketProof:details});
  }
}
