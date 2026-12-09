import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import { processAncestors, processIdentity, codexIsManagedDaemon } from '../process/process.js';
import { cleanInstanceEnvironment, neutralEnvironment, configHomeFor } from '../process/environment.js';
import {BridgeError} from '../shared/errors.js';
import {type Host,type Peer,type Endpoint} from '../types.js';
import { acquireHostControl, hostControlFailure } from './host-control.js';
import { managedRuntimes, type ManagedRuntime } from './managed-runtimes.js';
import { relaunchHostImage } from './host-image.js';
import {profileVersionSupported} from './host-version.js';
import { commandDiagnostics } from '../shared/diagnostic-redaction.js';
import {HOST_METADATA} from '../shared/host-metadata.js';

const execute=promisify(execFile);
export interface LaunchProfile {id:string;host:Host;exe:string;version:string;configHome:string;cwd:string;env:Record<string,string>;sourceSession:string;sourcePid:number;sourceGeneration:string;capturedAt:number;dropped:string[];kind?:'daemon'|'managed';owned?:boolean}
export interface LaunchProfileSource {sessionId:string;kind:'captured'|'daemon'|'managed'|'owned'}
export interface LaunchProfileAffinity {executable?:string;profileId?:string;profileSource?:LaunchProfileSource}
export type LaunchProfileDecision='fallback'|'legacy_ambiguous';
export interface ProfileState {version:1;profiles:LaunchProfile[];observations?:LaunchProfile[];sourceObservations?:LaunchProfile[];preferred:Partial<Record<Host,string>>}
export interface LaunchCapture {host:Host;sessionId:string;nativePid:number;nativeGeneration:string;sourcePid:number;sourceGeneration:string;env:Record<string,string>;force?:boolean}
export const launchProfilesFile=(home:string)=>path.join(home,'launch-profiles.json');
export function profileState(home:string):ProfileState{return existsSync(launchProfilesFile(home))?readJson<ProfileState>(launchProfilesFile(home)):{version:1,profiles:[],preferred:{}};}
export function profileMetadata(profile:LaunchProfile){
  const {env,version,...metadata}=profile;

  return{...metadata,version:commandDiagnostics([],env).text(version),variableCount:Object.keys(env).length};
}
const sourceKind=(profile:LaunchProfile):LaunchProfileSource['kind']=>profile.kind??(profile.owned?'owned':'captured');
export function launchProfileSource(profile:LaunchProfile|undefined):LaunchProfileSource|undefined{
  return profile&&{sessionId:profile.sourceSession,kind:sourceKind(profile)};
}
export function sameLaunchProfileSource(first:LaunchProfileSource|undefined,second:LaunchProfileSource|undefined):boolean{
  return !!first&&!!second&&first.sessionId===second.sessionId&&first.kind===second.kind;
}

export function currentLaunchProfileSource(state:ProfileState,host:Host,source:LaunchProfileSource|undefined,configHome?:string):LaunchProfile|undefined{
  if(!source)return;
  let latest:LaunchProfile|undefined;
  for(const record of [...launchSourceObservations(state),...state.profiles])if(record.host===host&&record.sourceSession===source.sessionId&&sourceKind(record)===source.kind
    &&(!latest||record.capturedAt>latest.capturedAt)&&(!configHome||sameDirectory(record.configHome,configHome)))latest=record;
  return latest;
}
const sameObservationSession=(first:LaunchProfile,second:Pick<LaunchProfile,'host'|'sourceSession'>)=>first.host===second.host&&first.sourceSession===second.sourceSession;
const sameObservationGeneration=(first:LaunchProfile,second:Pick<LaunchProfile,'sourcePid'|'sourceGeneration'>)=>first.sourcePid===second.sourcePid&&first.sourceGeneration===second.sourceGeneration;


export function launchSourceObservations(state:ProfileState):LaunchProfile[]{
  const slots=new Map<string,LaunchProfile>();
  const generation=(record:LaunchProfile)=>JSON.stringify([record.host,record.sourceSession,record.sourcePid,record.sourceGeneration]);
  const owned=new Set<string>();
  for(const record of [...(state.sourceObservations??[]),...(state.observations??[])]){
    const key=JSON.stringify([record.host,record.sourceSession,sourceKind(record)]),previous=slots.get(key);
    if(!previous||record.capturedAt>=previous.capturedAt)slots.set(key,record);
    if(record.owned)owned.add(generation(record));
  }
  return [...slots.values()].filter(record=>sourceKind(record)!=='captured'||!owned.has(generation(record)));
}


