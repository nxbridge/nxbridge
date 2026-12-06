import net from 'node:net';
import { EventEmitter } from 'node:events';
import { existsSync, unlinkSync, openSync, closeSync, lstatSync } from 'node:fs';
import { spawn } from 'node:child_process';
import {IpcClientAuth,IpcServerAuth,IPC_AUTH_LINE,ipcAuthScope} from './auth.js';
import path from 'node:path';
import {BridgeError,DeliveryError,describeError} from '../shared/errors.js';
import {atomicJson,readJson} from '../shared/files.js';
import {bridgeHome,checkPrivateSocketDirectory,ipcAddress,ownedSocketSelection} from '../shared/local-paths.js';
import {delay} from '../shared/time.js';
import {lineSplitter} from '../shared/line-splitter.js';
import {ensureHome,moveBrokerSocketDirectory,socketDirectory} from './home.js';
import {ipcToken,ipcAuthToken} from './token.js';
import {LegacyAdmission,readLegacyAdmission} from './legacy-admission.js';
import {loadConfig} from '../config/load.js';
import { neutralEnvironment } from '../process/environment.js';
import { RpcClient, type RpcMessage } from './rpc.js';
import { modelError } from '../integration/mcp/model-error.js';
import { z } from 'zod';
import { probeProcesses, processAncestors, processIdentity, type ProcessIdentity } from '../process/process.js';
import {installedEntry,upgradeLegacyBroker,legacyBrokerRuntime,LEGACY_IPC_UPGRADE_ENV} from '../install/runtime-install.js';
import { ownedProcesses, ownedRecordPredatesBoot, prepareProcessRegistry, rememberOwnedChild } from '../process/owned-processes.js';
import { launchIndependentWindows, WINDOWS_BACKGROUND_TIMEOUT_MS, WINDOWS_BACKGROUND_EXIT_TIMEOUT_MS } from '../process/windows/windows-background.js';
import { backgroundRetryContext, recordBackgroundState, requireBackgroundRetry } from '../hosts/background-state.js';
import { randomUUID } from 'node:crypto';
import { reserveBrokerStartup, startupHeldElsewhere, currentStartupToken, withWorkerSocketStartup, type StartupReservation } from '../broker/broker-startup.js';
import { remainingTime } from '../shared/time-budget.js';
import {QUESTION_POLL_RPC_MS} from '../shared/question-poll-budget.js';
import { CUSTODY_ENV, type CustodyDescriptor } from '../broker/custody-protocol.js';
import { CLI_PATH } from '../shared/package-location.js';

export type ServiceOrigin=Pick<ProcessIdentity,'pid'|'startedAt'|'name'>[];
let originQuery:Promise<ServiceOrigin>|undefined;

export function serviceOrigin(timeout=10000):Promise<ServiceOrigin>{
  return originQuery??=processAncestors(process.pid,16,timeout).then(chain=>chain.map(({pid,startedAt,name})=>({pid,startedAt,name})),error=>{originQuery=undefined;throw error;});
}

const MAX_LINE=2*1024*1024;
const MAX_RESPONSE_LINE=256*1024*1024;
const BROKER_READY_ATTEMPTS=60,BROKER_READY_POLL_MS=150;
function lines(socket:net.Socket,receive:(line:string)=>void,maxLine:number|(()=>number)=MAX_RESPONSE_LINE):void {
  socket.setEncoding('utf8');

  socket.on('data',lineSplitter(maxLine,{line:receive,overflow:()=>socket.destroy(),stopped:()=>socket.destroyed}));
}

export async function connectBroker(home=bridgeHome(),timeout=2000,address?:string):Promise<RpcClient>{
  const deadline=performance.now()+timeout;
  let secret:string;
  try{secret=ipcAuthToken(home);}catch(error){

    if((error as NodeJS.ErrnoException).code==='ENOENT'&&address===undefined&&await legacyBrokerRuntime(home,deadline))
      throw Object.assign(new BridgeError('ipc_upgrade_required','旧版后台服务需要接班，本次请求尚未提交。'),{uncertain:false,phase:'prepare'});
    throw error;
  }
  address??=ipcAddress(home);
  try{return await connectLocalRpc(address,secret,remainingTime(deadline,timeout));}
  catch(error){

    if((error as {code?:string}).code==='ipc_peer_closed'&&address===ipcAddress(home)&&await legacyBrokerRuntime(home,deadline))throw Object.assign(new BridgeError('ipc_upgrade_required','旧版后台服务需要接班，本次请求尚未提交。'),{uncertain:false,phase:'prepare'});
    throw error;
  }
}

