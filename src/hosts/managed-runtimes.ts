import path from 'node:path';
import { existsSync, readdirSync, unlinkSync,readFileSync } from 'node:fs';
import {randomBytes} from 'node:crypto';
import {atomicJson,readJson} from '../shared/files.js';
import { managedMarker } from '../install/installation.js';
import {BridgeError} from '../shared/errors.js';
import {atomicWriteText} from '../storage/atomic-file.js';
import {stateDirectory} from '../storage/state-directory.js';
import { ownedContainerComplete, ownedProcesses, ownedRecordState, ownedRecordPredatesBoot, currentLinuxBootId, type OwnedProcessRecord } from '../process/owned-processes.js';
import { probeProcesses } from '../process/process.js';
import { ownedProcessState, type OwnedIdentity, type ProcessState } from '../process/process-stop.js';
import type { SessionProfile } from './codex/codex-session-profile.js';
import type { LaunchProfileAffinity, LaunchProfileDecision } from './launch-profiles.js';

export interface ManagedRuntime extends LaunchProfileAffinity {
  id:string;peerId?:string;owner:string;kind:'owned'|'legacy';state:'starting'|'ready'|'failed';
  endpoint:string;pid?:number;procStart?:string;wrapperPid?:number;wrapperProcStart?:string;
  configHome?:string;launchMethod?:string;createdAt:number;error?:string;failureCode?:string;launchSettled?:boolean;bootstrapRevision?:string;

  launchReady?:true;

  nativeExited?:true;

  posixLaunchOwner?:OwnedIdentity;
  dedicated?:boolean;launchCommandKey?:string;version?:string;sessionId?:string;authenticatedLoopback?:boolean;

  unregisteredCreation?:{attempt:string;cwd:string};
  profileSourceDecision?:LaunchProfileDecision;

  launchEnvironment?:{path?:string;pathExt?:string};
  sessionVerification?:{sessionId:string;profile:SessionProfile;restartSourceId?:string};
  coldResumeUnconfirmed?:{sessionId:string;pid:number;procStart:string;attempts?:1|2;transportClosed?:boolean;broker?:OwnedIdentity;connectionId?:string};
  childControlChecks?:{pid:number;procStart:string;pending:Record<string,string>};
  threadUnloadDelaySecs?:number;bootId?:string;
}
export interface RuntimeRecord {file:string;value:ManagedRuntime}
type RuntimeSelector={peerId?:string;endpoint?:string;id?:string};


export function provedManagedSessionLaunch(peerId:string|undefined,sessionId:string|undefined,prior:ManagedRuntime|undefined):boolean{
  return !!(peerId&&sessionId&&prior?.peerId===peerId&&prior.sessionId===sessionId&&prior.kind==='owned'
    &&(prior.state==='ready'||prior.launchReady===true)&&prior.dedicated&&prior.pid&&prior.procStart&&prior.executable&&prior.configHome);
}

export function managedSessionLaunchAffinity(peerId:string|undefined,sessionId:string|undefined,prior:ManagedRuntime|undefined,affinity?:LaunchProfileAffinity):LaunchProfileAffinity{
  if(prior&&provedManagedSessionLaunch(peerId,sessionId,prior))
    return {executable:prior.executable,profileId:prior.profileId,profileSource:prior.profileSource};
  return {executable:affinity?.executable??prior?.executable,profileId:affinity?.profileId??prior?.profileId,profileSource:affinity?.profileSource};
}

function preserveRuntimeReadiness(runtime:ManagedRuntime):ManagedRuntime{
  if(runtime.kind==='owned'&&runtime.state==='ready')runtime.launchReady=true;
  if(runtime.state!=='failed')delete runtime.nativeExited;
  return runtime;
}


export function preparedLaunchEnvironment(env:NodeJS.ProcessEnv):NonNullable<ManagedRuntime['launchEnvironment']>{
  const value=(name:string)=>Object.entries(env).find(([key])=>process.platform==='win32'?key.toUpperCase()===name:key===name)?.[1];
  const path=value('PATH'),pathExt=value('PATHEXT');
  return{...(path!==undefined?{path}:{}),...(pathExt!==undefined?{pathExt}:{})};
}

