import net from 'node:net';
import { EventEmitter } from 'node:events';
import { existsSync, unlinkSync, openSync, closeSync, lstatSync, linkSync, renameSync, type BigIntStats } from 'node:fs';
import { spawn } from 'node:child_process';
import {timingSafeEqual} from 'node:crypto';
import path from 'node:path';
import {BridgeError,DeliveryError,describeError} from '../shared/errors.js';
import {atomicJson,readJson} from '../shared/files.js';
import {bridgeHome,checkPrivateSocketDirectory,ipcAddress,ownedSocketSelection} from '../shared/local-paths.js';
import {delay} from '../shared/time.js';
import {lineSplitter} from '../shared/line-splitter.js';
import {ensureHome,socketDirectory} from './home.js';
import {ipcToken} from './token.js';
import {loadConfig} from '../config/load.js';
import { neutralEnvironment } from '../process/environment.js';
import { RpcClient, type RpcMessage } from './rpc.js';
import { modelError } from '../integration/mcp/model-error.js';
import { z } from 'zod';
import { probeProcesses, processAncestors, processIdentity, type ProcessIdentity } from '../process/process.js';
import {installedBrokerEntry,requireNoOtherBroker,pendingBrokerRuntime} from '../install/runtime-install.js';
import { ownedProcesses, ownedRecordPredatesBoot, prepareProcessRegistry } from '../process/owned-processes.js';
import { launchIndependentWindows, WINDOWS_BACKGROUND_TIMEOUT_MS, WINDOWS_BACKGROUND_EXIT_TIMEOUT_MS } from '../process/windows/windows-background.js';
import { backgroundRetryContext, recordBackgroundState, requireBackgroundRetry } from '../hosts/background-state.js';
import { randomUUID } from 'node:crypto';
import { reserveBrokerStartup, startupHeldElsewhere, currentStartupToken, withWorkerSocketStartup, type StartupReservation } from '../broker/broker-startup.js';
import { remainingTime } from '../shared/time-budget.js';
import {QUESTION_POLL_RPC_MS} from '../shared/question-poll-budget.js';
import { CUSTODY_ENV, type CustodyDescriptor } from '../broker/custody-protocol.js';
import {readBrokerUpgradePending} from './broker-upgrade.js';
import {scheduleBrokerUpgradeResume} from './broker-upgrade-trigger.js';
import {requireSocketAddressUnbound} from './unix-socket.js';
import { parseCustodyPrepareReason } from '../shared/custody-rejection.js';
import { CLI_PATH } from '../shared/package-location.js';
import {probeBrokerOwner,brokerEndpointIdentity,sameBrokerEndpoint,type BrokerOwner,type BrokerEndpointIdentity} from './broker-owner.js';

export type ServiceOrigin=Pick<ProcessIdentity,'pid'|'startedAt'|'name'>[];
let originQuery:Promise<ServiceOrigin>|undefined;

export function serviceOrigin(timeout=10000):Promise<ServiceOrigin>{
  return originQuery??=processAncestors(process.pid,16,timeout).then(chain=>chain.map(({pid,startedAt,name})=>({pid,startedAt,name})),error=>{originQuery=undefined;throw error;});
}

const MAX_LINE=2*1024*1024;
const MAX_RESPONSE_LINE=256*1024*1024;
const BROKER_READY_ATTEMPTS=60,BROKER_READY_POLL_MS=150;
type UnixSocketIdentity=Pick<BigIntStats,'dev'|'ino'|'uid'>;
const sameUnixSocket=(current:BigIntStats|undefined,expected:UnixSocketIdentity)=>!!current?.isSocket()&&
  current.dev===expected.dev&&current.ino===expected.ino&&current.uid===expected.uid;
function lines(socket:net.Socket,receive:(line:string)=>void,maxLine:number|(()=>number)=MAX_RESPONSE_LINE):void {
  socket.setEncoding('utf8');

  socket.on('data',lineSplitter(maxLine,{line:receive,overflow:()=>socket.destroy(),stopped:()=>socket.destroyed}));
}