export async function connectLocalRpc(address:string,token:string,timeout:number,maxLine?:number):Promise<RpcClient>{
  const socket=net.createConnection(address),auth=new IpcClientAuth(token,ipcAuthScope(address)),limit=maxLine??MAX_RESPONSE_LINE;
  const rpc=new RpcClient(message=>socket.write(auth.encode(JSON.stringify(message))+'\n'),()=>socket.destroy());
  let connected=false,settled=false;
  try{return await new Promise<RpcClient>((resolve,reject)=>{
    const fail=(error:unknown)=>{if(settled)return;settled=true;clearTimeout(timer);socket.destroy();reject(error);};
    const timer=setTimeout(()=>fail(new BridgeError('broker_timeout','协调器连接或身份核验超时。')),timeout);
    socket.once('connect',()=>{connected=true;socket.write(auth.hello()+'\n');});
    lines(socket,line=>{
      try{
        const result=auth.receive(line);if(result.reply)socket.write(result.reply+'\n');
        if(auth.ready&&!settled){settled=true;clearTimeout(timer);resolve(rpc);}
        if(result.payload!==undefined&&(result.payload.length>limit||!rpc.receiveText(result.payload,false)))socket.destroy();
      }catch(error){fail(error);socket.destroy();}
    },()=>auth.ready?limit*4+1024:IPC_AUTH_LINE);
    socket.on('error',error=>{fail(error);rpc.disconnected();});
    socket.on('close',()=>{
      if(!settled)fail(connected?Object.assign(new BridgeError('ipc_peer_closed','本地服务在身份核验完成前关闭了连接，请稍后重试。'),{uncertain:false,phase:'prepare'}):new BridgeError('disconnected','协调器连接已断开。'));
      rpc.disconnected();
    });
  });}catch(error){rpc.close();throw error;}
}

