import {lstat,opendir,realpath} from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import type {AgyTranscriptRoot} from '../../hosts/agy/contracts.js';
import {samePinnedDirectory} from '../../hosts/agy/hook-bundle.js';
import {agyHolderExited} from '../../hosts/agy/holder-process-record.js';
import {AgyRuntimeRecords,decodeTranscriptRoot,type AgyRuntimeRecord} from '../../hosts/agy/runtime-record.js';
import {ownedProcessState} from '../../process/process-stop.js';
import {sameDirectory} from '../../shared/files.js';
import {formationActivationKey} from '../../storage/settings.js';
import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {pendingAgyEffects} from '../recovery/agy-resume.js';
import {agyStatusKey} from './agy-receipt.js';
import type {StoredAgyRoomStatus} from './agy-runtime.js';


export type AgyResumeRejection=Pick<AgyRuntimeRecord,'sessionId'|'generation'|'process'|'transcriptRoot'>;

function source(store:Store,peer:Peer){
  const {id,sessionId}=peer;
  if(peer.host!=='agy'||peer.owner!=='nxbridge'||!sessionId||!/^[a-zA-Z0-9_-]+$/.test(sessionId))return;
  const status=store.setting<StoredAgyRoomStatus>(agyStatusKey(id)),failure=status?.turnFailure;
  if(!status||status.memberId!==id||status.state!=='offline'&&status.state!=='held'||status.rearmRequest||
    status.openingGeneration||status.preparingGeneration||status.receivedSid||
    failure?.phase!=='open'||failure.partial!==false||!Number.isFinite(failure.at)||status.code!==failure.code||
    failure.code!=='agy_open_unverified'&&failure.code!=='agy_session_not_found_after_reconfig')return;
  const rejected=failure.resumeRejection;
  if(rejected!==undefined&&rejected?.sessionId!==sessionId)return;
  const current=store.getPeer(id),seat=store.cooperationFor(id);
  if(current?.host!=='agy'||current.owner!=='nxbridge'||current.sessionId!==sessionId||current.cwd!==peer.cwd||
    current.state!=='offline'&&current.state!=='unknown'||current.enabled===false||
    seat?.kind!=='room'||!seat.membershipId||seat.membershipId!==status.membershipId||
    store.bindings.current(id)||store.rawSetting('takeover:'+id)||store.rawSetting('agyForegroundResume:'+id)||
    store.rawSetting(formationActivationKey(id))||store.peersForSession('agy',sessionId).some(other=>other.id!==id))return;
  const endpoints=store.endpoints(id);
  if(store.faults.hasPrefix('record:endpoint:'+id+':')||endpoints.some(ep=>ep.active))return;

  const latest=endpoints.sort((a,b)=>b.seenAt-a.seenAt)[0];
  if(!rejected&&(!latest||latest.seenAt===endpoints[1]?.seenAt))return;
  if(latest&&(latest.mode!=='agy-acp'||latest.pendingContext||!Number.isFinite(latest.seenAt)||latest.seenAt>failure.at||
    latest.runtimeId&&latest.runtimeId!==latest.epoch||latest.managedSessionId&&latest.managedSessionId!==sessionId||
    latest.modelObservation&&latest.modelObservation.sessionId!==sessionId||
    rejected&&latest.epoch!==rejected.generation))return;
  const scope={roomId:seat.id,memberId:id,membershipId:seat.membershipId};
  const key=JSON.stringify([scope,sessionId,current.cwd,failure.code,failure.at,rejected,
    latest?.epoch,latest?.pid,latest?.procStart,latest?.seenAt,latest?.configHome,latest?.deliveryRevision]);
  return{key,code:failure.code,scope,sessionId,latest,rejected,at:latest?.seenAt??failure.at};
}


export function agyHistoryFailure(store:Store,peer:Peer){
  try{
    const clue=source(store,peer);
    return clue&&{key:clue.key,code:clue.code};
  }catch{return;}
}

export function agyHistoryCandidate(store:Store,peer:Peer):string|undefined{
  return agyHistoryFailure(store,peer)?.key;
}


async function stores(root:AgyTranscriptRoot,at:number){
  const {rawRoot,realRoot}=root;
  if(!path.isAbsolute(rawRoot)||!path.isAbsolute(realRoot)||!root.ino||root.dev===undefined||
    path.relative(realRoot,await realpath(rawRoot)))return;
  const home=await lstat(realRoot,{bigint:true});
  if(!home.isDirectory()||!samePinnedDirectory(root,home))return;
  const result=[];
  for(const name of ['brain','conversations']){
    const directory=path.join(realRoot,name),info=await lstat(directory,{bigint:true});
    if(!info.isDirectory()||!info.ino||info.birthtimeMs>at||path.relative(directory,await realpath(directory)))return;
    result.push({directory,dev:info.dev,ino:info.ino,birth:info.birthtimeNs,mtime:info.mtimeNs,ctime:info.ctimeNs});
  }
  return result;
}


export async function verifyAgyHistoryMissing(store:Store,home:string,peer:Peer,key:string):Promise<boolean>{
  try{
    const clue=source(store,peer);
    if(!clue||clue.key!==key)return false;
    const {scope,latest,rejected,sessionId,at}=clue;
    const records=new AgyRuntimeRecords(home),record=records.get(scope);
    if(!record||record.ownerMode==='foreground'||record.phase!=='closed'||record.sessionId!==sessionId||
      record.startFence||record.closeUnverified||record.retryDue||!sameDirectory(record.cwd,peer.cwd)||
      typeof record.process?.startedAt!=='string'||!record.process.startedAt||latest&&(latest.epoch!==record.generation||
        latest.pid!==record.process.pid||latest.procStart!==record.process.startedAt)||
      rejected&&(rejected.generation!==record.generation||!isDeepStrictEqual(rejected.process,record.process)||
        !isDeepStrictEqual(rejected.transcriptRoot,record.transcriptRoot)))return false;
    const root=decodeTranscriptRoot(record.transcriptRoot);
    if(!root||latest?.configHome&&path.relative(root.realRoot,await realpath(latest.configHome))||
      pendingAgyEffects(store,scope)||await ownedProcessState(record.process)!=='dead'||
      !await agyHolderExited(home,record.generation))return false;
    const before=await stores(root,at);
    if(!before)return false;

    const sid=sessionId.toLowerCase();
    for(const {directory} of before){
      for await(const entry of await opendir(directory,{bufferSize:256}))if(entry.name.toLowerCase().includes(sid))return false;
    }
    return isDeepStrictEqual(before,await stores(root,at))&&isDeepStrictEqual(record,records.get(scope))&&
      !pendingAgyEffects(store,scope)&&agyHistoryCandidate(store,peer)===key;
  }catch{return false;}
}