export function writeExistingRuntime({file,value}:RuntimeRecord):void{
  if(value.kind==='owned'){atomicJson(file,preserveRuntimeReadiness(value));return;}
  const {id,owner,kind,state,...legacy}=value;
  atomicJson(file,legacy);
}
export const runtimeDirectory=(home:string)=>path.join(home,'run','runtimes');
const tokenFile=(home:string,id:string)=>runtimeFile(home,id).replace(/\.json$/,'.token');
export function createRuntimeToken(home:string,value:ManagedRuntime):string{
  if(!value.authenticatedLoopback||!/^ws:\/\/127\.0\.0\.1:\d+$/.test(value.endpoint))throw new BridgeError('runtime_record_invalid','认证后台必须绑定本地回环地址。');
  const file=tokenFile(home,value.id);atomicWriteText(file,randomBytes(32).toString('hex'),{exclusive:true});return file;
}

export function managedRuntimeToken(home:string,endpoint:string):string|undefined{
  if(!/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint))return;
  const runtime=runtimeFor(home,{endpoint})?.value;if(!runtime?.authenticatedLoopback)return;
  if(runtime.state==='failed'||!runtime.pid||!runtime.procStart||runtimePredatesBoot(runtime))throw new BridgeError('runtime_endpoint_unverified','后台原生代次尚未核验，未使用认证凭证。');
  const token=readFileSync(tokenFile(home,runtime.id),'utf8').trim();
  if(!/^[a-f0-9]{64}$/i.test(token))throw new BridgeError('runtime_token_invalid','托管后台的认证凭证损坏，已保留该后台；请等它正常退出后重新创建。');
  return token;
}
export async function assertManagedRuntimeEndpoint(home:string,endpoint:string,verified?:{pid:number;procStart:string}):Promise<void>{
  if(!/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint))return;
  const records=await reconcileManagedRuntimeConflicts(home,{endpoint});
  const runtime=runtimeFor(home,{endpoint},records.records)?.value;if(!runtime?.authenticatedLoopback)return;
  const known=records.states.get(runtime.id)??(verified&&verified.pid===runtime.pid&&verified.procStart===runtime.procStart?'alive':undefined);
  if(runtime.state==='failed'||!runtime.pid||!runtime.procStart||await managedRuntimeNativeState(home,runtime,known)!=='alive')throw new BridgeError('runtime_endpoint_unverified','认证后台的原生进程代次未确认存活，未连接或发送凭证。');
}
export async function managedRemoteAuthentication(home:string,args:string[]):Promise<{args:string[];env:Record<string,string>} >{
  let endpoint:string|undefined;for(let index=0;index<args.length;index++){if(args[index]==='--')break;if(args[index]==='--remote')endpoint=args[index+1];else if(args[index]!.startsWith('--remote='))endpoint=args[index]!.slice(9);}
  if(!endpoint||args.some(arg=>arg==='--remote-auth-token-env'||arg.startsWith('--remote-auth-token-env=')))return{args,env:{}};
  await assertManagedRuntimeEndpoint(home,endpoint);
  const token=managedRuntimeToken(home,endpoint);return token?{args:['--remote-auth-token-env','NXBRIDGE_CODEX_REMOTE_TOKEN',...args],env:{NXBRIDGE_CODEX_REMOTE_TOKEN:token}}:{args,env:{}};
}
export function runtimeFile(home:string,id:string):string{
  if(!/^[a-f0-9-]{36}$/i.test(id))throw new BridgeError('runtime_identity_invalid','运行时标识无效。');
  return path.join(runtimeDirectory(home),id+'.json');
}
export function saveManagedRuntime(home:string,value:ManagedRuntime):void{
  const file=runtimeFile(home,value.id);
  if(!existsSync(file)&&value.bootId===undefined){const bootId=currentLinuxBootId();if(bootId)value.bootId=bootId;}
  stateDirectory(runtimeDirectory(home),0o700);atomicJson(file,preserveRuntimeReadiness(value));
}
export function managedRuntimes(home:string):RuntimeRecord[]{
  const directory=runtimeDirectory(home),result:RuntimeRecord[]=[];
  for(const name of existsSync(directory)?readdirSync(directory):[]){
    if(!/^[a-f0-9-]{36}\.json$/i.test(name))continue;
    const file=path.join(directory,name);let value:ManagedRuntime;
    try{value=readJson<ManagedRuntime>(file);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw new BridgeError('runtime_record_invalid','运行时记录无法读取，请保留后检查：'+file);}
    if(value.id+'.json'!==name||value.owner!==managedMarker(home))throw new BridgeError('runtime_record_invalid','运行时记录身份不符，请保留后检查：'+file);
    result.push({file,value:preserveRuntimeReadiness(value)});
  }
  const legacy=path.join(home,'run','codex-runtime.json');
  if(existsSync(legacy)){
    const value=readJson<Omit<ManagedRuntime,'id'|'owner'|'kind'|'state'>>(legacy);
    if(!result.some(r=>r.value.endpoint===value.endpoint&&r.value.pid&&r.value.pid===value.pid&&r.value.procStart&&r.value.procStart===value.procStart))
      result.push({file:legacy,value:{...value,id:'legacy',owner:managedMarker(home),kind:'legacy',state:value.nativeExited?'failed':'ready'}});
  }
  return result;
}
function matchesSelector(value:ManagedRuntime,selector:RuntimeSelector):boolean{
  return (selector.peerId===undefined||value.peerId===selector.peerId)&&(selector.endpoint===undefined||value.endpoint===selector.endpoint)&&(selector.id===undefined||value.id===selector.id);
}
export function runtimeFor(home:string,selector:RuntimeSelector,records?:readonly RuntimeRecord[]):RuntimeRecord|undefined{
  const found=(records??managedRuntimes(home)).filter(r=>matchesSelector(r.value,selector));
  const active=found.filter(r=>!r.value.nativeExited);
  if(active.length>1)throw new BridgeError('runtime_ambiguous','该成员有多个尚未核验结束的运行时，未启动第二个。');
  return active[0]??found.sort((a,b)=>b.value.createdAt-a.value.createdAt)[0];
}