export function installationEnabled(home:string):boolean{
  const state=path.join(home,'setup-state.json');
  return!existsSync(state)||!readJson<{disabled?:boolean}>(state).disabled;
}
async function pingBroker(home:string,timeout=500,deadline?:number):Promise<RpcClient>{
  const rpc=await connectBroker(home,remainingTime(deadline,timeout));
  try{await rpc.request('ping',{}, {timeout:remainingTime(deadline,timeout)});return rpc;}catch(error){rpc.close();throw error;}
}
const brokerStarts=new Map<string,Promise<void>>();
type BrokerStartOptions={bootstrap?:boolean;reserved?:boolean;deadline?:number;custody?:CustodyDescriptor;autoUpgrade?:boolean;upgradeWait?:boolean};
async function migrateLegacyBroker(home:string,error:unknown,options:BrokerStartOptions):Promise<void>{
  if((error as {code?:string}).code!=='ipc_upgrade_required'||options.autoUpgrade===false)throw error;
  await upgradeLegacyBroker(home,options.deadline,{wait:options.upgradeWait!==false});
  if(options.upgradeWait===false)throw Object.assign(new BridgeError('ipc_upgrade_pending','旧版后台服务正在接班，本次请求尚未提交。请稍后重试。'),{uncertain:false,phase:'prepare'});
}
export async function ensureBroker(home=bridgeHome(),options:BrokerStartOptions={}):Promise<RpcClient>{
  if(options.bootstrap||options.reserved)return ensureBrokerNow(home,options);
  if(!installationEnabled(home))throw new BridgeError('uninstalled','nxbridge 已卸载；运行 setup 后重新启用。');
  try{return await pingBroker(home,2000,options.deadline);}catch(error){
    const code=(error as {code?:string}).code;
    if(code==='ipc_token_invalid'||code==='ipc_auth_failed')throw error;
    if(code==='ipc_upgrade_required'){await migrateLegacyBroker(home,error,options);return pingBroker(home,2000,options.deadline);}
  }
  remainingTime(options.deadline,2000);
  const key=path.resolve(home);let work=brokerStarts.get(key);
  if(!work){
    const starting=ensureBrokerNow(home,options).then(rpc=>rpc.close()).finally(()=>{if(brokerStarts.get(key)===starting)brokerStarts.delete(key);});
    work=starting;brokerStarts.set(key,starting);
  }
  let timer:NodeJS.Timeout|undefined;
  try{await(options.deadline===undefined?work:Promise.race([work,new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(new BridgeError('timeout','协调器启动等待已达本次 hook 截止时间。')),remainingTime(options.deadline,Number.MAX_SAFE_INTEGER));})]));}finally{clearTimeout(timer);}
  return pingBroker(home,2000,options.deadline);
}
async function ensureBrokerNow(home:string,options:BrokerStartOptions):Promise<RpcClient>{
  const budget=(limit:number)=>remainingTime(options.deadline,limit);
  if(!installationEnabled(home))throw new BridgeError('uninstalled','nxbridge 已卸载；运行 setup 后重新启用。');

  for(let attempt=0;attempt<40;attempt++){
    try{return await pingBroker(home,2000,options.deadline);}
    catch(error){const code=(error as {code?:string}).code;if(code==='ipc_token_invalid')throw error;if(code!=='stopping')break;if(attempt===39)throw error;await delay(budget(50));}
  }
  budget(2000);
  await ensureHome(home);
  const logfile=path.join(home,'run','broker.log');

  const awaitStarter=async():Promise<RpcClient|undefined>=>{
    const deadline=Date.now()+WINDOWS_BACKGROUND_TIMEOUT_MS+WINDOWS_BACKGROUND_EXIT_TIMEOUT_MS+BROKER_READY_ATTEMPTS*BROKER_READY_POLL_MS;
    for(let poll=1;Date.now()<deadline;poll++){
      await delay(budget(BROKER_READY_POLL_MS));
      if(!installationEnabled(home))throw new BridgeError('uninstalled','nxbridge 已卸载；运行 setup 后重新启用。');
      requireBackgroundRetry(home);
      try{return await pingBroker(home,500,options.deadline);}catch{}

      if(poll%7===0&&!await startupHeldElsewhere(home,budget(1500)))return;
    }
    throw new BridgeError('broker_start_pending','其他调用方的协调器启动尚未确认，本次未重复启动。');
  };

  if(!options.reserved&&await startupHeldElsewhere(home,budget(1500))){const ready=await awaitStarter();if(ready)return ready;}
  const origin=await serviceOrigin(budget(10000));
  if(process.platform==='win32')requireBackgroundRetry(home,options.bootstrap,backgroundRetryContext(origin));

  if(!installationEnabled(home))throw new BridgeError('uninstalled','nxbridge 已卸载；运行 setup 后重新启用。');
  await prepareProcessRegistry(home);
  if(!installationEnabled(home))throw new BridgeError('uninstalled','nxbridge 已卸载；运行 setup 后重新启用。');
  let releaseStartup:StartupReservation|undefined;
  if(process.platform==='win32'&&!options.reserved){
    const caller=origin.find(value=>value.pid===process.pid);
    if(!caller)throw new BridgeError('broker_origin_unverified','无法核验协调器启动调用方。');
    try{releaseStartup=await reserveBrokerStartup(home,caller);}
    catch(error){
      if(!(error instanceof BridgeError&&error.code==='restart_in_progress'))throw error;
      const ready=await awaitStarter();if(ready)return ready;

      releaseStartup=await reserveBrokerStartup(home,caller);
    }
  }
  try{

  try{return await pingBroker(home,500,options.deadline);}catch{}
  budget(2000);

  loadConfig(home);
  const runtime=installedEntry(home);
  const startupToken=process.platform==='win32'||options.reserved?await currentStartupToken(home):undefined;
  const environment=neutralEnvironment({NXBRIDGE_HOME:home,NXBRIDGE_SERVICE_ORIGIN:JSON.stringify(origin),NXBRIDGE_BROKER_STARTUP_TOKEN:startupToken,[CUSTODY_ENV]:options.custody?JSON.stringify(options.custody):undefined},true);
  let launchError:unknown;
  if(process.platform==='win32'){
    requireBackgroundRetry(home,options.bootstrap);
    try{
      const record=await launchIndependentWindows({home,executable:runtime.node,args:['--no-warnings',runtime.entry,'service'],cwd:home,env:environment.env,logfile,role:'broker',launchId:randomUUID(),deadline:options.deadline});
      atomicJson(path.join(home,'run','launch-broker.json'),{pid:record.identity.pid,generation:record.identity.startedAt,independent:true,spawnedAt:Date.now(),environment:environment.report},{durability:'buffered'});
      recordBackgroundState(home);
    }catch(error){recordBackgroundState(home,describeError(error),backgroundRetryContext(origin));throw error;}
  }else{
  const fd=openSync(logfile,'a',0o600);

  const child=spawn(runtime.node,['--no-warnings',runtime.entry,'service-launch'],{cwd:home,env:environment.env,detached:true,windowsHide:true,stdio:['ignore',fd,fd]});
  if(child.pid)atomicJson(path.join(home,'run','launch-broker.json'),{pid:child.pid,spawnedAt:Date.now(),environment:environment.report},{durability:'buffered'});
  child.unref();closeSync(fd);
  child.on('error',error=>{launchError=error;});
  await rememberOwnedChild(home,child,'broker');
  }
  let last:unknown;
  for(let attempt=0;attempt<BROKER_READY_ATTEMPTS;attempt++){
    await delay(budget(BROKER_READY_POLL_MS));
    if(launchError){last=launchError;break;}
    if(!installationEnabled(home))throw new BridgeError('uninstalled','nxbridge 已卸载；运行 setup 后重新启用。');
    try{return await pingBroker(home,500,options.deadline);}catch(e){last=e;}
  }
  throw new BridgeError('broker_start_failed',`协调器未能启动：${describeError(last)}。请检查 ${logfile}`);
  }finally{await releaseStartup?.();}
}