export async function connectBroker(home=bridgeHome(),timeout=2000,address=ipcAddress(home)):Promise<RpcClient>{

  return connectLocalRpc(address,ipcToken(home),timeout);
}

export async function connectLocalRpc(address:string,token:string,timeout:number,maxLine?:number):Promise<RpcClient>{
  const socket=net.createConnection(address);
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>{socket.destroy();reject(new BridgeError('broker_timeout','协调器连接超时。'));},timeout);
    socket.once('connect',()=>{clearTimeout(timer);socket.off('error',failed);resolve();});
    const failed=(error:Error)=>{clearTimeout(timer);reject(error);};
    socket.once('error',failed);
  });
  const rpc=new RpcClient(message=>socket.write(JSON.stringify({...message,token})+'\n'),()=>socket.destroy());
  lines(socket,line=>{if(!rpc.receiveText(line,false))socket.destroy();},maxLine??MAX_RESPONSE_LINE);
  socket.on('error',()=>rpc.disconnected());socket.on('close',()=>rpc.disconnected());
  return rpc;
}

export function installationEnabled(home:string):boolean{
  const state=path.join(home,'setup-state.json');
  return!existsSync(state)||!readJson<{disabled?:boolean}>(state).disabled;
}
export function requireBrokerUpgradeComplete(home:string,deadline?:number):void{
  if(readBrokerUpgradePending(home)){
    scheduleBrokerUpgradeResume(home,id=>pendingBrokerRuntime(home,id),deadline);
    throw new BridgeError('broker_upgrade_pending','旧协调器切换尚未完成，本次未启动新写入者；AI 可运行 nxbridge update 继续核验和恢复。');
  }
}
async function pingBroker(home:string,timeout=500,deadline?:number):Promise<RpcClient>{
  const rpc=await connectBroker(home,remainingTime(deadline,timeout));
  try{await rpc.request('ping',{}, {timeout:remainingTime(deadline,timeout)});return rpc;}catch(error){rpc.close();throw error;}
}
const brokerStarts=new Map<string,Promise<void>>();
type BrokerStartOptions={bootstrap?:boolean;reserved?:boolean;deadline?:number;custody?:CustodyDescriptor};
export async function ensureBroker(home=bridgeHome(),options:BrokerStartOptions={}):Promise<RpcClient>{
  if(options.bootstrap||options.reserved)return ensureBrokerNow(home,options);
  if(!installationEnabled(home))throw new BridgeError('uninstalled','nxbridge 已卸载；运行 setup 后重新启用。');
  scheduleBrokerUpgradeResume(home,id=>pendingBrokerRuntime(home,id),options.deadline);
  try{return await pingBroker(home,2000,options.deadline);}catch(error){
    const code=(error as {code?:string}).code;
    if(code==='ipc_token_invalid')throw error;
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
  requireBrokerUpgradeComplete(home,options.deadline);
  await ensureHome(home);
  const logfile=path.join(home,'run','broker.log');

  const awaitOwner=async()=>{
    for(let attempt=0;probeBrokerOwner(home).state==='held';attempt++){
      if(attempt===20)throw new DeliveryError('broker_busy','原协调器仍持有写入权，但当前没有完成响应；本次未重复启动。请运行 nxbridge repair 查看状态。');
      await delay(budget(BROKER_READY_POLL_MS));
      try{return await pingBroker(home,500,options.deadline);}catch(error){if((error as {code?:string}).code==='ipc_token_invalid')throw error;}
    }
  };
  const responsive=await awaitOwner();if(responsive)return responsive;
  requireBrokerUpgradeComplete(home,options.deadline);
  const failed=probeBrokerOwner(home).owner?.failure;
  if(!options.bootstrap&&!options.reserved&&failed&&failed.retryAt>Date.now())
    throw new BridgeError('broker_start_backoff','协调器上次启动失败（'+failed.code+'），正在退避；本次未重复拉起，请运行 nxbridge repair 查看状态。');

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
  if(!options.reserved){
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

  const owner=probeBrokerOwner(home);
  if(owner.state==='held')throw new DeliveryError('broker_busy','另一协调器已取得写入权；本次未重复启动，请稍后重试。');
  await requireNoOtherBroker(home,undefined,owner.owner);
  requireBrokerUpgradeComplete(home,options.deadline);
  budget(2000);

  loadConfig(home);
  const runtime=installedBrokerEntry(home);
  const startupToken=await currentStartupToken(home);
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

  const raw=process.env[CUSTODY_ENV];
  const startupToken=process.env.NXBRIDGE_BROKER_STARTUP_TOKEN;
  delete process.env[CUSTODY_ENV];delete process.env.NXBRIDGE_BROKER_STARTUP_TOKEN;
  const runtime=installedBrokerEntry(bridgeHome());
  const child=spawn(runtime.node,['--no-warnings',raw?CLI_PATH:runtime.entry,'service'],{cwd:bridgeHome(),env:neutralEnvironment({NXBRIDGE_HOME:bridgeHome(),NXBRIDGE_SERVICE_ORIGIN:process.env.NXBRIDGE_SERVICE_ORIGIN,NXBRIDGE_BROKER_STARTUP_TOKEN:startupToken,[CUSTODY_ENV]:raw}).env,detached:true,windowsHide:true,stdio:['ignore',process.stdout,process.stderr]});
  child.on('error',error=>{process.stderr.write(describeError(error)+'\n');process.exitCode=1;});
  child.unref();
}


function brokerRequestTimeout(method:string,timeout?:number):number|undefined{return timeout??(method==='question.wait'?QUESTION_POLL_RPC_MS:['send','pair.selection.resolve','pair.selection.commit'].includes(method)?120000:undefined);}
export async function brokerCall<T=any>(method:string,params:unknown={},options:{home?:string;start?:boolean;timeout?:number;mutation?:boolean;reserved?:boolean;deadline?:number;connectionDeadline?:number;custody?:CustodyDescriptor;writeAhead?:()=>void}={}):Promise<T>{
  const connectionDeadline=options.connectionDeadline===undefined?options.deadline:Math.min(options.connectionDeadline,options.deadline??Infinity);
  const home=options.home??bridgeHome(),connectionOptions={reserved:options.reserved,deadline:connectionDeadline,custody:options.custody};
  const connect=()=>connectBroker(home,remainingTime(connectionDeadline,Math.min(options.timeout??2000,2000)));
  let c:RpcClient;
  if(options.start===false)c=await connect();else c=await ensureBroker(home,connectionOptions);
  const timeout=brokerRequestTimeout(method,options.timeout);
  try{return await c.request<T>(method,params,{timeout:options.deadline===undefined?timeout:remainingTime(options.deadline,timeout??Infinity),mutation:options.mutation,writeAhead:options.writeAhead});}finally{c.close();}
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

export function localRpcServer(secret:string,handler:(method:string,params:unknown,socket:net.Socket)=>Promise<unknown>,privateChannel=false){
  const sockets=new Set<net.Socket>(),credential=Buffer.from(secret);
  const server=net.createServer(socket=>{
    let inflight=0;
    const send=(message:RpcMessage)=>{if(!socket.destroyed)socket.write(JSON.stringify(message)+'\n');};
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});
    lines(socket,line=>{
      let request:RpcMessage&{token?:unknown};
      try{request=JSON.parse(line);}catch{socket.destroy();return;}
      if(!request||typeof request!=='object'||typeof request.token!=='string'||!['string','number'].includes(typeof request.id)||typeof request.method!=='string'){socket.destroy();return;}
      const token=Buffer.from(request.token);
      if(token.length!==credential.length||!timingSafeEqual(token,credential)){socket.destroy();return;}
      if(inflight>=32){send({jsonrpc:'2.0',id:request.id,error:{code:'rpc_backpressure',message:'本地请求尚未完成，请稍后再试。',data:{uncertain:false,phase:'prepare'}}});return;}
      inflight++;
      void Promise.resolve().then(()=>handler(request.method!,request.params,socket)).then(result=>{
        send({jsonrpc:'2.0',id:request.id,result});
      },error=>{
        if(privateChannel){
          send({jsonrpc:'2.0',id:request.id,error:{code:error instanceof BridgeError?error.code:'handoff_failed',message:'交接请求未完成。'}});
          return;
        }
        const validation=error instanceof z.ZodError,detail=modelError(error),restartBlocker=(error as {restartBlocker?:{pid:number;procStart:string;image?:string}}|null)?.restartBlocker;
        const display={model_message:detail.message,...(detail.user_text?{user_text:detail.user_text}:{}),...(detail.host?{host:detail.host}:{}),...(detail.recoverable?{recoverable:true}:{})};
        const repair=detail.code==='continuation_pair_conflict'?{repair_command:detail.repair_command,previous_member:detail.previous_member,current_member:detail.current_member,original_partner:detail.original_partner}:{};
        const nativeWorkBlocker=(error as {nativeWorkBlocker?:unknown}|null)?.nativeWorkBlocker;
        const restartMaintenanceResumeSubmitted=(request.method==='codex.restart'||request.method==='codex.restart.result')&&(error as {restartMaintenanceResumeSubmitted?:boolean}|null)?.restartMaintenanceResumeSubmitted===true;
        const handoffReason=request.method==='broker.handoff.prepare'&&error instanceof BridgeError&&error.code==='handoff_rejected'?parseCustodyPrepareReason((error as {handoffReason?:unknown}).handoffReason):undefined;
        if(!(error instanceof BridgeError)&&!validation)process.stderr.write(JSON.stringify({type:'rpc.error',method:request.method,error:error instanceof Error?error.stack:String(error)})+'\n');
        send({jsonrpc:'2.0',id:request.id,error:{code:validation?'invalid_arguments':detail.code==='storage_busy'?detail.code:error instanceof BridgeError?error.code:'internal',message:validation?detail.message:describeError(error),data:{...display,...repair,...(validation?{issues:error.issues}:{}),...(detail.enable_command?{enable_command:detail.enable_command}:{}),...(typeof detail.uncertain==='boolean'?{uncertain:detail.uncertain}:{}),...((error as {restartPhase?:unknown})?.restartPhase==='before_stop'?{restartPhase:'before_stop'}:{}),...(restartMaintenanceResumeSubmitted?{restartMaintenanceResumeSubmitted:true}:{}),...(restartBlocker?{restartBlocker}:{}),...(nativeWorkBlocker?{nativeWorkBlocker}:{}),...(handoffReason?{handoffReason}:{}),...(detail.phase?{phase:detail.phase}:{}),...(detail.operation?{operation:detail.operation}:{}),...(detail.sqliteCode===undefined?{}:{sqliteCode:detail.sqliteCode})}}});
      }).catch(error=>{process.stderr.write('本地 RPC 响应写入失败：'+describeError(error)+'\n');socket.destroy();}).finally(()=>{inflight--;});
    },MAX_LINE);
  });
  const bind=(address:string)=>new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    const onListening=()=>{server.off('error',reject);resolve();};
    const pendingInstances=process.platform==='win32'?process.env.NODE_PENDING_PIPE_INSTANCES:undefined;
    if(pendingInstances===undefined){server.listen(address,onListening);return;}


    delete process.env.NODE_PENDING_PIPE_INSTANCES;
    try{server.listen({path:address,exclusive:true},onListening);}
    finally{process.env.NODE_PENDING_PIPE_INSTANCES=pendingInstances;}
  });
  let binding:{address:string;identity:UnixSocketIdentity}|undefined;
  const closeBound=async()=>{
    const previous=binding;binding=undefined;
    for(const socket of sockets)socket.destroy();
    await new Promise<void>(resolve=>server.close(()=>resolve()));

    if(previous&&sameUnixSocket(lstatSync(previous.address,{bigint:true,throwIfNoEntry:false}),previous.identity))unlinkSync(previous.address);
  };
  const listen=async(address:string,replace?:UnixSocketIdentity):Promise<void>=>{
    if(process.platform==='win32'){await bind(address);return;}

    const nonce=randomUUID().replaceAll('-','').slice(0,20),directory=path.dirname(address);
    const actual=path.join(directory,'b-'+nonce+'.s'),pending=path.join(directory,'l-'+nonce+'.s');
    await bind(actual);
    let identity:BigIntStats|undefined;
    try{
      identity=lstatSync(actual,{bigint:true});
      if(replace){
        linkSync(actual,pending);
        if(!sameUnixSocket(lstatSync(address,{bigint:true,throwIfNoEntry:false}),replace))
          throw new BridgeError('socket_changed','发布前 Unix socket 已改变，保留当前入口。');
        renameSync(pending,address);
      }else linkSync(actual,address);
      binding={address,identity};
    }catch(error){
      if(identity&&sameUnixSocket(lstatSync(pending,{bigint:true,throwIfNoEntry:false}),identity))unlinkSync(pending);
      await closeBound();
      if((error as NodeJS.ErrnoException).code==='EEXIST')throw Object.assign(new Error('协调器地址已存在。'),{code:'EADDRINUSE'});
      throw error;
    }
  };
  let closing:Promise<void>|undefined;
  const close=()=>closing??=closeBound();
  const endpointIdentity=():BrokerEndpointIdentity|undefined=>binding?{address:binding.address,dev:String(binding.identity.dev),ino:String(binding.identity.ino),uid:String(binding.identity.uid)}:undefined;
  return{listen,close,endpointIdentity};
}

