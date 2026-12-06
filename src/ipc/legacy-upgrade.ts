import {spawn} from 'node:child_process';
import {lstatSync,realpathSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {Duplex} from 'node:stream';
import {processAncestors} from '../process/process.js';
import {windowsHookIdentityHelper} from '../process/windows/windows-hook-identity.js';
import {BridgeError} from '../shared/errors.js';
import {lineSplitter} from '../shared/line-splitter.js';
import {remainingTime} from '../shared/time-budget.js';
import {RpcClient} from './rpc.js';

type Generation={pid:number;startedAt:string};
type LegacyEndpoint='broker'|'claude-worker';
export const unverifiedLegacyBroker=()=>new BridgeError('legacy_broker_unverified','nxbridge 没能确认正在运行的旧版后台服务是本机自己的，所以没有自动升级它；原来的后台服务和会话都还在，没有被停掉。请用启动 nxbridge 时的同一个账户和权限（例如同样以管理员身份）打开系统终端，运行 nxbridge update；还不行的话，查看 nxbridge 目录下的 run/broker.log。');

async function windowsTransport(home:string,address:string,expected:Generation,deadline:number):Promise<Duplex>{
  if(!/^\\\\\.\\pipe\\(?:nxbridge-[0-9a-f]{24}|nxb-h-[0-9a-f]{16}-[0-9a-f]{16})$/.test(address))throw unverifiedLegacyBroker();
  const binary=await windowsHookIdentityHelper(home,remainingTime(deadline,10000));
  const timeout=remainingTime(deadline,2000);
  const child=spawn(binary,['bridge-verified-pipe',address,String(expected.pid),expected.startedAt,String(timeout)],{windowsHide:true,stdio:'pipe'});
  const stream=Duplex.from({readable:child.stdout,writable:child.stdin});
  stream.on('error',()=>{});stream.once('close',()=>child.kill());
  child.on('error',()=>stream.destroy());child.stderr.resume();
  try{
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>finish(false),timeout);
      const closed=()=>finish(false);
      const receive=lineSplitter(64,{line:line=>finish(line==='NXBRIDGE_LEGACY_PIPE_READY'||line==='NXBRIDGE_LEGACY_PIPE_READY\r'),overflow:closed,stopped:()=>stream.destroyed});
      function finish(valid:boolean){
        clearTimeout(timer);stream.off('data',receive);stream.off('close',closed);
        if(valid)resolve();else reject(unverifiedLegacyBroker());
      }
      stream.setEncoding('utf8');stream.on('data',receive);stream.once('close',closed);
    });
    return stream;
  }catch(error){stream.destroy();throw error;}
}

function privateUnixAddress(address:string,endpoint:LegacyEndpoint):{path:string;device:bigint;inode:bigint}{
  const name=endpoint==='claude-worker'?/^cc-[0-9a-f]{16}\.sock$/:/^(?:broker|h-[0-9a-f]{16})\.sock$/;
  if(!path.isAbsolute(address)||!name.test(path.basename(address)))throw unverifiedLegacyBroker();
  const parent=realpathSync.native(path.dirname(address)),uid=process.geteuid!();
  let privateAncestor=false;
  for(let directory=parent;;directory=path.dirname(directory)){
    const info=lstatSync(directory);
    if(!info.isDirectory()||info.uid!==0&&info.uid!==uid||((info.mode&0o022)!==0&&(info.mode&0o1000)===0))throw unverifiedLegacyBroker();
    if(directory===parent&&(info.uid!==uid||(info.mode&0o022)!==0))throw unverifiedLegacyBroker();
    if(info.uid===uid&&(info.mode&0o077)===0)privateAncestor=true;
    if(path.dirname(directory)===directory)break;
  }
  if(!privateAncestor)throw unverifiedLegacyBroker();
  const filename=path.join(parent,path.basename(address)),info=lstatSync(filename,{bigint:true});
  if(!info.isSocket()||info.uid!==BigInt(uid))throw unverifiedLegacyBroker();
  return{path:filename,device:info.dev,inode:info.ino};
}

async function unixTransport(address:string,expected:Generation,deadline:number,endpoint:LegacyEndpoint):Promise<Duplex>{
  const prior=privateUnixAddress(address,endpoint),socket=net.createConnection(prior.path);
  socket.on('error',()=>{});
  try{
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>finish(unverifiedLegacyBroker()),remainingTime(deadline,2000));
      const connected=()=>finish(),closed=()=>finish(unverifiedLegacyBroker());
      function finish(error?:unknown){
        clearTimeout(timer);socket.off('connect',connected);socket.off('error',finish);socket.off('close',closed);
        if(error)reject(error);else resolve();
      }
      socket.once('connect',connected);socket.once('error',finish);socket.once('close',closed);
    });
    const [identity]=await processAncestors(expected.pid,1,remainingTime(deadline,2000));
    const current=privateUnixAddress(address,endpoint);
    if(identity?.startedAt!==expected.startedAt||['Z','X'].includes(identity.state??'')||prior.path!==current.path||prior.device!==current.device||prior.inode!==current.inode)throw unverifiedLegacyBroker();
    remainingTime(deadline,2000);
    return socket;
  }catch(error){socket.destroy();throw error;}
}


export async function connectLegacyMigrationRpc(home:string,address:string,credential:string,expected:Generation,timeout:number,endpoint:LegacyEndpoint='broker'):Promise<RpcClient>{
  const deadline=performance.now()+timeout;
  let stream:Duplex;
  try{
    if(process.platform==='win32'&&endpoint!=='broker')throw unverifiedLegacyBroker();
    stream=await(process.platform==='win32'?windowsTransport(home,address,expected,deadline):unixTransport(address,expected,deadline,endpoint));
  }
  catch{throw unverifiedLegacyBroker();}
  if(stream.destroyed)throw unverifiedLegacyBroker();
  const rpc=new RpcClient(message=>stream.write(JSON.stringify({...message,token:credential})+'\n'),()=>stream.destroy());
  stream.setEncoding('utf8');
  stream.on('data',lineSplitter(2*1024*1024,{line:line=>{try{rpc.receive(JSON.parse(line));}catch{stream.destroy();}},overflow:()=>stream.destroy(),stopped:()=>stream.destroyed}));
  stream.on('close',()=>rpc.disconnected());stream.on('error',()=>rpc.disconnected());
  return rpc;
}