export async function detachService():Promise<void> {
  if(process.env[LEGACY_IPC_UPGRADE_ENV]==='1'){
    delete process.env[LEGACY_IPC_UPGRADE_ENV];
    await upgradeLegacyBroker(bridgeHome(),undefined,{worker:true});return;
  }

  const raw=process.env[CUSTODY_ENV];
  const startupToken=process.env.NXBRIDGE_BROKER_STARTUP_TOKEN;
  delete process.env[CUSTODY_ENV];delete process.env.NXBRIDGE_BROKER_STARTUP_TOKEN;
  const runtime=installedEntry(bridgeHome());
  const child=spawn(runtime.node,['--no-warnings',raw?CLI_PATH:runtime.entry,'service'],{cwd:bridgeHome(),env:neutralEnvironment({NXBRIDGE_HOME:bridgeHome(),NXBRIDGE_SERVICE_ORIGIN:process.env.NXBRIDGE_SERVICE_ORIGIN,NXBRIDGE_BROKER_STARTUP_TOKEN:startupToken,[CUSTODY_ENV]:raw}).env,detached:true,windowsHide:true,stdio:['ignore',process.stdout,process.stderr]});
  child.on('error',error=>{process.stderr.write(describeError(error)+'\n');process.exitCode=1;});
  child.unref();await rememberOwnedChild(bridgeHome(),child,'broker');
}


