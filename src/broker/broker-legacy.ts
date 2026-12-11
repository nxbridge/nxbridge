import {execFile} from 'node:child_process';
import {lstatSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {ownsRuntime,runtimeManifest,runtimeProcessRecords,type RuntimeProcess} from '../install/runtime-install.js';
import {unixHistoricalSocketListener,unixSocketListener} from '../ipc/unix-socket.js';
import {ownedProcesses,ownedRecordPredatesBoot,type OwnedProcessRecord} from '../process/owned-processes.js';
import {ownedProcessState,stopOwnedProcess,type OwnedIdentity} from '../process/process-stop.js';
import {processAncestors,processArguments,type ProcessIdentity} from '../process/process.js';
import {psEnvironment} from '../process/posix/posix-process.js';
import {windowsBrokerPipeOwner} from '../process/windows/windows-hook-identity.js';
import {BridgeError} from '../shared/errors.js';
import {sameDirectory} from '../shared/files.js';
import {ipcAddress} from '../shared/local-paths.js';
import {remainingTime} from '../shared/time-budget.js';
import {brokerResourceHolders} from './broker-resource-holders.js';

type Candidate=OwnedIdentity&{runtime?:RuntimeProcess;releasedToUser?:true;resource?:true};
type ListenerProof='historical'|'current'|'none';
type BrokerEntry=OwnedIdentity&{entry:string;buildId:string};
export type VerifiedLegacyBroker=BrokerEntry&{receipt:string};
type Inspection={verified:VerifiedLegacyBroker[];unverified:{pid?:number;startedAt?:string;reason:string;record_file?:string}[]};
const execute=promisify(execFile);
const key=({pid,startedAt}:OwnedIdentity)=>pid+':'+startedAt;
const receipt=(target:OwnedIdentity,runtimes:ReturnType<typeof runtimeProcessRecords>['records'],owned:OwnedProcessRecord[])=>{
  const matches=({pid,startedAt}:OwnedIdentity)=>pid===target.pid&&startedAt===target.startedAt;
  const runtime=runtimes.filter(({record})=>matches({pid:record.pid,startedAt:record.generation})).map(value=>JSON.stringify(value));
  const registry=owned.filter(record=>matches(record.identity)).map(({id,home,role,releasedToUser,proof})=>JSON.stringify({id,home,role,releasedToUser,proof}));
  return JSON.stringify([runtime.sort(),registry.sort()]);
};
export const legacyBrokerView=({pid,startedAt,entry,buildId}:VerifiedLegacyBroker):BrokerEntry=>({pid,startedAt,entry,buildId});


export function brokerRuntimeInvocation(args:string[]):{entry:string;command:'service'|'service-launch'|'claude-worker'}|undefined{
  const offset=args[1]==='--no-warnings'?2:1,entry=args[offset],command=args[offset+1];
  if(!entry||!path.isAbsolute(entry))return;
  if((command==='service'||command==='service-launch')&&args.length===offset+2||
    command==='claude-worker'&&args.length===offset+3&&args[offset+2])return{entry,command};
}

async function ownsProcess(home:string,identity:ProcessIdentity,deadline:number,listener:ListenerProof):Promise<boolean>{
  const address=listener==='none'?undefined:ipcAddress(home);
  if(process.platform==='win32')return windowsBrokerPipeOwner(address,identity,deadline);
  const uid=process.geteuid?.();
  if(uid===undefined)return false;
  if(process.platform==='linux'){
    if(lstatSync('/proc/'+identity.pid).uid!==uid)return false;
  }else if(process.platform==='darwin'){
    const {stdout}=await execute('/bin/ps',['-o','uid=','-p',String(identity.pid)],{
      env:psEnvironment('darwin'),timeout:remainingTime(deadline,2000)
    });
    if(stdout.trim()!==String(uid))return false;
  }else return false;
  if(!address)return true;
  return listener==='historical'?unixHistoricalSocketListener(address,identity.pid):unixSocketListener(realpathSync.native(address),identity.pid);
}

async function inspect(home:string,candidate:Candidate,deadline:number,listener:ListenerProof='historical'):Promise<BrokerEntry|undefined>{
  const [identity]=await processAncestors(candidate.pid,1,remainingTime(deadline,2500));
  if(!identity||identity.startedAt!==candidate.startedAt||['Z','X'].includes(identity.state??''))return;
  if(candidate.releasedToUser)throw new BridgeError('process_owned_by_user','该进程已交给用户。');
  const invocation=brokerRuntimeInvocation(await processArguments(identity,remainingTime(deadline,2500)));
  if(candidate.resource&&invocation?.command!=='service')return;
  if(invocation?.command==='claude-worker'&&candidate.runtime?.role===undefined&&
    candidate.runtime&&sameDirectory(invocation.entry,candidate.runtime.entry))return;
  if(invocation?.command==='service-launch'&&!candidate.runtime&&path.basename(invocation.entry)==='nxbridge.mjs'&&
    ownsRuntime(home,path.dirname(invocation.entry)))return;
  const unverified=()=>new BridgeError('broker_legacy_unverified','无法核验旧协调器 '+candidate.pid+' 的安装入口或监听归属。');
  if(!invocation||invocation.command!=='service')throw unverified();
  const entry=invocation.entry,directory=path.dirname(entry),manifest=runtimeManifest(directory);
  if(!manifest||!ownsRuntime(home,directory)||path.basename(entry)!=='nxbridge.mjs'||!lstatSync(entry).isFile()||
    candidate.runtime&&(!sameDirectory(candidate.runtime.entry,entry)||candidate.runtime.buildId&&candidate.runtime.buildId!==manifest.buildId)||
    !await ownsProcess(home,identity,deadline,listener))throw unverified();
  const [current]=await processAncestors(candidate.pid,1,remainingTime(deadline,2500));
  if(!current||current.startedAt!==candidate.startedAt||['Z','X'].includes(current.state??''))return;
  if(current.image!==identity.image)throw unverified();
  return{pid:candidate.pid,startedAt:candidate.startedAt,entry,buildId:manifest.buildId};
}


export function brokerConstructionReceipt(home:string,target:OwnedIdentity):string|undefined{
  const {records,notes}=runtimeProcessRecords(home),owned=ownedProcesses(home);
  if(notes.length||owned.notes.length||owned.records.some(record=>key(record.identity)===key(target)&&record.releasedToUser))return;
  return receipt(target,records,owned.records);
}

export async function verifyBrokerConstruction(home:string,target:OwnedIdentity&{entry:string;buildId?:string},deadline:number):Promise<boolean>{
  const {records,notes}=runtimeProcessRecords(home);
  if(notes.length)return false;
  const runtime=records.find(({record})=>record.role==='broker'&&record.lockAware&&record.pid===target.pid&&record.generation===target.startedAt)?.record;
  const proof=await inspect(home,{...target,runtime},deadline,runtime?'none':'current').catch(error=>{
    if((error as NodeJS.ErrnoException).code==='ENOENT')return;
    throw error;
  });
  return !!proof&&sameDirectory(proof.entry,target.entry)&&(!target.buildId||proof.buildId===target.buildId);
}


export async function inspectLegacyBrokers(home:string,options:{
  exclude?:OwnedIdentity;deadline?:number;resources?:boolean;ledgerMustBeClosed?:boolean;
}={}):Promise<Inspection>{
  const deadline=options.deadline??performance.now()+45000,runtimes=runtimeProcessRecords(home),owned=ownedProcesses(home);
  const verified:Inspection['verified']=[],unverified:Inspection['unverified']=[...runtimes.recordIssues??[],...owned.recordIssues??[]].map(
    issue=>({reason:issue.reason,record_file:issue.file}));
  const candidates=new Map<string,Candidate>(),ignored=new Set<string>();
  if(options.exclude)ignored.add(key(options.exclude));
  for(const {record} of runtimes.records){
    const candidate={pid:record.pid,startedAt:record.generation,runtime:record};
    if(record.role==='claude-worker'||record.lockAware)ignored.add(key(candidate));
    else candidates.set(key(candidate),candidate);
  }
  for(const record of owned.records){
    if(ownedRecordPredatesBoot(record)||record.role==='claude-worker'){ignored.add(key(record.identity));continue;}
    if(record.role!=='broker')continue;
    if(record.releasedToUser){
      const id=key(record.identity);
      candidates.set(id,{...(candidates.get(id)??record.identity),releasedToUser:true});
      continue;
    }
    if(!candidates.has(key(record.identity)))candidates.set(key(record.identity),record.identity);
  }
  const verify=async(candidate:Candidate)=>{
    const {pid,startedAt}=candidate;
    try{const result=await inspect(home,candidate,deadline);if(result)verified.push({...result,receipt:receipt(result,runtimes.records,owned.records)});}
    catch(error){
      if((error as BridgeError).code==='process_missing'||(['ENOENT','ESRCH'].includes((error as NodeJS.ErrnoException).code??'')&&
        await ownedProcessState(candidate)==='dead'))return;
      unverified.push({pid,startedAt,reason:error instanceof BridgeError?error.code:'broker_legacy_unverified'});
    }
  };
  const targets=[...candidates.values()].filter(value=>!ignored.has(key(value)));
  for(let i=0;i<targets.length;i+=6)await Promise.all(targets.slice(i,i+6).map(verify));
  if(options.resources)try{
    const holders=await brokerResourceHolders(home,deadline);
    for(let i=0;i<holders.length;i+=6)await Promise.all(holders.slice(i,i+6).map(async holder=>{
      if(holder.pid===process.pid)return;
      try{
        const [process]=await processAncestors(holder.pid,1,remainingTime(deadline,2500));
        if(!process||holder.startedAt&&holder.startedAt!==process.startedAt) return;
        if(options.ledgerMustBeClosed){
          unverified.push({pid:process.pid,startedAt:process.startedAt,reason:'broker_resource_in_use'});
          return;
        }
        if(ignored.has(key(process))||candidates.has(key(process)))return;
        await verify({...process,resource:true});
      }catch(error){
        if((error as BridgeError).code==='process_missing')return;
        unverified.push({pid:holder.pid,startedAt:holder.startedAt,reason:'broker_resource_unverified'});
      }
    }));
  }catch{unverified.push({reason:'broker_resource_unverified'});}
  return{verified:verified.sort((a,b)=>a.pid-b.pid),unverified:unverified.sort((a,b)=>(a.pid??0)-(b.pid??0))};
}


export async function stopVerifiedLegacyBrokers(home:string,targets:VerifiedLegacyBroker[],guard:(target:VerifiedLegacyBroker)=>void,deadline:number,
  onStopped?:(target:VerifiedLegacyBroker)=>void):Promise<void>{
  for(let i=0;i<targets.length;i+=6){
    const settled=await Promise.allSettled(targets.slice(i,i+6).map(async target=>{
      const current=await inspect(home,target,deadline).catch(async error=>{
        if(await ownedProcessState(target)==='dead')return;
        throw error;
      });
      if(current&&(current.buildId!==target.buildId||!sameDirectory(current.entry,target.entry)))
        throw new BridgeError('broker_changed','旧协调器安装入口改变，未停止该进程。');
      if(current)await stopOwnedProcess(target,{force:true,deadline:Date.now()+remainingTime(deadline,5000),beforeSignal:()=>{
        const runtimes=runtimeProcessRecords(home),owned=ownedProcesses(home);
        if(runtimes.notes.length||owned.notes.length||receipt(target,runtimes.records,owned.records)!==target.receipt)
          throw new BridgeError('broker_legacy_unverified','旧协调器的登记或停止权限已改变。');
        guard(target);
      }});
      onStopped?.(target);
    }));
    const failed=settled.find(value=>value.status==='rejected');
    if(failed?.status==='rejected')throw failed.reason;
  }
}
