import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readdirSync, unlinkSync } from 'node:fs';
import {atomicJson,readJson} from '../shared/files.js';
import {readJsonAfterWrite} from '../shared/file-observation.js';
import { claudeBackgroundHost, matchesProcess, processAncestors, processIdentity, type ProcessIdentity } from './process.js';
import { ownedProcessState } from './process-stop.js';
import { currentLinuxBootId, ownedProcesses, ownedRecordMatchesGeneration, predatesLinuxBoot, prepareProcessRegistry, processRegistryDirectory, recordOwnedProcess } from './owned-processes.js';
import {BridgeError,describeError} from '../shared/errors.js';
import {type Peer} from '../types.js';
import type {SessionRecord} from '../hosts/claude/claude-inbox.js';
import {CLAUDE_LAUNCH_DIAGNOSTICS} from '../shared/claude-launch-text.js';
import {stateDirectory} from '../storage/state-directory.js';
import { sameHostImage } from '../hosts/host-launch.js';
import { hostControlResult } from '../shared/host-control-error.js';
import {remainingTime} from '../shared/time-budget.js';

interface NativeStopReceipt {
  launchId:string;handle:string;sessionId:string;configHome:string;bootId?:string;
  native:{pid:number;startedAt:string};supervisor:{pid:number;startedAt:string};
}
export interface NativeOwnership {
  version:1;id:string;home:string;peerId:string;configHome:string;phase:'intent'|'bound'|'failed'|'unproven';createdAt:number;failure?:string;
  sessionId?:string;handle?:string;scope?:string;native?:{pid:number;startedAt:string};nativeImage?:string;supervisor?:{pid:number;startedAt:string};releasedToUser?:boolean;
  executable?:string;profileId?:string;hostVersion?:string;bootId?:string;stopReceipt?:NativeStopReceipt;
}
export const NATIVE_RESUME_HANDBACK='resume-handback:';
export const isNativeResumeObservation=(value:NativeOwnership|undefined):boolean=>
  value?.phase==='unproven'||value?.phase==='failed'&&value.failure?.startsWith(NATIVE_RESUME_HANDBACK)===true;
export async function nativeSupervisorAvailable(configHome:string):Promise<boolean>{
  return !!await nativeSupervisorIdentity(configHome);
}
export function nativeSupervisorIdentity(configHome:string,deadline=performance.now()+250):Promise<ProcessIdentity|undefined>{
  return readNativeSupervisorIdentity(configHome,deadline,false);
}

export function verifyNativeSupervisorIdentity(configHome:string,deadline=performance.now()+250,processDeadline?:number,readProcess=processIdentity):Promise<ProcessIdentity|undefined>{
  return readNativeSupervisorIdentity(configHome,deadline,true,processDeadline,readProcess);
}
type SupervisorRegistration={supervisorPid?:number;supervisorProcStart?:string;pid?:number;procStart?:string};
const supervisorFile=(configHome:string)=>path.join(configHome,'daemon.status.json');