function brokerRequestTimeout(method:string,timeout?:number):number|undefined{return timeout??(method==='question.wait'?QUESTION_POLL_RPC_MS:['send','pair.selection.resolve','pair.selection.commit'].includes(method)?120000:undefined);}
export async function brokerCall<T=any>(method:string,params:unknown={},options:{home?:string;start?:boolean;timeout?:number;mutation?:boolean;reserved?:boolean;deadline?:number;connectionDeadline?:number;custody?:CustodyDescriptor;writeAhead?:()=>void;autoUpgrade?:boolean;upgradeWait?:boolean}={}):Promise<T>{
  const connectionDeadline=options.connectionDeadline===undefined?options.deadline:Math.min(options.connectionDeadline,options.deadline??Infinity);
  const home=options.home??bridgeHome(),connectionOptions={reserved:options.reserved,deadline:connectionDeadline,custody:options.custody,autoUpgrade:options.autoUpgrade,upgradeWait:options.upgradeWait};
  const connect=()=>connectBroker(home,remainingTime(connectionDeadline,Math.min(options.timeout??2000,2000)));
  let c:RpcClient;
  if(options.start===false){
    try{c=await connect();}catch(error){await migrateLegacyBroker(home,error,connectionOptions);c=await connect();}
  }else c=await ensureBroker(home,connectionOptions);
  const timeout=brokerRequestTimeout(method,options.timeout);
  try{return await c.request<T>(method,params,{timeout:options.deadline===undefined?timeout:remainingTime(options.deadline,timeout??2000),mutation:options.mutation,writeAhead:options.writeAhead});}finally{c.close();}
}


export class BrokerSession extends EventEmitter {
  private rpc?:RpcClient;
  private opening?:Promise<RpcClient>;
  private closed=false;
  constructor(private home=bridgeHome(),private open=()=>ensureBroker(home)){super();}
  get connected():boolean{return!!this.rpc&&!this.rpc.closed;}
  connect():Promise<RpcClient>{
    if(this.closed)return Promise.reject(new DeliveryError('disconnected','本地协议连接已关闭。'));
    if(!installationEnabled(this.home))return Promise.reject(new BridgeError('uninstalled','nxbridge 已卸载；运行 setup 后重新启用。'));
    if(this.rpc&&!this.rpc.closed)return Promise.resolve(this.rpc);
    return this.opening??=this.open().then(rpc=>{
      if(this.closed){rpc.close();throw new DeliveryError('disconnected','本地协议连接已关闭。');}
      this.rpc=rpc;rpc.once('disconnected',()=>{if(this.rpc!==rpc)return;this.rpc=undefined;if(!this.closed)this.emit('disconnected');});return rpc;
    }).finally(()=>{this.opening=undefined;});
  }
  async request<T=any>(method:string,params:unknown={},options:{timeout?:number;mutation?:boolean}={}):Promise<T>{
    return(await this.connect()).request<T>(method,params,{...options,timeout:brokerRequestTimeout(method,options.timeout)});
  }
  close():void{this.closed=true;this.rpc?.close();this.rpc=undefined;}
}

