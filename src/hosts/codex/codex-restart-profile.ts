import { existsSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { managedMarker } from '../../install/installation.js';
import { currentLinuxBootId } from '../../process/owned-processes.js';
import { ownedProcessState } from '../../process/process-stop.js';
import { BridgeError } from '../../shared/errors.js';
import { atomicJson, readJson, sameDirectory } from '../../shared/files.js';
import { stateDirectory } from '../../storage/state-directory.js';
import {runtimeFor,type ManagedRuntime} from '../managed-runtimes.js';
import type {CodexRuntimeRoute} from './codex-lineage.js';
import { assertRestartProfileCurrent, planCodexResume, requireExactRestartProfile, verifyRestartProfileCurrent, type SessionProfile, type SessionProfileReadOptions } from './codex-session-profile.js';
import {acceptedTakeoverProfile,restartTakeoverEvidence} from './codex-takeover-permission.js';
import type {AcceptedTakeoverPermission,TakeoverPermissionEvidence} from '../takeover-permission.js';

interface RestartProfile {
  version:1;owner:string;peerId:string;configHome:string;sourceId:string;pid:number;procStart:string;bootId?:string;profile:SessionProfile;recycle?:true;
  stopSource?:{sourceId:string;pid:number;procStart:string;bootId?:string};
}
const file=(home:string,peerId:string)=>path.join(home,'run','codex-restart-'+createHash('sha256').update(peerId).digest('hex')+'.json');

function readRestartProfile(home:string,peerId:string):RestartProfile|undefined{
  try{
    const value=readJson<RestartProfile>(file(home,peerId));
    if(value.version!==1||value.owner!==managedMarker(home)||value.peerId!==peerId||!value.configHome||!value.sourceId
      ||!Number.isSafeInteger(value.pid)||value.pid<=0||!value.procStart||!value.profile?.verified||!value.profile.complete||(!value.profile.live&&!value.recycle))
      throw new BridgeError('restart_profile_unverified','自动重启的原会话配置记录无法核验，消息继续保留。');
    return value;
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return;
    throw error;
  }
}

type RestartSource={runtimeId?:string;pid?:number|null;procStart?:string|null;configHome?:string};
type RestartGeneration=Pick<RestartProfile,'sourceId'|'pid'|'procStart'|'bootId'>;
const latestStopSource=(profile:RestartProfile):RestartGeneration=>profile.stopSource??profile;
const sameSource=(saved:RestartGeneration,source:RestartSource)=>saved.sourceId===source.runtimeId&&saved.pid===source.pid&&saved.procStart===source.procStart;
function matchingRestartSource(home:string,peerId:string,sessionId:string,source:RestartSource):{profile:RestartProfile;source:RestartGeneration}|undefined{
  if(!source.runtimeId||!source.pid||!source.procStart)return;
  const previous=readRestartProfile(home,peerId);
  if(previous?.profile.sessionId!==sessionId||source.configHome&&!sameDirectory(previous.configHome,source.configHome))return;
  const known=[previous,...(previous.stopSource?[previous.stopSource]:[])].find(saved=>sameSource(saved,source));
  if(known)return{profile:previous,source:known};
}

export function codexRestartPending(home:string,peerId:string,sessionId:string):boolean{
  try{return readRestartProfile(home,peerId)?.profile.sessionId===sessionId;}catch{return existsSync(file(home,peerId));}
}
export function codexRestartSourceId(home:string,peerId:string,sessionId:string):string|undefined{
  const previous=readRestartProfile(home,peerId);return previous?.profile.sessionId===sessionId?previous.sourceId:undefined;
}
export function pendingCodexRestartSource(home:string,peerId:string,sessionId:string,source:RestartSource):boolean{
  const match=matchingRestartSource(home,peerId,sessionId,source);return !!match&&sameSource(latestStopSource(match.profile),source);
}


export async function intactCodexRestartSource(home:string,peerId:string,sessionId:string,source:CodexRuntimeRoute):Promise<boolean>{
  if(!source.runtimeId||!source.pid||!source.procStart)return false;
  const intact=()=>{
    const runtime=runtimeFor(home,{id:source.runtimeId,endpoint:source.address})?.value;
    return!!runtime&&runtime.owner===managedMarker(home)&&runtime.kind==='owned'&&runtime.state==='ready'&&runtime.peerId===peerId&&runtime.sessionId===sessionId
      &&runtime.pid===source.pid&&runtime.procStart===source.procStart&&!runtime.sessionVerification&&!readRestartProfile(home,peerId);
  };
  if(!intact()||await ownedProcessState({pid:source.pid,startedAt:source.procStart})!=='alive')return false;
  return intact();
}


export async function stoppedCodexRestartSource(home:string,peerId:string,sessionId:string,source:{runtimeId?:string;pid?:number|null;procStart?:string|null;configHome?:string}):Promise<boolean>{
  if(!source.runtimeId||!source.pid||!source.procStart)return false;
  const matches=()=>matchingRestartSource(home,peerId,sessionId,source);
  let previous:ReturnType<typeof matchingRestartSource>;try{previous=matches();}catch{return false;}
  if(!previous)return false;
  const boot=currentLinuxBootId(),dead=!!previous.source.bootId&&!!boot&&previous.source.bootId!==boot||await ownedProcessState({pid:source.pid,startedAt:source.procStart})==='dead';
  return dead&&!!matches();
}


export async function exitedRestartProfileSource(home:string,peerId:string,sessionId:string):Promise<{runtimeId:string;pid:number;procStart:string;configHome:string}|undefined>{
  const previous=readRestartProfile(home,peerId);if(previous?.profile.sessionId!==sessionId)return;
  const stopped=latestStopSource(previous),source={runtimeId:stopped.sourceId,pid:stopped.pid,procStart:stopped.procStart,configHome:previous.configHome};
  if(await stoppedCodexRestartSource(home,peerId,sessionId,source)&&pendingCodexRestartSource(home,peerId,sessionId,source))return source;
}

export function pendingRestartTakeoverEvidence(home:string,peerId:string,sessionId:string):TakeoverPermissionEvidence|undefined{
  const previous=readRestartProfile(home,peerId);
  if(previous?.profile.sessionId!==sessionId)return;
  const evidence=restartTakeoverEvidence(previous.profile);
  if(!evidence)throw new BridgeError('restart_profile_unverified','无法核验重启档案的权限引用。');
  return evidence;
}


export function prepareRestartProfile(home:string,runtime:ManagedRuntime,profile:SessionProfile,options:{recycle?:true;legacy?:true}={}):()=>void{
  if(options.recycle)planCodexResume(profile.sessionId,profile,profile.settings.cwd??'',{exact:true});
  else requireExactRestartProfile(profile);
  if(runtime.kind!=='owned'&&!(options.legacy&&runtime.kind==='legacy')||!runtime.peerId||!runtime.configHome||!runtime.pid||!runtime.procStart
    ||runtime.sessionId&&runtime.sessionId!==profile.sessionId)
    throw new BridgeError('restart_profile_unverified','无法精确保存原会话的实时权限及运行设置，未自动停止原进程。');
  const value:RestartProfile={version:1,owner:managedMarker(home),peerId:runtime.peerId,configHome:runtime.configHome,
    sourceId:runtime.id,pid:runtime.pid,procStart:runtime.procStart,bootId:runtime.bootId??currentLinuxBootId(),profile,...(options.recycle?{recycle:true as const}:{})};
  return()=>{
    const previous=readRestartProfile(home,value.peerId);
    let next=value;
    if(previous?.profile.sessionId===profile.sessionId&&!sameSource(previous,{runtimeId:runtime.id,pid:runtime.pid,procStart:runtime.procStart})){

      const latest=runtime.sessionVerification?undefined:runtimeFor(home,{id:runtime.id,endpoint:runtime.endpoint})?.value;
      const verification=runtime.sessionVerification??(latest?.kind===runtime.kind&&latest.owner===runtime.owner&&latest.peerId===runtime.peerId&&
        latest.sessionId===runtime.sessionId&&latest.pid===runtime.pid&&latest.procStart===runtime.procStart&&
        latest.configHome&&sameDirectory(latest.configHome,runtime.configHome!)?latest.sessionVerification:undefined);
      const bound=verification?.sessionId===profile.sessionId&&verification.restartSourceId===previous.sourceId;
      if(!sameDirectory(previous.configHome,value.configHome)||!bound&&!sameSource(latestStopSource(previous),{runtimeId:runtime.id,pid:runtime.pid,procStart:runtime.procStart}))
        throw new BridgeError('restart_profile_unverified','原会话上一次自动重启的配置尚未核验，未自动停止当前进程。');
      assertRestartProfileCurrent(bound?verification!.profile:previous.profile,profile,{exact:true});

      next={...previous,stopSource:{sourceId:runtime.id,pid:runtime.pid!,procStart:runtime.procStart!,bootId:value.bootId}};
    }
    const filename=file(home,value.peerId);stateDirectory(path.dirname(filename),0o700);atomicJson(filename,next);
  };
}

export async function pendingRestartVerification(home:string,peerId:string,sessionId:string,configHome:string,accepted?:AcceptedTakeoverPermission,options:SessionProfileReadOptions&{source?:RestartSource;readCurrent?:()=>Promise<SessionProfile|undefined>;exact?:true}={}):Promise<ManagedRuntime['sessionVerification']>{
  const previous=readRestartProfile(home,peerId);
  if(!previous||previous.profile.sessionId!==sessionId)return;
  if(!sameDirectory(previous.configHome,configHome))
    throw new BridgeError('original_home_changed','自动重启的配置记录属于原 Codex 配置目录，未在另一目录恢复。');
  const boot=currentLinuxBootId();
  const stopped=latestStopSource(previous),surviving=options.source&&sameSource(stopped,options.source);
  if(!surviving&&(!stopped.bootId||!boot||stopped.bootId===boot)&&await ownedProcessState({pid:stopped.pid,startedAt:stopped.procStart})!=='dead')
    throw new BridgeError('runtime_launch_unconfirmed','自动重启的原 Codex 进程尚未核验退出，未启动替代进程。');
  const profile=await acceptedTakeoverProfile(previous.profile,accepted);
  await verifyRestartProfileCurrent(profile,{...options,exact:options.exact??previous.recycle,current:await options.readCurrent?.()});
  return{sessionId,profile,restartSourceId:previous.sourceId};
}


export function completeRestartProfile(home:string,runtime:ManagedRuntime):void{
  const verification=runtime.sessionVerification;
  if(!runtime.peerId||!runtime.configHome||!verification?.restartSourceId)return;
  const previous=readRestartProfile(home,runtime.peerId);
  if(!previous||previous.sourceId!==verification.restartSourceId||previous.profile.sessionId!==verification.sessionId
    ||previous.sourceId===runtime.id||latestStopSource(previous).sourceId===runtime.id||!sameDirectory(previous.configHome,runtime.configHome))return;
  unlinkSync(file(home,runtime.peerId));
}
