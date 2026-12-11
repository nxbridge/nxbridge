import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import {atomicJson,readJson,sameDirectory} from '../../shared/files.js';
import {readJsonAfterWrite} from '../../shared/file-observation.js';
import {bridgeHome} from '../../shared/local-paths.js';
import {delay} from '../../shared/time.js';
import {remainingTime} from '../../shared/time-budget.js';
import {lineSplitter} from '../../shared/line-splitter.js';
import {ensureHome} from '../../ipc/home.js';
import {loadConfig} from '../../config/load.js';
import { connectBroker, listenWorkerSocket } from '../../ipc/ipc.js';
import { installedEntry, registerRuntimeProcess } from '../../install/runtime-install.js';
import { configHomeFor, neutralEnvironment } from '../../process/environment.js';
import {prepareOwnedLaunch,recordHostLaunch,spawnSelectedHost} from '../host-launch.js';
import { selectSessionLaunch } from '../session-launch.js';
import { liveProcess, matchesProcess, nativeDescendant, processIdentity, type ProcessIdentity } from '../../process/process.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {type BridgeConfig,type Peer,type RegisterInput} from '../../types.js';
import { ClaudeStreamHealth } from './claude-stream.js';
import type { TurnHealth } from '../../broker/health/turn-health.js';
import {currentLinuxBootId,isCurrentLinuxBoot,ownedProcesses,ownedRecordMatchesGeneration,predatesLinuxBoot,recordOwnedProcess,registerCurrentProcess,releaseOwnedProcess,rememberOwnedChild,type OwnedProcessRecord} from '../../process/owned-processes.js';
import {forgetNativeOwnership,isNativeResumeObservation,nativeOwnership} from '../../process/owned-native.js';
import { ownedProcessState, stopOwnedProcess } from '../../process/process-stop.js';
import { disabledMember } from '../../broker/member-control.js';
import { markOwnedCreationAbsent, ownedClaudeArgs, claudeInboxLaunchArgs } from '../owned-launch-policy.js';
import { persistentSocketDirectory } from '../../process/posix/persistent-socket-directory.js';
import { requireClaudeBypassConsent } from './claude-autonomy.js';
import type { PermissionClass } from '../../types.js';
import { restoreState } from '../../broker/pairing/pair-restore.js';
import { claudeProfileArgs, claudeProfileSettings } from '../../broker/profiles/profile-arguments.js';
import type { ModelProfile } from '../../types.js';
import { modelProfileSchema, profileChangeFailure } from '../../broker/profiles/partner-profile.js';
import { supervisePosixGroup } from '../../process/posix/posix-supervisor.js';

export interface ClaudeChildRecord {
  version:1;peerId:string;sessionId:string;cwd:string;address:string;
  phase:'starting'|'active'|'handoff'|'user'|'stopped'|'failed'|'released';hasSession:boolean;
  worker?:ProcessIdentity;wrapper?:ProcessIdentity;native?:ProcessIdentity;
  foreground?:Pick<ProcessIdentity,'pid'|'startedAt'>;
  configHome?:string;executable?:string;profileId?:string;registration?:RegisterInput;health?:TurnHealth;human?:{kind:'approval'|'question';tool:string};
  handoffId?:string;error?:string;errorCode?:'original_home_changed';updatedAt:number;