interface LocalRpcOptions {
  legacy?:{secret:string;admit:()=>boolean;disconnected:()=>void};
  completed?:(request:RpcMessage,result:unknown,legacy:boolean)=>void;
}
export function localRpcServer(secret:string,handler:(method:string,params:unknown,socket:net.Socket)=>Promise<unknown>,privateChannel=false,options:LocalRpcOptions={}){
  const sockets=new Set<net.Socket>(),pending=new Set<net.Socket>();let scope='local-rpc';
  const server=net.createServer(socket=>{
    if(pending.size>=64){const oldest=pending.values().next().value!;pending.delete(oldest);oldest.destroy();}
    pending.add(socket);
    const auth=new IpcServerAuth(secret,options.legacy,scope);let inflight=0;
    const send=(message:RpcMessage)=>{if(!socket.destroyed)socket.write(auth.encode(JSON.stringify(message))+'\n');};
    const handshake=setTimeout(()=>socket.destroy(),5000);
    sockets.add(socket);socket.on('close',()=>{clearTimeout(handshake);pending.delete(socket);sockets.delete(socket);if(auth.legacy)try{options.legacy!.disconnected();}catch(error){process.stderr.write(describeError(error)+'\n');}});socket.on('error',()=>{});
    lines(socket,line=>{
      let request:RpcMessage;
      try{
        const frame=auth.receive(line,MAX_LINE);if(frame.reply)socket.write(frame.reply+'\n');
        if(auth.ready){clearTimeout(handshake);pending.delete(socket);}
        if(!frame.message)return;request=frame.message;
      }catch{socket.destroy();return;}
      if(!['string','number'].includes(typeof request.id)||typeof request.method!=='string'){socket.destroy();return;}
      if(inflight>=32){send({jsonrpc:'2.0',id:request.id,error:{code:'rpc_backpressure',message:'本地请求尚未完成，请稍后再试。',data:{uncertain:false,phase:'prepare'}}});return;}
      inflight++;
      void Promise.resolve().then(()=>handler(request.method!,request.params,socket)).then(result=>{
        try{options.completed?.(request,result,auth.legacy);}catch(error){process.stderr.write('本地协议兼容状态记录失败：'+describeError(error)+'\n');}
        send({jsonrpc:'2.0',id:request.id,result});
      },error=>{
        if(privateChannel){
          send({jsonrpc:'2.0',id:request.id,error:{code:error instanceof BridgeError?error.code:'handoff_failed',message:'交接请求未完成。'}});
          return;
        }
        const validation=error instanceof z.ZodError,detail=modelError(error),restartBlocker=(error as {restartBlocker?:{pid:number;procStart:string;image?:string}}|null)?.restartBlocker;
        const nativeWorkBlocker=(error as {nativeWorkBlocker?:unknown}|null)?.nativeWorkBlocker;
        if(!(error instanceof BridgeError)&&!validation)process.stderr.write(JSON.stringify({type:'rpc.error',method:request.method,error:error instanceof Error?error.stack:String(error)})+'\n');
        send({jsonrpc:'2.0',id:request.id,error:{code:validation?'invalid_arguments':detail.code==='storage_busy'?detail.code:error instanceof BridgeError?error.code:'internal',message:validation?detail.message:describeError(error),data:{...(validation?{issues:error.issues}:{}),...(detail.enable_command?{enable_command:detail.enable_command}:{}),...(typeof detail.uncertain==='boolean'?{uncertain:detail.uncertain}:{}),...((error as {restartPhase?:unknown})?.restartPhase==='before_stop'?{restartPhase:'before_stop'}:{}),...(restartBlocker?{restartBlocker}:{}),...(nativeWorkBlocker?{nativeWorkBlocker}:{}),...(detail.phase?{phase:detail.phase}:{}),...(detail.operation?{operation:detail.operation}:{}),...(detail.sqliteCode===undefined?{}:{sqliteCode:detail.sqliteCode})}}});
      }).catch(error=>{process.stderr.write('本地 RPC 响应写入失败：'+describeError(error)+'\n');socket.destroy();}).finally(()=>{inflight--;});
    },()=>auth.ready?MAX_LINE*4+1024:options.legacy?MAX_LINE:IPC_AUTH_LINE);
  });
  const listen=(address:string)=>new Promise<void>((resolve,reject)=>{
    scope=ipcAuthScope(address);
    server.once('error',reject);
    const onListening=()=>{server.off('error',reject);resolve();};
    const pendingInstances=process.platform==='win32'?process.env.NODE_PENDING_PIPE_INSTANCES:undefined;
    if(pendingInstances===undefined){server.listen(address,onListening);return;}


    delete process.env.NODE_PENDING_PIPE_INSTANCES;
    try{server.listen({path:address,exclusive:true},onListening);}
    finally{process.env.NODE_PENDING_PIPE_INSTANCES=pendingInstances;}
  });
  let closing:Promise<void>|undefined;
  const close=()=>closing??=new Promise<void>(resolve=>{for(const s of sockets)s.destroy();server.close(()=>resolve());});
  return{listen,close};
}

export function listenWorkerSocket(home:string,handler:(method:string,params:unknown)=>Promise<unknown>,address:string):Promise<{close:()=>Promise<void>}>{
  return withWorkerSocketStartup(home,()=>listenBroker(home,handler,address));
}


export async function listenServiceBroker(home:string,handler:(method:string,params:unknown)=>Promise<unknown>):Promise<{close:()=>Promise<void>}>{
  if(process.platform!=='win32'){
    const location=ownedSocketSelection(home);
    if(location.kind==='legacy')await prepareLegacyBrokerSocket(home,location.directory);
  }
  return listenBroker(home,handler);
}