export function assertNativeSupervisorRegistration(configHome:string,expected:ProcessIdentity):void{
  const changed=()=>new BridgeError('claude_native_retirement_waiting','Claude 原生管理器的登记已变化，已保留启动归属。');
  let value:SupervisorRegistration;
  try{value=readJson<SupervisorRegistration>(supervisorFile(configHome));}catch{throw changed();}
  if(!value||typeof value!=='object')throw changed();
  const dedicated='supervisorPid' in value||'supervisorProcStart' in value;
  const pid=dedicated?value.supervisorPid:value.pid,procStart=dedicated?value.supervisorProcStart:value.procStart;
  if(pid!==expected.pid||!procStart||!matchesProcess({procStart},expected))throw changed();
}
async function readNativeSupervisorIdentity(configHome:string,deadline:number,requireAbsenceProof:boolean,processDeadline?:number,readProcess=processIdentity):Promise<ProcessIdentity|undefined>{
  const filename=supervisorFile(configHome);
  const unverified=()=>new BridgeError('claude_session_unverified','Claude 原生管理器登记暂时无法核验，保留当前后台。');
  const checkBudget=()=>{if(processDeadline!==undefined&&performance.now()>=processDeadline)throw unverified();};
  let value:SupervisorRegistration;
  checkBudget();
  try{value=await readJsonAfterWrite(filename,deadline);}catch(error){checkBudget();if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw unverified();}
  checkBudget();
  if(!value||typeof value!=='object')throw unverified();
  const supervisorFields='supervisorPid' in value||'supervisorProcStart' in value;
  const pid=requireAbsenceProof&&supervisorFields?value.supervisorPid:value.supervisorPid??value.pid;
  const generation=requireAbsenceProof&&supervisorFields?value.supervisorProcStart:value.supervisorProcStart??value.procStart;

  if(requireAbsenceProof){
    const validGeneration=typeof generation==='string'&&(process.platform==='darwin'?
      /^[A-Z][a-z]{2} [A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(generation)&&Number.isFinite(Date.parse(generation+' UTC')):
      /^\d+$/.test(generation));
    if(typeof pid!=='number'||!Number.isSafeInteger(pid)||pid<=0||!validGeneration)throw unverified();
  }
  if(!pid||!generation)return;
  try{
    const identity=await readProcess(pid,{deadline:processDeadline});
    checkBudget();
    if(requireAbsenceProof){
      if(['Z','X'].includes(identity.state??''))return;
      if(!identity.procStart&&!identity.procStartFt)throw unverified();
    }
    return matchesProcess({procStart:generation},identity)?identity:undefined;
  }catch(error){checkBudget();if((error as BridgeError).code==='process_missing')return;throw requireAbsenceProof?unverified():error;}
}
const file=(home:string,peerId:string)=>path.join(processRegistryDirectory(home),'native-'+peerId+'.json');
export function nativeOwnership(home:string,peerId:string,options:{includePreviousBoot?:boolean}={}):NativeOwnership|undefined{
  let value:NativeOwnership;
  try{value=readJson<NativeOwnership>(file(home,peerId));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}

  if(value.version!==1)throw new BridgeError('process_record_invalid','原生后台归属记录来自其他版本，未停止。');
  return options.includePreviousBoot||!predatesLinuxBoot(value.bootId)?value:undefined;
}
export function saveNativeOwnership(value:NativeOwnership):void{

  const filename=file(value.home,value.peerId);stateDirectory(path.dirname(filename),0o700);atomicJson(filename,value);
}
export function nativeOwnershipForSession(home:string,sessionId:string):NativeOwnership|undefined{
  const matches=nativeOwnershipRecords(home).filter(value=>value.sessionId===sessionId);
  if(matches.length>1)throw new BridgeError('ambiguous_background','同一原生会话存在多份启动归属，未停止。');return matches[0];
}
const readFailures=new Map<string,string>();
export function nativeOwnershipRecords(home:string,onInvalid?:(peerId:string,note:string)=>void,options:{includePreviousBoot?:boolean}={}):NativeOwnership[]{
  const directory=processRegistryDirectory(home);let names:string[];
  try{names=readdirSync(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}
  return names.filter(name=>/^native-[a-f0-9-]{36}\.json$/.test(name)).flatMap(name=>{
    const peerId=name.slice(7,-5),filename=path.join(directory,name);
    try{const value=nativeOwnership(home,peerId,options);readFailures.delete(filename);return value?[value]:[];}
    catch(error){
      const note='原生后台归属无法读取，保留原文件，未授权停止 '+filename+'：'+describeError(error);
      if(onInvalid)onInvalid(peerId,note);
      else if(readFailures.get(filename)!==note){readFailures.set(filename,note);try{process.stderr.write(note+'\n');}catch{                    }}
      return[];
    }
  });
}
export async function beginNativeLaunch(home:string,peer:Peer,configHome:string):Promise<NativeOwnership>{
  await prepareProcessRegistry(home);
  const value:NativeOwnership={version:1,id:randomUUID(),home:path.resolve(home),peerId:peer.id,configHome,phase:'intent',createdAt:Date.now(),bootId:currentLinuxBootId(),...(peer.sessionId?{sessionId:peer.sessionId}:{}),...(process.env.NXBRIDGE_TEST_SCOPE?{scope:process.env.NXBRIDGE_TEST_SCOPE}:{})};saveNativeOwnership(value);return value;
}
const nativeHandlePattern=/^\s*backgrounded\s*·\s*([a-f0-9-]{8,36})(?=\s*(?:·|\(|$))/i;
function nativeLaunchHandles(output:string):string[]{

  return [...new Set(output.split(/\r?\n/).flatMap(line=>{
    const match=nativeHandlePattern.exec(line);return match?[match[1]!]:[];
  }))];
}
export function nativeLaunchHandle(output:string):string{
  const handles=nativeLaunchHandles(output);
  if(handles.length!==1){
    const {zh,en}=CLAUDE_LAUNCH_DIAGNOSTICS.missingHandle;
    throw Object.assign(new BridgeError('claude_launch_unverified',zh),{model_message:en,user_text:zh});
  }
  return handles[0]!;
}

export function failNativeLaunch(intent:NativeOwnership,error:unknown,neverSpawned=false):boolean{
  const value=hostControlResult(error);
  if(predatesLinuxBoot(intent.bootId)||nativeOwnership(intent.home,intent.peerId)?.id!==intent.id)return false;
  const handles=nativeLaunchHandles(value?.stdout??'');
  if(handles.length){if(handles.length===1)saveNativeOwnership({...intent,handle:handles[0]});return false;}
  if(!neverSpawned&&(!value||typeof value.code!=='number'||value.code===0||value.signal||value.killed))return false;
  saveNativeOwnership({...intent,phase:'failed',failure:String(error).slice(0,1200)});return true;
}
type NativeSessionObserver=(record:SessionRecord,identity:ProcessIdentity)=>void;
export async function bindNativeLaunch(intent:NativeOwnership,agent:{id?:string;sessionId?:string;pid?:number;kind?:string},observe?:NativeSessionObserver,deadline=performance.now()+250):Promise<NativeOwnership>{
  if(agent.kind!=='background'||!intent.handle||!agent.id||!agent.sessionId||intent.handle!==agent.id||intent.sessionId&&intent.sessionId!==agent.sessionId)throw new BridgeError('claude_launch_unverified','Claude 后台会话列表与本次启动结果不符，未认领其他会话。');
  const current=nativeOwnership(intent.home,intent.peerId);if(predatesLinuxBoot(intent.bootId)||current?.id!==intent.id||current.releasedToUser)throw new BridgeError('process_record_changed','后台启动记录已经变化或已交给用户窗口。');
  const bound={...intent,phase:'bound' as const,handle:agent.id,sessionId:agent.sessionId};saveNativeOwnership(bound);
  return captureNativeProcess(bound,agent,observe,deadline);
}
export async function captureNativeProcess(binding:NativeOwnership,agent:{id?:string;sessionId?:string;pid?:number;kind?:string},observe?:NativeSessionObserver,deadline=performance.now()+250,guard?:()=>void,processDeadline?:number):Promise<NativeOwnership>{
  const initial=nativeOwnership(binding.home,binding.peerId);
  if(agent.kind!=='background'||binding.phase!=='bound'||binding.handle!==agent.id||binding.sessionId!==agent.sessionId||predatesLinuxBoot(binding.bootId)||binding.releasedToUser||initial?.id!==binding.id||initial.releasedToUser)throw new BridgeError('claude_launch_unverified','当前后台进程不是本次启动的，或已交给用户窗口；未认领或停止。');
  if(!agent.pid)return binding;
  const identity=await processIdentity(agent.pid,{deadline:processDeadline}),sessionFile=path.join(binding.configHome,'sessions',agent.pid+'.json');
  const readOfficial=async()=>{
    try{
      remainingTime(processDeadline,Infinity);
      const record=await readJsonAfterWrite<SessionRecord>(sessionFile,deadline,{missing:true});
      remainingTime(processDeadline,Infinity);return record;
    }
    catch{throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，原启动记录和进程已保留。');}
  };
  const official=await readOfficial();
  if(!official||typeof official.sessionId!=='string')throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，原启动记录和进程已保留。');
  if(!/^claude(?:\.exe)?$/i.test(identity.name)||official.sessionId!==binding.sessionId||!matchesProcess(official,identity))throw new BridgeError('claude_launch_unverified','Claude 会话登记与启动结果或进程代次不符。');
  const host=await claudeBackgroundHost(identity,undefined,processDeadline);
  const replaced=!!binding.native&&(binding.native.pid!==identity.pid||binding.native.startedAt!==identity.startedAt);
  const supervisor=!binding.supervisor||replaced?await readNativeSupervisorIdentity(binding.configHome,deadline,false,processDeadline):undefined;

  const ancestry=host&&supervisor?await processAncestors(host.pid,2,remainingTime(processDeadline,10000)):[];
  const linked=!!host&&!!supervisor&&ancestry[0]?.startedAt===host.startedAt&&ancestry[1]?.pid===supervisor.pid&&ancestry[1].startedAt===supervisor.startedAt;
  if(replaced){

    const ownedHost=host&&ownedProcesses(binding.home).records.some(value=>!value.releasedToUser&&value.proof.launchId===binding.id&&ownedRecordMatchesGeneration(value,host));
    const ownedSupervisor=linked&&/^claude(?:\.exe)?$/i.test(supervisor!.name)&&supervisor!.image&&identity.image&&sameHostImage(supervisor!.image,identity.image,'claude')&&(!binding.nativeImage||sameHostImage(binding.nativeImage,identity.image,'claude'));
    if(await ownedProcessState(binding.native!,{deadline:processDeadline})!=='dead'||!ownedHost&&!ownedSupervisor)throw new BridgeError('process_record_changed','同一 Claude 会话已换成未登记的新进程，未认领用户窗口。');
  }
  const captured=(candidate:ProcessIdentity)=>ownedProcesses(binding.home).records.some(value=>value.peerId===binding.peerId&&ownedRecordMatchesGeneration(value,candidate));
  const beforeCapture=nativeOwnership(binding.home,binding.peerId);
  if(beforeCapture?.id!==binding.id||beforeCapture.releasedToUser)throw new BridgeError('process_record_changed','后台归属在登记等待期间已改变，未认领后继或用户窗口。');
  remainingTime(processDeadline,Infinity);guard?.();
  const remember=(candidate:ProcessIdentity)=>recordOwnedProcess(binding.home,{role:'claude-native',identity:candidate,peerId:binding.peerId,sessionId:binding.sessionId,configHome:binding.configHome,handle:binding.handle,proof:{kind:'native-session',launchId:binding.id}});
  if(!captured(identity))await remember(identity);
  if(host&&!captured(host))await remember(host);

  const current=await readOfficial();
  if(!current||typeof current.sessionId!=='string')throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，原启动记录和进程已保留。');
  if(current.sessionId!==binding.sessionId||!matchesProcess(current,identity))throw new BridgeError('claude_launch_unverified','Claude 会话在归属核验期间已切换或换代。');
  const ownership=nativeOwnership(binding.home,binding.peerId);
  if(ownership?.id!==binding.id||ownership.releasedToUser)throw new BridgeError('process_record_changed','后台归属在核验期间已改变，未覆盖后继启动或用户接管记录。');
  remainingTime(processDeadline,Infinity);guard?.();
  const result={...binding,bootId:currentLinuxBootId(),...(linked?{supervisor:{pid:supervisor!.pid,startedAt:supervisor!.startedAt}}:{}),native:{pid:identity.pid,startedAt:identity.startedAt},nativeImage:identity.image,stopReceipt:ownership.stopReceipt};saveNativeOwnership(result);observe?.(current,identity);return result;
}
export function forgetNativeOwnership(value:NativeOwnership):void{
  if(nativeOwnership(value.home,value.peerId,{includePreviousBoot:true})?.id!==value.id)throw new BridgeError('process_record_changed','后台归属记录已经变化，保留新记录。');
  try{unlinkSync(file(value.home,value.peerId));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
}