export function localCodexEndpoint(home:string|undefined,endpoint:string):boolean{
  if(endpoint.startsWith('unix://'))return true;
  if(!home||!/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint))return false;
  try{const runtime=runtimeFor(home,{endpoint})?.value;return runtime?.kind==='owned'&&runtime.state!=='failed'&&runtime.authenticatedLoopback===true&&!runtimePredatesBoot(runtime);}catch{return false;}
}
export function removeManagedRuntime(record:RuntimeRecord):void{
  if(!existsSync(record.file))return;
  const current=readJson<Partial<ManagedRuntime>>(record.file);
  if(current.endpoint!==record.value.endpoint||current.pid!==record.value.pid||current.procStart!==record.value.procStart||current.wrapperPid!==record.value.wrapperPid||current.wrapperProcStart!==record.value.wrapperProcStart||record.value.kind==='owned'&&(current.id!==record.value.id||current.owner!==record.value.owner||current.state!==record.value.state))throw new BridgeError('runtime_changed','运行时记录已改变，保留证据。');
  unlinkSync(record.file);
  if(record.value.authenticatedLoopback){const file=tokenFile(path.dirname(path.dirname(path.dirname(record.file))),record.value.id);if(existsSync(file))unlinkSync(file);}
}


function matchesRuntime(record:OwnedProcessRecord,runtime:ManagedRuntime):boolean{return record.proof.launchId===runtime.id||runtime.kind==='legacy'&&record.proof.launchId===runtime.endpoint;}
function runtimePredatesBoot(runtime:ManagedRuntime,records:OwnedProcessRecord[]=[]):boolean{
  if(process.platform!=='linux')return false;
  const current=currentLinuxBootId();
  if(runtime.bootId&&current)return runtime.bootId!==current;
  const matching=records.filter(record=>matchesRuntime(record,runtime));
  return matching.length>0&&matching.every(ownedRecordPredatesBoot);
}