export function latestLaunchObservations(state:ProfileState):LaunchProfile[]{
  const sessions=new Map<string,LaunchProfile>();
  for(const record of state.observations??[]){
    const key=JSON.stringify([record.host,record.sourceSession]);
    sessions.delete(key);sessions.set(key,record);
  }
  return [...sessions.values()];
}

function observeLaunch(state:ProfileState,record:LaunchProfile):void{
  const kind=sourceKind(record);
  state.sourceObservations=[...launchSourceObservations(state).filter(value=>{
    if(!sameObservationSession(value,record))return true;
    if(sourceKind(value)===kind)return false;

    return !(record.owned&&sourceKind(value)==='captured'&&sameObservationGeneration(value,record));
  }),record];
  state.observations=[...latestLaunchObservations(state).filter(value=>!sameObservationSession(value,record)),record];
  if(record.owned)state.profiles=state.profiles.filter(value=>!sameObservationSession(value,record)||!sameObservationGeneration(value,record));
}
export function setPreferredProfiles(home:string,preferred:ProfileState['preferred']):void{
  const state=profileState(home);if(JSON.stringify(state.preferred)===JSON.stringify(preferred))return;state.preferred=preferred;atomicJson(launchProfilesFile(home),state);
}
export function updateUserProfile(state:ProfileState,profile:LaunchProfile):void{
  const old=state.profiles.find(value=>value.host===profile.host&&sameDirectory(value.exe,profile.exe)&&sameDirectory(value.configHome,profile.configHome)&&sameDirectory(value.cwd,profile.cwd));
  if(old)profile.id=old.id;state.profiles=state.profiles.filter(value=>value.id!==profile.id);state.profiles.push(profile);
}
export function profileAvailability(profile:LaunchProfile){
  const executable=relaunchHostImage(profile.exe,profile.host);
  const reason=!existsSync(executable)?'exe_missing':!existsSync(profile.configHome)?'home_missing':!existsSync(profile.cwd)?'cwd_missing':undefined;
  const labels={exe_missing:'程序已不存在',home_missing:'配置目录已不存在',cwd_missing:'项目目录已不存在'};
  return{available:!reason,executable,...(executable!==profile.exe?{updatedFrom:profile.exe}:{}),...(reason?{reason,label:labels[reason]}:{})};
}
export function chooseUserProfile(home:string,host:Host,cwd:string,state=profileState(home)):{profile?:LaunchProfile;configHome?:string;notes:string[]}{
  const profiles=state.profiles.filter(value=>value.host===host).sort((a,b)=>b.capturedAt-a.capturedAt),session=state.preferred[host];
  const paired=session?profiles.find(value=>value.sourceSession===session):undefined;
  if(paired)return{profile:paired,notes:sameDirectory(paired.cwd,cwd)?[]:[`沿用当前配对窗口的启动环境（记录自 ${paired.cwd}）；新会话在 ${cwd} 中启动。`]};


  let profile=profiles.find(value=>sameDirectory(value.cwd,cwd))??profiles.find(value=>existsSync(value.cwd));
  if(!profile)return{configHome:profiles[0]?.configHome,notes:profiles.length?[`之前记录的 ${host} 启动方式都来自已不存在的项目目录，这次改用${process.platform==='win32'?'系统保存的环境变量和 PATH':'当前进程继承并过滤会话变量后的环境和 PATH'}启动。以后你在常用项目里正常打开 ${host} 时，会自动重新记录。`]:[]};
  const original=profile,availability=profileAvailability(profile);

  if(availability.available&&availability.updatedFrom)return{profile,notes:sameDirectory(profile.cwd,cwd)?[]:[`这个目录没有启动记录，沿用 ${profile.cwd} 的记录；新会话在 ${cwd} 中启动。`]};
  const candidates=[...profiles,...latestLaunchObservations(state).filter(value=>value.host===host&&!!value.kind)].filter(value=>sameDirectory(value.configHome,original.configHome)&&profileAvailability(value).available);
  if(!availability.available){
    profile=candidates.find(value=>sameDirectory(value.cwd,cwd))??candidates[0];
    if(!profile)return{configHome:original.configHome,notes:[`之前记录的 ${host} 程序都已不存在，这次改用${process.platform==='win32'?'系统保存的环境变量和 PATH':'当前进程继承并过滤会话变量后的环境和 PATH'}中的 ${host}，配置目录仍是 ${original.configHome}。以后你正常打开 ${host} 时，会自动记下新的程序位置。`]};
  }
  for(const candidate of candidates)if(profileVersionSupported(candidate.version,profile.version)&&!profileVersionSupported(profile.version,candidate.version))profile=candidate;
  return{profile,notes:[...(!availability.available?[`之前选用的 ${host} 记录已不可用（${availability.label}），改用同一配置目录下的另一份记录：${relaunchHostImage(profile.exe,host)}（记录自 ${profile.cwd}）。`]:[]),...(sameDirectory(profile.cwd,cwd)?[]:[`这个目录没有启动记录，沿用 ${profile.cwd} 的记录；新会话在 ${cwd} 中启动。`])]};
}