  outputDropped?:{count:number;at:number};
  launchSourcePermission?:PermissionClass;
  modelProfile?:ModelProfile;
  idleStop?:true;
  launchId?:string;bootId?:string;
}
type ChildProcessGeneration=Pick<ProcessIdentity,'pid'|'startedAt'>;
export interface ClaudeChildStopGeneration {
  readonly peerId:string;readonly sessionId:string;readonly configHome:string;readonly address:string;
  readonly launchId:string;readonly bootId?:string;
  readonly worker:Readonly<ChildProcessGeneration>;readonly native:Readonly<ChildProcessGeneration>;
  readonly wrapper?:Readonly<ChildProcessGeneration>;
}
export function assertClaudeChildStopGeneration(record:ClaudeChildRecord|undefined,expected:ClaudeChildStopGeneration):void{
  const same=(a?:ChildProcessGeneration,b?:ChildProcessGeneration)=>a?.pid===b?.pid&&a?.startedAt===b?.startedAt;
  if(!record||record.peerId!==expected.peerId||record.sessionId!==expected.sessionId||record.address!==expected.address||
    record.launchId!==expected.launchId||record.bootId!==expected.bootId||!record.configHome||!sameDirectory(record.configHome,expected.configHome)||
    !same(record.worker,expected.worker)||!same(record.native,expected.native)||!same(record.wrapper,expected.wrapper)||
    record.foreground||record.phase==='handoff'||record.phase==='user')
    throw new BridgeError('process_record_changed','托管 Claude 的停止归属已经变化，已保留当前进程。');
}
export function assertClaudeChildRelease(home:string,expected:ClaudeChildRecord):void{
  const current=claudeChild(home,expected.peerId);
  const generation=(record:ClaudeChildRecord)=>[record.peerId,record.sessionId,record.configHome,record.address,
    record.launchId,record.bootId,...[record.native,record.worker,record.wrapper].map(identity=>identity&&[identity.pid,identity.startedAt])];
  if(!current||current.foreground||['handoff','user'].includes(current.phase)||current.handoffId!==expected.handoffId||
    JSON.stringify(generation(current))!==JSON.stringify(generation(expected)))
    throw new BridgeError('process_record_changed','托管 Claude 的停止归属已经变化，已保留当前进程。');
}
export type ClaudeChildLaunchCause='foreground-handback';
export function claudeChildLaunchCause(record?:ClaudeChildRecord):ClaudeChildLaunchCause|undefined{

  if(record?.phase==='stopped'&&record.handoffId)return'foreground-handback';
}
const key=(id:string)=>createHash('sha256').update(id).digest('hex').slice(0,16);
const workerSocketName=(peerId:string,launchId:string)=>'cc-'+key(peerId+':'+launchId)+'.sock';
const OUTPUT_LINE_LIMIT=2*1024*1024;
export const claudeChildFile=(home:string,id:string)=>path.join(home,'run','claude-child-'+key(id)+'.json');
function currentChildState(record:ClaudeChildRecord):ClaudeChildRecord{
  if(!predatesLinuxBoot(record.bootId))return record;

  return {...record,phase:['starting','active'].includes(record.phase)?'stopped':record.phase,
    worker:undefined,wrapper:undefined,native:undefined,foreground:undefined,registration:undefined,health:undefined,human:undefined};
}
export function claudeChild(home:string,id:string):ClaudeChildRecord|undefined{
  return readChildRecord(home,claudeChildFile(home,id),id);
}
const unverifiedChildRecord=()=>new BridgeError('claude_child_unverified','托管 Claude 的运行记录无法核验，原有进程和记录已保留，未另起后台。');
const childLaunchFailure=(record:ClaudeChildRecord)=>new BridgeError(record.errorCode??'claude_child_failed',record.error??'托管 Claude 启动失败。');
function readChildRecord(home:string,file:string,peerId?:string):ClaudeChildRecord|undefined{
  let value:ClaudeChildRecord;
  try{value=readJson<ClaudeChildRecord>(file);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw unverifiedChildRecord();}

  if(value?.version!==1||typeof value.peerId!=='string'||peerId!==undefined&&value.peerId!==peerId||file!==claudeChildFile(home,value.peerId))throw unverifiedChildRecord();
  return currentChildState(value);
}
export function findClaudeChild(home:string,sessionId:string,peerIds:readonly string[]=[]):ClaudeChildRecord|undefined{
  const known=new Map(peerIds.map(id=>[claudeChildFile(home,id),id])),records:ClaudeChildRecord[]=[];
  const directory=path.join(home,'run');let names:string[];
  try{names=readdirSync(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')names=[];else throw unverifiedChildRecord();}

  for(const [file,id] of known){const record=readChildRecord(home,file,id);if(record?.sessionId===sessionId)records.push(record);}
  for(const name of names){
    if(!/^claude-child-[a-f0-9]+\.json$/.test(name))continue;
    const file=path.join(directory,name);if(known.has(file))continue;

    try{const record=readChildRecord(home,file);if(record?.sessionId===sessionId)records.push(record);}catch{}
  }
  if(records.length>1)throw new BridgeError('ambiguous_endpoint','同一 Claude 会话有多个托管记录，未启动新进程。');return records[0];
}
export function claudeHistoryExists(configHome:string,sessionId:string):boolean{
  const projects=path.join(configHome,'projects');if(!/^[a-f0-9-]{36}$/i.test(sessionId)||!existsSync(projects))return false;
  return readdirSync(projects,{withFileTypes:true}).some(item=>item.isDirectory()&&existsSync(path.join(projects,item.name,sessionId+'.jsonl')));
}
async function alive(identity?:Pick<ProcessIdentity,'pid'|'startedAt'>):Promise<boolean>{
  if(!identity||!liveProcess(identity.pid))return false;
  try{const current=await processIdentity(identity.pid);return current.startedAt===identity.startedAt&&!['Z','X'].includes(current.state??'');}catch(error){if((error as BridgeError).code==='process_missing')return false;throw error;}
}
type ChildProcessOwnership={state:'current';proof:OwnedProcessRecord}|{state:'previous_boot'|'missing'|'unknown'};
function childProcessOwnership(home:string,record:ClaudeChildRecord,identity:Pick<ProcessIdentity,'pid'|'startedAt'>):ChildProcessOwnership{
  const records=ownedProcesses(home).records.filter(value=>value.peerId===record.peerId&&value.identity.pid===identity.pid&&value.identity.startedAt===identity.startedAt);
  const current=records.filter(value=>ownedRecordMatchesGeneration(value,identity)&&(process.platform!=='linux'||isCurrentLinuxBoot(value.bootId)));
  const proof=current.find(value=>value.windowsJob||value.posixGroup)??current[0];
  if(proof)return{state:'current',proof};
  return{state:records.length?records.every(value=>predatesLinuxBoot(value.bootId))?'previous_boot':'unknown':'missing'};
}
const unconfirmedChildOwnership=()=>new BridgeError('claude_child_orphan','托管父进程已退出，子进程缺少可核验的启动归属；保留进程和记录，请运行 doctor。');
async function stopProcess(home:string,record:ClaudeChildRecord,identity?:Pick<ProcessIdentity,'pid'|'startedAt'>,guard?:()=>void):Promise<void>{
  if(!identity||predatesLinuxBoot(record.bootId))return;
  const ownership=childProcessOwnership(home,record,identity);
  if(ownership.state==='current'){await releaseOwnedProcess(ownership.proof,guard);return;}
  if(ownership.state==='previous_boot'||await ownedProcessState(identity)==='dead')return;
  if(ownership.state==='missing'&&(process.platform!=='linux'||isCurrentLinuxBoot(record.bootId))){await stopOwnedProcess(identity,{beforeSignal:guard});return;}
  throw unconfirmedChildOwnership();
}
async function waitDead(identities:(Pick<ProcessIdentity,'pid'|'startedAt'>|undefined)[],timeout=4000):Promise<boolean>{
  const end=Date.now()+timeout;while((await Promise.all(identities.map(alive))).some(Boolean)){if(Date.now()>end)return false;await delay(50);}return true;
}
type ChildMethod='status'|'interrupt'|'stop'|'profile'|'profile.get';
export async function childCall<T=ClaudeChildRecord>(home:string,record:ClaudeChildRecord,method:ChildMethod,params:unknown={},timeout=method==='profile'?10000:7000,beforeSend?:()=>void):Promise<T>{
  if(predatesLinuxBoot(record.bootId))throw new BridgeError('claude_child_offline','上次系统启动的托管 Claude 已离线。');
  const deadline=performance.now()+1000+timeout;
  const rpc=await connectBroker(home,remainingTime(deadline,1000),record.address).catch(error=>{throw method==='profile'?profileChangeFailure(error,false):error;});
  try{return await rpc.request<T>(method,params,{timeout:remainingTime(deadline,timeout),mutation:!['status','profile.get'].includes(method),beforeSend});}finally{rpc.close();}
}
export function childHandoff(home:string,id:string,phase:'user'|'stopped',handoffId:string,profile?:ModelProfile):void{
  const record=claudeChild(home,id);if(!record||record.handoffId!==handoffId||!['handoff','user'].includes(record.phase))throw new BridgeError('handoff_changed','前台接管请求已经改变，请重新运行 nxbridge open claude。');
  atomicJson(claudeChildFile(home,id),{...record,phase,...(profile?{modelProfile:{...record.modelProfile,...profile}}:{}),updatedAt:Date.now()});
}

const childGeneration=(record?:ClaudeChildRecord)=>record?JSON.stringify([record.bootId,record.launchId,record.sessionId,record.address,record.phase,record.worker,record.wrapper,record.native,record.foreground,record.handoffId]):undefined;
async function reconcileStartingChild(home:string,record:ClaudeChildRecord):Promise<ClaudeChildRecord>{
  const pending=()=>new BridgeError('claude_child_pending','上次 worker 启动的结果尚未核验，未覆盖启动记录或创建第二份；请运行 nxbridge status 核对恢复状态。');
  let current:ClaudeChildRecord;
  try{current=await childCall(home,record,'status');}catch{throw pending();}
  const latest=claudeChild(home,record.peerId);
  if(!latest)throw pending();
  if(childGeneration(latest)!==childGeneration(record))return latest;
  const worker=current.worker;
  if(current.peerId!==record.peerId||current.sessionId!==record.sessionId||predatesLinuxBoot(current.bootId)||!worker||!await alive(worker)||!ownedProcesses(home).records.some(proof=>proof.role==='claude-worker'&&!proof.releasedToUser&&proof.peerId===record.peerId&&proof.sessionId===record.sessionId&&ownedRecordMatchesGeneration(proof,worker)))throw pending();

  if(childGeneration(claudeChild(home,record.peerId))!==childGeneration(record))throw pending();
  const adopted={...current,bootId:currentLinuxBootId()};atomicJson(claudeChildFile(home,record.peerId),adopted);return adopted;
}
function failedChildSpawn(home:string,record:ClaudeChildRecord,error:unknown):void{
  const current=claudeChild(home,record.peerId);
  if(current&&current.launchId===record.launchId&&current.phase==='starting'&&!current.worker)atomicJson(claudeChildFile(home,record.peerId),{...current,phase:'failed',error:describeError(error),updatedAt:Date.now()});
}
export function recordClaudeForeground(home:string,id:string,pid:number,startedAt:string):void{
  const record=claudeChild(home,id);if(record?.phase!=='user'||record.foreground?.pid===pid&&record.foreground.startedAt===startedAt)return;
  atomicJson(claudeChildFile(home,id),{...record,bootId:predatesLinuxBoot(record.bootId)?currentLinuxBootId():record.bootId,foreground:{pid,startedAt},updatedAt:Date.now()});
}
export interface ClaudeChildLaunchAffinity {configHome?:string;executable?:string;profileId?:string;modelProfile?:ModelProfile}
export async function ensureClaudeChild(home:string,config:BridgeConfig,peer:Peer,beforeLaunch?:(cause?:ClaudeChildLaunchCause,workerLaunchId?:string)=>void|Promise<void>,sourcePermission?:PermissionClass,beforeCreate?:()=>void|Promise<void>,affinity?:ClaudeChildLaunchAffinity):Promise<ClaudeChildRecord>{
  const requireEnabled=()=>{if(disabledMember(home,{host:'claude',memberId:peer.id}))throw new BridgeError('member_disabled','此成员的 nxbridge 已关闭，未启动或恢复后台。');};requireEnabled();
  if(process.platform!=='linux')throw new BridgeError('claude_child_unsupported','此平台尚不支持托管 Claude 子进程。');
  await ensureHome(home);let previous=claudeChild(home,peer.id);
  if(previous?.phase==='starting'&&!previous.worker)previous=await reconcileStartingChild(home,previous);
  const previousGeneration=childGeneration(previous);
  if(previous&&peer.sessionId&&previous.sessionId!==peer.sessionId)throw new BridgeError('session_changed','托管 Claude 记录与当前配对会话不符。');
  if(previous?.configHome&&affinity?.configHome&&!sameDirectory(previous.configHome,affinity.configHome))
    throw new BridgeError('original_home_changed','托管 Claude 记录所在目录与原会话不同，已保留原会话。');
  if(previous&&['handoff','user'].includes(previous.phase))throw new BridgeError('claude_handoff','Claude 正在等待前台接管；运行 nxbridge open claude 完成接管。');
  if(previous?.foreground&&!await waitDead([previous.foreground]))throw new BridgeError('claude_foreground_active','原生前台窗口尚未退出，未恢复第二个 Claude 实例。');
  let workerAlive=!!previous&&await alive(previous.worker);
  if(previous&&workerAlive){
    const current=await childCall(home,previous,'status');if(current.phase==='active'&&current.registration)return current;
    if(current.phase==='failed')throw childLaunchFailure(current);

    workerAlive=await alive(previous.worker);
  }
  if(previous&&!workerAlive){

    if(previous.wrapper&&!previous.native){
      const wrapper=previous.wrapper,ownership=childProcessOwnership(home,previous,wrapper),proof=ownership.state==='current'?ownership.proof:undefined;
      if((ownership.state==='current'||ownership.state==='missing')&&(process.platform!=='linux'||isCurrentLinuxBoot(previous.bootId))&&!proof?.posixGroup&&!proof?.windowsJob&&await alive(wrapper))previous.native=await nativeDescendant(wrapper.pid,'claude',0);
    }
    requireEnabled();await stopProcess(home,previous,previous.native);requireEnabled();await stopProcess(home,previous,previous.wrapper);
  }
  if(!previous||!workerAlive){
    const launch=await prepareOwnedLaunch(await selectSessionLaunch('claude',config,{home,cwd:peer.cwd,sessionId:peer.sessionId??undefined,
      configHome:affinity?.configHome??previous?.configHome,executable:previous?.executable??affinity?.executable,profileId:previous?.profileId??affinity?.profileId}));
    if(peer.sessionId&&await restoreState(peer,launch.configHome)==='gone')throw new BridgeError('session_not_found','原配置目录中没有该 Claude 会话，请先恢复原会话文件。');
    const launchId=randomUUID(),controlName=workerSocketName(peer.id,launchId),directory=persistentSocketDirectory(home,controlName),hasSession=previous?.hasSession||!!(previous?.configHome&&claudeHistoryExists(previous.configHome,previous.sessionId))||!previous&&!!peer.sessionId,record:ClaudeChildRecord={version:1,bootId:currentLinuxBootId(),launchId,peerId:peer.id,sessionId:peer.sessionId??previous?.sessionId??randomUUID(),cwd:peer.cwd,address:path.join(directory,controlName),phase:'starting',hasSession,configHome:launch.configHome,executable:launch.executable.command,profileId:launch.profile?.id,updatedAt:Date.now()};

    record.launchSourcePermission=previous?.launchSourcePermission??(!hasSession?sourcePermission:undefined);
    record.modelProfile=affinity?.modelProfile??previous?.modelProfile;
    if(record.launchSourcePermission!==undefined)requireClaudeBypassConsent(launch.configHome,peer.cwd);
    const runtime=installedEntry(home),env=neutralEnvironment({NXBRIDGE_HOME:home}).env,log=path.join(home,'run','claude-child.log');
    const fd=openSync(log,'a',0o600);
    const resumeObservation=()=>{
      const observation=nativeOwnership(home,peer.id,{includePreviousBoot:true});
      if(!observation||!isNativeResumeObservation(observation))return;
      if(observation.phase==='unproven')throw new BridgeError('resume_identity_mismatch','还没核实原会话的恢复条件，未启动托管 Claude。');
      if(observation.releasedToUser)throw new BridgeError('process_owned_by_user','该后台会话已经交给用户窗口，未启动托管 Claude。');
      if(observation.sessionId!==record.sessionId)throw new BridgeError('session_changed','恢复观察记录属于其他会话，未启动托管 Claude。');
      if(!sameDirectory(observation.configHome,launch.configHome))throw new BridgeError('original_home_changed','恢复观察记录所在目录与托管 Claude 的启动目录不同，未启动托管 Claude。');
      return observation;
    };

    let child:ReturnType<typeof spawn>,marked=false,claimed=false;
    try{
      requireEnabled();await beforeLaunch?.(claudeChildLaunchCause(previous),launchId);claimed=!!beforeLaunch;requireEnabled();
      if(childGeneration(claudeChild(home,peer.id))!==previousGeneration)throw new BridgeError('claude_child_pending','启动核验期间原 worker 已发布新身份，未覆盖它的记录；稍后会重新核验。');
      let observation=resumeObservation();
      atomicJson(claudeChildFile(home,peer.id),record);
      if(beforeCreate){await beforeCreate();marked=true;observation=resumeObservation();}

      if(observation)forgetNativeOwnership(observation);
      child=spawn(runtime.node,['--no-warnings',runtime.entry,'claude-worker',peer.id],{cwd:home,env,detached:true,windowsHide:true,stdio:['ignore',fd,fd]});
    }catch(error){failedChildSpawn(home,record,error);throw marked||claimed?markOwnedCreationAbsent(error):error;}
    finally{closeSync(fd);}
    child.on('error',error=>{if(!child.pid)failedChildSpawn(home,record,error);});child.unref();previous=record;
    try{await rememberOwnedChild(home,child,'claude-worker',{peerId:peer.id,sessionId:record.sessionId,configHome:record.configHome,posixGroup:true});}
    catch(error){throw marked&&!child.pid?markOwnedCreationAbsent(error):error;}
  }
  const end=Date.now()+25000;
  while(Date.now()<end){
    const current=claudeChild(home,peer.id);
    if(current?.phase==='active'&&current.registration&&await alive(current.worker))return current;
    if(current?.phase==='failed')throw childLaunchFailure(current);
    await delay(100);
  }
  throw new BridgeError('claude_child_pending','托管 Claude 尚未发布原生 inbox；消息仍保留，请运行 doctor 检查启动命令或打开前台 Claude。');
}
interface IdleStop {native:Pick<ProcessIdentity,'pid'|'startedAt'>;lastEventAt:number}
export async function stopClaudeChild(home:string,record:ClaudeChildRecord,handoffId?:string,idle?:IdleStop,guard?:()=>void,commit?:()=>void,expected?:ClaudeChildStopGeneration):Promise<ClaudeChildRecord>{
  record=currentChildState(record);
  if(idle&&!record.idleStop)throw new BridgeError('claude_idle_stop_unsupported','当前 Claude worker 不支持核验空闲边界后停止，已保留原会话。');
  if(await alive(record.worker)){
    try{const result=await childCall<ClaudeChildRecord>(home,record,'stop',{...(handoffId?{handoffId}:{}),...(idle?{idle}:{}),...(expected?{expected}:{})},12000,commit??guard);
      if(expected)assertClaudeChildStopGeneration(result,expected);
      if(!await waitDead([result.worker,result.wrapper,result.native]))throw new BridgeError('claude_child_stopping','Claude 托管进程尚未完全退出，未启动前台副本。');await stopProcess(home,result,result.worker,guard);return result;
    }catch(error){if(record.phase!=='failed'||!await waitDead([record.worker,record.wrapper,record.native]))throw error;}
  }
  if(idle)throw new BridgeError('claude_idle_stop_unverified','Claude worker 已离开核验过的空闲边界，未提交停止。');
  if(record.foreground&&await alive(record.foreground))throw new BridgeError('process_owned_by_user','原生前台窗口仍在运行，未停止用户窗口。');
  for(const identity of [record.native,record.wrapper,record.worker])if(identity){
    const ownership=childProcessOwnership(home,record,identity);
    if(ownership.state!=='current'){if(ownership.state==='previous_boot'||await ownedProcessState(identity)==='dead')continue;throw unconfirmedChildOwnership();}
    await releaseOwnedProcess(ownership.proof,guard);
  }
  if(predatesLinuxBoot(record.bootId)&&childGeneration(claudeChild(home,record.peerId))!==childGeneration(record))throw new BridgeError('process_record_changed','托管 Claude 的启动记录已改变，保留后继记录。');
  guard?.();
  const result={...record,phase:handoffId?'handoff' as const:'released' as const,...(handoffId?{handoffId}:{}),updatedAt:Date.now()};atomicJson(claudeChildFile(home,record.peerId),result);return result;
}

export async function runClaudeWorker(peerId:string):Promise<void>{
  const home=bridgeHome(),file=claudeChildFile(home,peerId);let record=claudeChild(home,peerId);
  if(!record||record.phase!=='starting')throw new BridgeError('claude_worker_record','缺少有效的托管 Claude 启动记录。');
  const state=record,health=new ClaudeStreamHealth(),pending=new Map<string,{resolve:(value?:unknown)=>void;reject:(e:Error)=>void;timer:NodeJS.Timeout}>();
  let stopping=false,closed=false,inputBroken=false,checking=false,dirty=false,finished=false,child:ReturnType<typeof spawnSelectedHost>|undefined,timer:NodeJS.Timeout|undefined,server:Awaited<ReturnType<typeof listenWorkerSocket>>|undefined,runtime:Awaited<ReturnType<typeof registerRuntimeProcess>>|undefined,ownership:OwnedProcessRecord|undefined,stoppingWork:Promise<ClaudeChildRecord>|undefined;
  const snapshot=()=>{if(!state.hasSession&&state.configHome&&claudeHistoryExists(state.configHome,state.sessionId)){state.hasSession=true;dirty=true;}state.health=health.get();state.human=health.human;state.updatedAt=Date.now();};

  const save=()=>{snapshot();atomicJson(file,state);dirty=false;};
  const fail=(message:string):boolean=>{
    if(stopping||state.phase!=='starting'&&state.phase!=='active')return false;
    stopping=true;state.phase='failed';state.error=message;save();return true;
  };
  const controlRequest=async(request:Record<string,unknown>):Promise<unknown>=>{
    if(!child?.stdin?.writable)throw profileChangeFailure(new BridgeError('claude_child_offline','托管 Claude 已离线。'),false);
    const requestId=randomUUID();return new Promise((resolve,reject)=>{const timeout=setTimeout(()=>{pending.delete(requestId);reject(new BridgeError(request.subtype==='interrupt'?'claude_interrupt_timeout':'claude_profile_timeout','Claude 尚未确认控制请求；未自动重试。'));},4000);pending.set(requestId,{resolve,reject,timer:timeout});child!.stdin!.write(JSON.stringify({type:'control_request',request_id:requestId,request})+'\n',error=>{if(error){clearTimeout(timeout);pending.delete(requestId);reject(error);}});});
  };
  const interrupt=()=>controlRequest({subtype:'interrupt'});
  const readProfile=async(profile?:ModelProfile)=>{
    const settings=await controlRequest({subtype:'get_settings'}) as {effective?:ModelProfile;sources?:{source:string;settings:ModelProfile}[];applied?:{model?:string;effort?:string|number}};
    if(!settings?.applied?.model)throw new BridgeError('profile_verification_failed','Claude 没有报告实际模型，消息暂缓投递。');
    const raw=settings.effective?.model,echo=raw&&settings.sources?.find(source=>source.source==='flagSettings')?.settings.model===raw;
    if(profile?.model&&(raw!==profile.model||!echo)||!profile&&state.modelProfile?.model&&state.modelProfile.model!==settings.applied.model&&(!echo||raw!==state.modelProfile.model))throw new BridgeError('profile_verification_failed','Claude 的有效设置没有采用指定模型，可能被其他策略覆盖；消息暂缓投递。');

    state.modelProfile={...state.modelProfile,model:settings.applied.model};save();
    return{model:settings.applied.model,...(echo?{requestedModel:raw}:{}),...(settings.applied.effort!==undefined&&settings.applied.effort!==null?{effort:settings.applied.effort}:{})};
  };
  const setProfile=async(params:unknown)=>{
    const profile=modelProfileSchema.strict().parse(params);

    const current=health.get();if(current&&!['ready','failed'].includes(current.state)||health.human)throw new BridgeError('session_busy','搭档仍在工作，设置将在安全空闲点应用。');
    if(profile.effort!==undefined&&!['low','medium','high','xhigh'].includes(String(profile.effort)))
    throw Object.assign(new BridgeError('profile_change_unsupported',`此 Claude 控制接口只支持 low、medium、high、xhigh 四档推理强度（成员 ${peerId}）；请改用其中一档，或在新建后台时指定。`),{model_message:`Claude child control interface (${peerId}) supports effort low, medium, high, or xhigh only; pass one of those values or set it when creating a new bg member`});
    let accepted=false;try{
      await controlRequest({subtype:'apply_flag_settings',settings:{...(profile.model?{model:profile.model}:{}),...(profile.effort!==undefined?{effortLevel:profile.effort,ultracode:false}:{})}});
      accepted=true;
      state.modelProfile={...state.modelProfile,...profile};save();return await readProfile(profile);
    }catch(error){throw profileChangeFailure(error,true,accepted);}
  };
  const stop=(handoffId?:string,idle?:IdleStop):Promise<ClaudeChildRecord>=>{
    if(stopping)return Promise.reject(new BridgeError('claude_child_stopping','托管 Claude 正在退出。'));stopping=true;
    const work=(async()=>{
    try{
      if(idle){
        const current=health.get();
        if(health.human||!current||!['ready','failed'].includes(current.state)||current.tools.length||current.lastEventAt!==idle.lastEventAt||state.native?.pid!==idle.native.pid||state.native.startedAt!==idle.native.startedAt)throw new BridgeError('session_busy','托管 Claude 在停止前又开始工作，已保留原进程。');
      }else if(!closed&&!inputBroken)await interrupt();


      state.phase=handoffId?'handoff':'released';if(handoffId)state.handoffId=handoffId;save();
      await stopProcess(home,state,state.native);await stopProcess(home,state,state.wrapper);
      save();setTimeout(()=>void finish(),30);return state;
    }catch(error){stopping=false;state.error=describeError(error);save();throw error;}
    })();
    stoppingWork=work.finally(()=>{stoppingWork=undefined;});return stoppingWork;
  };
  const finish=async()=>{if(finished)return;finished=true;stopping=true;if(state.phase==='failed')process.exitCode=1;clearInterval(timer);for(const p of pending.values()){clearTimeout(p.timer);p.reject(new BridgeError('claude_child_offline','托管 Claude 已退出。'));}pending.clear();try{await server?.close();if(runtime)try{unlinkSync(runtime.file);}catch{}}finally{supervisor.stop();}};
  const supervisor=await supervisePosixGroup(async()=>{try{await stop();}catch(error){state.error=describeError(error);save();}finally{await finish();}});
  try{
    server=await listenWorkerSocket(home,async(method,params:any)=>{if(method==='ping')return{pid:process.pid};if(method==='status'){snapshot();return state;}if(method==='profile.get')return readProfile();if(method==='profile')return setProfile(params);if(method==='interrupt'){await interrupt();save();return state;}if(method==='stop'){
      if(params?.expected!==undefined)assertClaudeChildStopGeneration(state,params.expected);
      return stop(typeof params?.handoffId==='string'?params.handoffId:undefined,params?.idle);
    }throw new BridgeError('unknown_method','不支持的托管 Claude 控制命令。');},state.address);
    state.worker=await processIdentity(process.pid);state.idleStop=true;runtime=await registerRuntimeProcess(home,{role:'claude-worker'});ownership=await registerCurrentProcess(home,'claude-worker',{peerId,sessionId:state.sessionId,configHome:state.configHome,posixGroup:true});save();
    const resuming=state.hasSession;
    const launch=await prepareOwnedLaunch(await selectSessionLaunch('claude',loadConfig(home),{cwd:state.cwd,home,sessionId:resuming?state.sessionId:undefined,configHome:state.configHome,executable:state.executable,profileId:state.profileId}));
    const originalHome=resuming?launch.configHome:undefined;
    if(disabledMember(home,{host:'claude',memberId:peerId}))throw new BridgeError('member_disabled','此成员的 nxbridge 已关闭，未启动原生后台。');
    const profile=state.modelProfile??{},settings=claudeProfileSettings(profile),permissionArgs=state.launchSourcePermission!==undefined?ownedClaudeArgs(state.launchSourcePermission,profile):Object.keys(settings).length?['--settings',JSON.stringify(settings)]:[];
    const inboxArgs=await claudeInboxLaunchArgs(home,launch);
    child=spawnSelectedHost(launch,['-p',resuming?'--resume':'--session-id',state.sessionId,'--input-format','stream-json','--output-format','stream-json','--verbose','--include-partial-messages','--permission-prompt-tool','stdio',...permissionArgs,...claudeProfileArgs(profile),...inboxArgs],{stdio:['pipe','pipe','pipe']});

    child.stdin!.on('error',()=>{inputBroken=true;});

    child.stdout!.setEncoding('utf8');child.stdout!.on('data',lineSplitter(OUTPUT_LINE_LIMIT,{
      line:line=>{try{const message=JSON.parse(line);if(message.type==='control_response'){const p=pending.get(message.response?.request_id);if(p){clearTimeout(p.timer);pending.delete(message.response.request_id);message.response.subtype==='success'?p.resolve(message.response.response):p.reject(new BridgeError('claude_control_rejected','Claude 拒绝了控制请求。'));}}health.observe(message);dirty=true;}catch{}},
      overflow:()=>{state.outputDropped={count:(state.outputDropped?.count??0)+1,at:Date.now()};dirty=true;},
    }));

    child.stderr!.on('data',()=>{});child.on('error',error=>{fail('Claude 启动失败：'+describeError(error));});
    child.on('close',(code,signal)=>{closed=true;if(fail(`Claude 子进程已退出（${signal??code??'unknown'}）；只会恢复同一会话，不重放消息。`))void finish();});
    await new Promise<void>((resolve,reject)=>{child!.once('spawn',resolve);child!.once('error',reject);});state.wrapper=await processIdentity(child.pid!);save();
    await rememberOwnedChild(home,child,'claude-child',{peerId,sessionId:state.sessionId,configHome:launch.configHome});
    const deadline=performance.now()+18000;let pendingIdentity:unknown;
    while(!closed&&performance.now()<deadline){
      if(stoppingWork)await stoppingWork.catch(()=>{});
      if(stopping||closed||performance.now()>=deadline)break;
      try{
        let native:ProcessIdentity;
        try{native=await nativeDescendant(state.worker.pid,'claude',0,undefined,ownership);}
        catch(error){if((error as BridgeError).code!=='launch_owner_unverified')throw error;throw new BridgeError('claude_identity_pending',describeError(error));}
        state.native=native;
        if(!ownedProcesses(home).records.some(value=>value.peerId===peerId&&!value.releasedToUser&&ownedRecordMatchesGeneration(value,native)))await recordOwnedProcess(home,{role:'claude-child',identity:native,parent:state.wrapper,peerId,sessionId:state.sessionId,configHome:launch.configHome,proof:{kind:'spawn'}});
        let env:string[];
        try{env=readFileSync('/proc/'+native.pid+'/environ','utf8').split('\0');}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;throw new BridgeError('claude_identity_pending',describeError(error));}
        const value=(key:string)=>env.find(entry=>entry.startsWith(key+'='))?.slice(key.length+1);
        let configHome=value('CLAUDE_CONFIG_DIR');
        if(originalHome){

          const home=value('HOME');
          if(!configHome&&home&&path.isAbsolute(home))configHome=configHomeFor('claude',{HOME:home});
          if(!configHome||!path.isAbsolute(configHome))throw new BridgeError('claude_identity_pending','等待核验原生 Claude 的配置目录。');
          if(!sameDirectory(originalHome,configHome))
            throw new BridgeError('original_home_changed','原生 Claude 启动后使用了不同的配置目录，请让启动命令沿用原会话目录。');
        }
        configHome??=launch.configHome;
        state.configHome=configHome;save();let official:{sessionId:string;cwd:string;pid?:number;procStart?:string;messagingSocketPath?:string};

        try{official=await readJsonAfterWrite(path.join(configHome,'sessions',native.pid+'.json'),Math.min(deadline,performance.now()+150),{missing:true});}
        catch(error){if(!(error instanceof SyntaxError)&&(error as NodeJS.ErrnoException).code!=='ENOENT')throw error;throw new BridgeError('claude_identity_pending','等待原生 Claude 发布完整的会话登记。');}

        if(stopping||closed)continue;
        if(!await alive(native))throw new BridgeError('claude_identity_pending','等待原生 Claude 身份。');
        if(stopping||closed)continue;
        if(performance.now()>=deadline)break;
        if(official.sessionId!==state.sessionId)throw new BridgeError('session_changed','原生 Claude 发布了不同的会话 ID，未认领后台。');
        if(!matchesProcess(official,native)||!official.messagingSocketPath)throw new BridgeError('claude_identity_pending','等待原生 Claude 身份。');
        state.phase='active';state.registration={host:'claude',sessionId:state.sessionId,cwd:official.cwd,name:'后台 Claude（托管子进程）',kind:'root',state:'ready',endpoint:{mode:'claude-inbox',address:official.messagingSocketPath,pid:native.pid,procStart:native.startedAt,configHome,epoch:`${native.pid}:${native.startedAt}:${official.messagingSocketPath}`}};
        launch.configHome=configHome;recordHostLaunch(home,'claude-child',launch,native.pid);save();break;
      }catch(error){
        if(closed)break;

        if(!(error instanceof BridgeError)||error.code!=='claude_identity_pending')throw error;
        pendingIdentity=error;await delay(150);
      }
    }
    if(stoppingWork)await stoppingWork.catch(()=>{});
    if(stopping&&state.phase!=='failed')return;
    if(state.phase!=='active')throw new BridgeError('claude_child_failed',state.error??('启动命令没有发布可核验的同一 Claude 会话和 inbox；请核对信任与插件状态。'+(pendingIdentity?' 原因：'+describeError(pendingIdentity):'')));

    timer=setInterval(()=>{
      if(stopping||checking||state.phase!=='active')return;
      checking=true;
      void(async()=>{
        const nativeAlive=await alive(state.native);
        if(stopping||state.phase!=='active')return;
        if(!nativeAlive){
          if(!fail('Claude 原生进程已退出；保留同一会话 ID。'))return;
          try{await stopProcess(home,state,state.wrapper);}
          catch(error){state.error+=' '+describeError(error);save();}
          finally{await finish();}
        }else if(dirty)save();
      })().catch(error=>{if(!stopping&&state.phase==='active'){state.error=describeError(error);save();}}).finally(()=>{checking=false;});
    },500);
  }catch(error){

    if(server){state.phase='failed';state.error=describeError(error);
      if(error instanceof BridgeError&&error.code==='original_home_changed')state.errorCode=error.code;
      save();for(const identity of [state.native,state.wrapper])try{await stopProcess(home,state,identity);}catch(cleanup){process.stderr.write('托管启动失败后的回收未完成：'+describeError(cleanup)+'\n');}try{await finish();}catch(cleanup){process.stderr.write('托管 worker 关闭未完成：'+describeError(cleanup)+'\n');}}else supervisor.stop();throw error;
  }
}