function recordedNativeState(runtime:ManagedRuntime,owned:OwnedProcessRecord[],probe:(identity:OwnedIdentity)=>Promise<ProcessState>,known?:ProcessState):Promise<ProcessState>|undefined{
  if(runtime.nativeExited||runtimePredatesBoot(runtime,owned))return Promise.resolve('dead');
  const direct=runtime.pid&&runtime.procStart?{pid:runtime.pid,startedAt:runtime.procStart}:undefined;
  const identities=new Map([...(direct?[direct]:[]),...owned.flatMap(record=>record.native?[record.native]:[])].map(identity=>[identity.pid+':'+identity.startedAt,identity]));
  if(identities.size>1)return Promise.resolve('unknown');
  const identity=identities.values().next().value;
  if(identity)return known&&direct?Promise.resolve(known):probe(identity);
}


export function pendingManagedRuntimeEvidence(runtime:ManagedRuntime):boolean{
  return !!(runtime.unregisteredCreation||runtime.sessionVerification||runtime.coldResumeUnconfirmed);
}


export async function reconcileManagedRuntimeConflicts(home:string,scope?:RuntimeSelector|((value:ManagedRuntime)=>boolean),options:{probeAll?:boolean;dryRun?:boolean;validate?:()=>void}={}):Promise<{records:RuntimeRecord[];states:Map<string,ProcessState>;exits:string[]}>{
  const select=typeof scope==='function'?scope:scope?(value:ManagedRuntime)=>matchesSelector(value,scope):()=>true;
  const records=managedRuntimes(home).filter(({value})=>select(value));
  const pending=records.filter(({value})=>!value.nativeExited);
  const counts=new Map<string,number>();
  const keys=({value}:RuntimeRecord)=>['endpoint:'+value.endpoint,...(value.peerId?['peer:'+value.peerId]:[])];
  if(!scope&&!options.probeAll)for(const record of pending)for(const key of keys(record))counts.set(key,(counts.get(key)??0)+1);
  const candidates=options.probeAll?pending:scope?pending.length>1?pending:[]:pending.filter(record=>keys(record).some(key=>counts.get(key)!>1));
  const states=new Map<string,ProcessState>(records.filter(({value})=>value.nativeExited).map(({value})=>[value.id,'dead']));
  const exits:string[]=[];
  if(!candidates.length)return{records,states,exits};
  const proofs=ownedProcesses(home).records;
  const nativeIdentities=new Map<string,Promise<ProcessState>>();
  const probe=(identity:OwnedIdentity)=>{
    const key=identity.pid+':'+identity.startedAt,prior=nativeIdentities.get(key);
    if(prior)return prior;
    const checked=probeProcesses([{pid:identity.pid,procStart:identity.startedAt}]).then(([state])=>state!);
    nativeIdentities.set(key,checked);return checked;
  };
  const associated=(runtime:ManagedRuntime,proofs:OwnedProcessRecord[])=>proofs.filter(record=>matchesRuntime(record,runtime));
  await Promise.all(candidates.map(async({value:runtime})=>{
    const owned=associated(runtime,proofs);
    const native=recordedNativeState(runtime,owned,probe);
    let state:ProcessState='unknown';
    if(native)state=await native;
    else{

      const containers=owned.filter(record=>record.windowsJob||record.posixGroup);
      if(containers.length&&containers.every(ownedContainerComplete))state='dead';
      else if(runtime.posixLaunchOwner&&!runtime.pid&&!runtime.wrapperPid&&!owned.length&&await probe(runtime.posixLaunchOwner)==='dead')state='dead';
      else if(runtime.launchSettled&&!runtime.pid&&!owned.length){
        const wrapper=runtime.wrapperPid&&runtime.wrapperProcStart?{pid:runtime.wrapperPid,startedAt:runtime.wrapperProcStart}:undefined;
        if(!runtime.wrapperPid||wrapper&&await probe(wrapper)==='dead')state='dead';
      }
    }
    states.set(runtime.id,state);
  }));
  const current=managedRuntimes(home).filter(({value})=>select(value));
  if(scope&&JSON.stringify(current)!==JSON.stringify(records))throw new BridgeError('runtime_changed','核验期间托管运行时记录已改变，请重试。');
  const checked=new Map(candidates.map(record=>[record.file,record]));
  const latestProofs=ownedProcesses(home).records;
  options.validate?.();
  for(const record of current){
    const {value:runtime}=record,snapshot=checked.get(record.file);
    if(!snapshot||states.get(runtime.id)==='unknown')continue;
    if(JSON.stringify(snapshot)!==JSON.stringify(record)||JSON.stringify(associated(runtime,proofs))!==JSON.stringify(associated(runtime,latestProofs))){
      if(scope)throw new BridgeError('runtime_changed','核验期间托管运行时归属已改变，请重试。');
      states.delete(runtime.id);continue;
    }
    if(states.get(runtime.id)!=='dead')continue;
    if(!['starting','ready','failed'].includes(runtime.state)){states.set(runtime.id,'unknown');continue;}
    exits.push(runtime.id);
    if(options.dryRun)continue;
    runtime.launchReady=snapshot.value.launchReady;
    runtime.state='failed';runtime.nativeExited=true;
    writeExistingRuntime(record);
  }
  return{records:current,states,exits};
}
async function abandonedPosixLaunch(home:string,runtime:ManagedRuntime,deadline?:number):Promise<boolean>{
  const owner=runtime.posixLaunchOwner;
  if(!owner||await ownedProcessState(owner,{deadline})!=='dead')return false;

  const current=runtimeFor(home,{id:runtime.id})?.value;
  return current?.posixLaunchOwner?.pid===owner.pid&&current.posixLaunchOwner.startedAt===owner.startedAt;
}
export async function managedRuntimeState(home:string,runtime:ManagedRuntime,records?:OwnedProcessRecord[],deadline?:number):Promise<ProcessState>{
  const proof=records??ownedProcesses(home).records,identities=new Map<string,{identity:{pid:number;startedAt:string};record?:OwnedProcessRecord}>();
  if(runtimePredatesBoot(runtime,proof))return'dead';
  let containerProof=false;
  for(const [pid,startedAt] of [[runtime.pid,runtime.procStart],[runtime.wrapperPid,runtime.wrapperProcStart]] as const)if(pid&&startedAt)identities.set(pid+':'+startedAt,{identity:{pid,startedAt}});
  for(const record of proof)if(matchesRuntime(record,runtime)){
    if(record.windowsJob||record.posixGroup)containerProof=true;
    const key=record.identity.pid+':'+record.identity.startedAt,previous=identities.get(key)?.record;
    if(!previous?.windowsJob&&!previous?.posixGroup)identities.set(key,{identity:record.identity,record});
  }
  const states=await Promise.all([...identities.values()].map(value=>value.record?ownedRecordState(value.record,{deadline}):ownedProcessState(value.identity,{deadline})));
  if(states.includes('alive'))return'alive';
  if(states.includes('unknown'))return'unknown';
  if(await abandonedPosixLaunch(home,runtime,deadline))return'dead';
  if(!runtime.pid&&!runtime.launchSettled&&!containerProof)return'unknown';
  return identities.size||runtime.launchSettled?'dead':'unknown';
}


export async function managedRuntimeNativeState(home:string,runtime:ManagedRuntime,knownNativeState?:ProcessState):Promise<ProcessState>{
  if(runtime.nativeExited||runtimePredatesBoot(runtime))return'dead';
  if(runtime.pid&&runtime.procStart&&(process.platform!=='linux'||runtime.bootId))return recordedNativeState(runtime,[],ownedProcessState,knownNativeState)!;
  const records=ownedProcesses(home).records.filter(record=>matchesRuntime(record,runtime));

  return recordedNativeState(runtime,records,ownedProcessState,knownNativeState)??managedRuntimeState(home,runtime,records);
}