export async function captureUserLaunch(home:string,capture:LaunchCapture,peer:Peer,expectedPid?:number|null,dependencies:{ancestors?:typeof processAncestors;version?:(exe:string,env:NodeJS.ProcessEnv)=>Promise<string>;owned?:boolean}={}):Promise<{configHome:string;profile?:LaunchProfile;owned:boolean;cached?:boolean}>{
  const initial=profileState(home);
  const runtime=capture.host==='codex'?managedRuntimes(home).map(record=>record.value).find(value=>value.pid===capture.nativePid&&value.procStart===capture.nativeGeneration):undefined;
  const captured={host:capture.host,sourceSession:capture.sessionId,sourcePid:capture.nativePid,sourceGeneration:capture.nativeGeneration};
  const sources=launchSourceObservations(initial);
  const previous=sources.findLast(value=>sameObservationSession(value,captured)&&sameObservationGeneration(value,captured));
  const owned=!!previous?.owned||!!dependencies.owned||peer.owner==='nxbridge'||!!capture.env.NXBRIDGE_OWNED_LAUNCH||runtime?.pid===capture.nativePid&&runtime.procStart===capture.nativeGeneration;

  if(previous&&!capture.force&&(!expectedPid||expectedPid===capture.nativePid)&&!!previous.owned===owned)return{configHome:previous.configHome,owned,cached:true,profile:owned?undefined:initial.profiles.find(value=>value.sourceSession===capture.sessionId&&value.sourcePid===capture.nativePid&&value.sourceGeneration===capture.nativeGeneration)};
  const chain=await(dependencies.ancestors??processAncestors)(capture.sourcePid,16),nativeIndex=chain.findIndex(value=>value.pid===capture.nativePid&&value.startedAt===capture.nativeGeneration),source=chain[0],native=chain[nativeIndex];
  if(!source||source.startedAt!==capture.sourceGeneration||!native||!new RegExp('^'+capture.host+'(?:\\.exe)?$','i').test(native.name)||expectedPid&&expectedPid!==native.pid||chain.slice(0,nativeIndex).some(value=>/^(?:cmd|powershell|pwsh|bash|zsh|sh)(?:\.exe)?$/i.test(value.name)))throw new BridgeError('launch_capture_unverified','无法确认这份启动环境来自该窗口自身，未记录。');
  const homeVariable=HOST_METADATA[capture.host].homeVariable;
  const scopedHome=homeVariable?capture.env[homeVariable]:undefined;
  const configHome=scopedHome?path.resolve(peer.cwd,scopedHome):configHomeFor(capture.host,capture.env);
  const exe=native.launchImage??native.image;
  if(!exe||!path.isAbsolute(exe)||!existsSync(exe))throw new BridgeError('launch_image_missing','无法确认该窗口实际运行的程序路径，未记录启动环境。');
  const clean=cleanInstanceEnvironment(capture.env),existing=[...initial.profiles,...sources].find(value=>value.host===capture.host&&value.sourcePid===native.pid&&value.sourceGeneration===native.startedAt);
  const probeVersion=async()=>{const release=await acquireHostControl(exe!);try{return(await execute(exe!,['--version'],{env:clean.env,encoding:'utf8',windowsHide:true,timeout:10000})).stdout.trim();}catch(error){throw hostControlFailure(capture.host,['--version'],error,clean.env);}finally{release();}};
  const version=existing?.version??(dependencies.version?await dependencies.version(exe,clean.env):await probeVersion());
  const stable=owned&&runtime?.executable?runtime.executable:exe,kind=owned?(previous?.kind??(runtime?'managed':undefined)):undefined;

  const state=profileState(home);
  const known=launchSourceObservations(state);
  const knownSource=known.findLast(value=>sameObservationSession(value,captured)&&sameObservationGeneration(value,captured)&&value.owned);
  if(!owned&&knownSource)return{configHome:knownSource.configHome,owned:true,cached:true};
  const observed=kind&&known.findLast(value=>sameObservationSession(value,captured)&&value.kind===kind&&value.exe===stable&&sameDirectory(value.configHome,configHome));
  const priorId=owned?previous?.owned&&previous.kind===kind?previous.id:undefined:existing?.id;
  const value:LaunchProfile={id:observed?.id??priorId??randomUUID(),host:capture.host,exe:stable,version,configHome,cwd:peer.cwd,env:kind?{}:clean.env as Record<string,string>,sourceSession:peer.sessionId!,sourcePid:native.pid,sourceGeneration:native.startedAt,capturedAt:Date.now(),dropped:clean.report.dropped,...(kind?{kind}:{})};
  if(owned)state.profiles=state.profiles.filter(item=>item.host!==capture.host||item.sourceSession!==capture.sessionId);
  else updateUserProfile(state,value);
  observeLaunch(state,{...value,owned});
  atomicJson(launchProfilesFile(home),state);
  if(owned)return{configHome,owned:true};
  return{configHome,profile:value,owned:false};
}