async function prepareLegacyBrokerSocket(home:string,directory:string):Promise<void>{
  const admission=readLegacyAdmission(home);
  let privateLegacy=false,missing=false;
  try{privateLegacy=checkPrivateSocketDirectory(directory);missing=!privateLegacy;}
  catch(error){if(!['socket_directory_conflict','EACCES','EPERM','ENOTDIR'].includes((error as {code?:string}).code??''))throw error;}
  if(admission?.closed!==true&&!missing){
    if(!privateLegacy)await socketDirectory(home);
    return;
  }
  if(privateLegacy){
    try{
      const peer=await connectLocalRpc(path.join(directory,'broker.sock'),ipcAuthToken(home),500);
      peer.close();
      throw new BridgeError('already_running','协调器已运行。');
    }catch(error){
      if(!['ENOENT','ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code??''))throw error;
    }
  }

  const owner=await processIdentity(process.pid),snapshot=ownedProcesses(home);
  const other=snapshot.records.filter(record=>record.role==='broker'&&!ownedRecordPredatesBoot(record)&&
    (record.identity.pid!==owner.pid||record.identity.startedAt!==owner.startedAt));
  if(snapshot.notes.length||(other.length&&(await probeProcesses(other.map(({identity})=>({pid:identity.pid,procStart:identity.startedAt})),1500)).some(state=>state!=='dead')))
    throw new BridgeError('broker_start_pending','未能确认原协调器已经退出，暂未迁移旧 Unix socket。');

  if(admission?.closed!==true&&(!admission||!new LegacyAdmission(home).closed)){await socketDirectory(home);return;}
  await moveBrokerSocketDirectory(home,directory);
}


export async function listenBroker(home:string,handler:(method:string,params:unknown)=>Promise<unknown>,address=ipcAddress(home)):Promise<{close:()=>Promise<void>}>{
  const legacy=address===ipcAddress(home)?new LegacyAdmission(home):undefined;
  const server=localRpcServer(ipcAuthToken(home),handler,false,{
    ...(!legacy||legacy.closed?{}:{legacy:{secret:ipcToken(home),admit:()=>legacy.admit(),disconnected:()=>legacy.disconnected()}}),
    ...(legacy?{completed:(request:RpcMessage,result:unknown,old:boolean)=>legacy.completed(request,result,old)}:{}),
  }),listen=()=>server.listen(address);
  try{await listen();}catch(error){
    if((error as NodeJS.ErrnoException).code!=='EADDRINUSE')throw error;

    const posix=process.platform!=='win32';
    const observed=posix?lstatSync(address,{bigint:true,throwIfNoEntry:false}):undefined;
    if(observed&&(!observed.isSocket()||observed.uid!==BigInt(process.geteuid!())))
      throw new BridgeError('invalid_socket','协调器地址必须是当前用户拥有的实际 Unix socket。');
    let refused=false;
    for(let attempt=0;attempt<5;attempt++){
      try{const c=await connectBroker(home,500,address);try{await c.request('ping',{}, {timeout:500});}catch(e){if(!(e instanceof DeliveryError)||e.code!=='starting')throw e;}finally{c.close();}throw new BridgeError('already_running','协调器已运行。');}
      catch(e){
        if(e instanceof BridgeError&&e.code==='already_running')throw e;
        const code=(e as NodeJS.ErrnoException).code??'';refused=code==='ECONNREFUSED';
        if(!['ENOENT','ECONNREFUSED','ECONNRESET','EPIPE','disconnected','broker_timeout','timeout'].includes(code))throw e;
        if(attempt<4)await delay(100);
      }
    }
    if(!posix)throw error;
    const current=lstatSync(address,{bigint:true,throwIfNoEntry:false});
    if(current){
      if(!refused||!observed)throw error;
      if(!current.isSocket()||current.uid!==observed.uid||current.dev!==observed.dev||current.ino!==observed.ino)
        throw new BridgeError('socket_changed','连接核验期间 Unix socket 已改变，保留当前入口。');
      unlinkSync(address);
    }
    await listen();
  }
  return {close:server.close};
}
