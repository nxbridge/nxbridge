import {embeddedSource} from "../../shared/embedded-source.js";
import { randomUUID } from 'node:crypto';
import { spawn, type SpawnOptions } from 'node:child_process';
import { once } from 'node:events';
import type { HostLaunch } from '../../hosts/host-launch.js';
import type { Store } from '../../storage/store.js';
import type { Peer } from '../../types.js';
import { containerCompletionFile, ownedProcesses, recordOwnedProcess, rememberOwnedChild, rememberOwnedDescendants, releaseOwnedProcess, releaseRecordedProcesses, type OwnedProcessRecord } from '../../process/owned-processes.js';
import { saveNativeOwnership } from '../../process/owned-native.js';
import { processIdentity } from '../../process/process.js';
import { stopOwnedProcess } from '../../process/process-stop.js';
import { assignGatedWindowsJob, stopWindowsJob } from '../../process/windows/windows-hook-identity.js';

const windowsHostGate=                                 embeddedSource("javascript", `
const {spawn}=require('node:child_process');
process.once('message',({command,args})=>{
  process.disconnect();
  const child=spawn(command,args,{stdio:[0,1,2],windowsHide:true,detached:true});
  child.once('error',error=>{console.error(error.message);process.exitCode=1;});
  child.once('exit',code=>{process.exitCode=code??1;});
});
`);

export async function startNativeTestHost(launch:Pick<HostLaunch,'executable'|'configHome'|'cwd'|'env'>,args:string[],
  {home,launchId=randomUUID(),stdio='ignore'}:{home:string;launchId?:string;stdio?:SpawnOptions['stdio']}){
  const {executable,configHome,cwd,env}=launch,argv=[...executable.prefix,...args];
  if(process.platform!=='win32'){
    const child=spawn(executable.command,argv,{cwd,env,stdio,windowsHide:true});
    const record=await rememberOwnedChild(home,child,'codex-runtime',{configHome},launchId);
    return{child,record};
  }
                                                                              
  const pipes=Array.isArray(stdio)?stdio:[stdio,stdio,stdio];
  const child=spawn(process.execPath,['-e',windowsHostGate],{cwd,env,stdio:[...pipes,'ipc'],windowsHide:true,detached:true});
  let assigned:{identity:Awaited<ReturnType<typeof processIdentity>>;job:Awaited<ReturnType<typeof assignGatedWindowsJob>>}|undefined;
  let record:OwnedProcessRecord|undefined;
  try{
    await once(child,'spawn');
    const identity=await processIdentity(child.pid!),parent=await processIdentity(process.pid);
    const job=await assignGatedWindowsJob(identity,containerCompletionFile(home));assigned={identity,job};
    record=await recordOwnedProcess(home,{role:'codex-runtime',identity,parent,configHome,proof:{kind:'spawn',launchId},windowsJob:job.name,windowsHolder:job.holder,completionFile:job.completionFile});
    await new Promise<void>((resolve,reject)=>child.send({command:executable.command,args:argv},error=>error?reject(error):resolve()));
    return{child,record};
  }catch(error){
    try{
      if(record)await releaseOwnedProcess(record);
      else if(assigned){await stopWindowsJob(assigned.job.name,assigned.identity);await stopOwnedProcess(assigned.job.holder);}
      else child.kill();
    }catch(cleanup){throw new AggregateError([error,cleanup],'原生测试宿主启动和回收均未完成');}
    throw error;
  }
}

                                         
export async function releaseNativeTestLaunches(home:string,include:(record:OwnedProcessRecord)=>boolean=record=>record.role==='codex-runtime'):Promise<string[]>{
  const roots=ownedProcesses(home).records.filter(include),launches=new Set(roots.flatMap(record=>record.proof.launchId?[record.proof.launchId]:[]));
  for(const record of roots)if(record.proof.launchId)await rememberOwnedDescendants(home,record.identity,record.proof.launchId);
  return releaseRecordedProcesses(home,record=>include(record)||!!record.proof.launchId&&launches.has(record.proof.launchId));
}

                                         
export function recordFixtureLaunch(store:Store,home:string,peer:Peer):void{
  const configHome=store.endpoints(peer.id).find(endpoint=>endpoint.configHome)?.configHome??home;
  if(peer.host==='claude')saveNativeOwnership({version:1,id:randomUUID(),home,peerId:peer.id,configHome,phase:'bound',sessionId:peer.sessionId!,createdAt:Date.now()});
  else store.setSetting('managedLaunchProof:'+peer.id,{sessionId:peer.sessionId,runtimeId:randomUUID(),configHome});
}