export async function currentLaunchCapture(host:Host,sessionId:string,native:{pid:number;procStart:string}):Promise<LaunchCapture>{
  const source=await processIdentity(process.pid);
  return{host,sessionId,nativePid:native.pid,nativeGeneration:native.procStart,sourcePid:process.pid,sourceGeneration:source.startedAt,env:Object.fromEntries(Object.entries(process.env).filter((value):value is [string,string]=>typeof value[1]==='string'))};
}


export function recordManagedSessionLaunch(home:string,sessionId:string,cwd:string,runtime:ManagedRuntime):void{
  if(runtime.kind!=='owned'||runtime.state!=='ready'||!runtime.dedicated||!runtime.executable||!runtime.configHome||!runtime.pid||!runtime.procStart)return;
  const state=profileState(home),previous=launchSourceObservations(state).findLast(value=>value.host==='codex'&&value.sourceSession===sessionId&&value.kind==='managed');
  const stable=previous&&previous.exe===runtime.executable&&sameDirectory(previous.configHome,runtime.configHome)?previous:undefined;
  if(stable?.sourcePid===runtime.pid&&stable.sourceGeneration===runtime.procStart)return;
  const value:LaunchProfile={id:stable?.id??randomUUID(),host:'codex',kind:'managed',exe:runtime.executable,version:runtime.version??'版本未知',configHome:runtime.configHome,cwd,env:{},sourceSession:sessionId,sourcePid:runtime.pid,sourceGeneration:runtime.procStart,capturedAt:Date.now(),dropped:[]};
  observeLaunch(state,{...value,owned:true});atomicJson(launchProfilesFile(home),state);
}


export async function captureDaemonLaunch(home:string,peer:Pick<Peer,'sessionId'|'cwd'>,endpoint:Pick<Endpoint,'daemon'|'pid'|'procStart'|'configHome'>,dependencies:{identity?:typeof processIdentity;daemon?:typeof codexIsManagedDaemon;version?:(exe:string)=>Promise<string>}={}):Promise<LaunchProfile|undefined>{
  if(!peer.sessionId||!endpoint.daemon||!endpoint.pid||!endpoint.procStart||!endpoint.configHome)return;
  const state=profileState(home),sources=launchSourceObservations(state),previous=sources.find(value=>value.host==='codex'&&value.kind==='daemon'&&value.sourceSession===peer.sessionId&&value.sourcePid===endpoint.pid&&value.sourceGeneration===endpoint.procStart&&sameDirectory(value.configHome,endpoint.configHome!));
  if(previous)return previous;
  const identity=dependencies.identity??processIdentity,native=await identity(endpoint.pid);
  if(native.startedAt!==endpoint.procStart||!native.image||!await(dependencies.daemon??codexIsManagedDaemon)(native))throw new BridgeError('launch_capture_unverified','共享 daemon 的映像或进程代次无法核验，未记录。');
  const exe=relaunchHostImage(native.image,'codex'),existing=sources.find(value=>value.kind==='daemon'&&value.sourcePid===native.pid&&value.sourceGeneration===native.startedAt&&value.exe===exe);
  const version=existing?.version??await(dependencies.version??(async file=>{const release=await acquireHostControl(file);try{return(await execute(file,['--version'],{env:neutralEnvironment().env,windowsHide:true,timeout:8000})).stdout.trim();}finally{release();}}))(exe);
  if((await identity(endpoint.pid)).startedAt!==endpoint.procStart)throw new BridgeError('launch_capture_unverified','共享 daemon 在记录期间改变，未记录旧入口。');
  const value:LaunchProfile={id:randomUUID(),host:'codex',kind:'daemon',exe,version,configHome:endpoint.configHome,cwd:peer.cwd,env:{},sourceSession:peer.sessionId,sourcePid:native.pid,sourceGeneration:native.startedAt,capturedAt:Date.now(),dropped:[]};
  const current=profileState(home);observeLaunch(current,{...value,owned:true});atomicJson(launchProfilesFile(home),current);return value;
}