type BrokerListener={close:()=>Promise<void>;identity?:BrokerEndpointIdentity};

export function listenWorkerSocket(home:string,handler:(method:string,params:unknown)=>Promise<unknown>,address:string):Promise<{close:()=>Promise<void>}>{
  return withWorkerSocketStartup(home,()=>listenBroker(home,handler,address,undefined,true));
}


export async function listenServiceBroker(home:string,handler:(method:string,params:unknown,socket:net.Socket)=>Promise<unknown>,owner?:BrokerOwner):Promise<BrokerListener>{
  if(process.platform!=='win32'){
    const location=ownedSocketSelection(home);
    if(location.kind==='legacy'&&!checkPrivateSocketDirectory(location.directory)){

      const owner=await processIdentity(process.pid),snapshot=ownedProcesses(home);
      const other=snapshot.records.filter(record=>record.role==='broker'&&!ownedRecordPredatesBoot(record)&&
        (record.identity.pid!==owner.pid||record.identity.startedAt!==owner.startedAt));
      if(snapshot.notes.length||(other.length&&(await probeProcesses(other.map(({identity})=>({pid:identity.pid,procStart:identity.startedAt})),1500)).some(state=>state!=='dead')))
        throw new BridgeError('broker_start_pending','未能确认原协调器已经退出，暂未重建旧 Unix socket 目录。');
      await socketDirectory(home);
    }
  }
  owner?.assertCurrent();
  return listenBroker(home,handler,ipcAddress(home),owner);
}


export async function listenBroker(home:string,handler:(method:string,params:unknown,socket:net.Socket)=>Promise<unknown>,address=ipcAddress(home),owner?:BrokerOwner,reclaimVacantWorker=false):Promise<BrokerListener>{
  const server=localRpcServer(ipcToken(home),handler),listen=(replace?:UnixSocketIdentity)=>server.listen(address,replace);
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
    if(current&&!owner){

      if(!reclaimVacantWorker||process.platform!=='linux')throw error;
      await requireSocketAddressUnbound(address,performance.now()+1500);
    }
    if(owner){
      owner.assertCurrent();

      if(current&&!sameBrokerEndpoint(brokerEndpointIdentity(address),owner.previous?.endpoint))
        throw new BridgeError('broker_legacy_unverified','旧协调器入口仍存在且归属无法核验；本次未替换，请使用显式 broker 修复命令。');
    }
    if(current){
      if(!refused||!observed)throw error;
      if(!current.isSocket()||current.uid!==observed.uid||current.dev!==observed.dev||current.ino!==observed.ino)
        throw new BridgeError('socket_changed','连接核验期间 Unix socket 已改变，保留当前入口。');
    }
    await listen(current);
  }
  return {close:server.close,identity:server.endpointIdentity()};
}
