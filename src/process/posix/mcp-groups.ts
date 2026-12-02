import {execFile} from 'node:child_process';
import {readFileSync,realpathSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {BridgeError,describeError} from '../../shared/errors.js';
import {delay} from '../../shared/time.js';
import type {OwnedIdentity} from '../process-stop.js';
import type {ProcessIdentity} from '../process.js';
import {parseProcProcess,parsePsProcess,PS_IDENTITY_FIELDS,psEnvironment} from './posix-process.js';

const execute=promisify(execFile),ended=(identity:ProcessIdentity)=>['Z','X'].includes(identity.state??'');
export interface GroupProcess extends ProcessIdentity {group:number;session:number}
type ProcessQuery=(command:string,args:string[],options:{encoding:'utf8';env?:NodeJS.ProcessEnv;timeout:number;maxBuffer:number})=>Promise<{stdout:string}>;
export interface McpGroupProof {native:ProcessIdentity;root:ProcessIdentity;group:number;session:number;members:ProcessIdentity[]}
export interface McpCleanupReceipt {
  root:{pid:number;procStart:string};group:number;session:number;signals:('SIGTERM'|'SIGKILL')[];
  outcome:'exited'|'stopped'|'leader_gone'|'unverified'|'survivors';
  survivors:{pid:number;procStart:string;image?:string}[];note?:string;
}
const key=(identity:OwnedIdentity)=>identity.pid+':'+identity.startedAt;
function blocked(identity:ProcessIdentity,detail:string):BridgeError{
  const image=identity.image?path.basename(identity.image):identity.name;
  return Object.assign(new BridgeError('runtime_workload_active',detail+'（PID '+identity.pid+'）。'),
    {restartBlocker:{pid:identity.pid,procStart:identity.startedAt,...(image?{image}:{})}});
}
const unavailable=(root:ProcessIdentity)=>blocked(root,'无法核验 MCP 独立进程组的归属，未停止原会话');
const ordered=(parent:ProcessIdentity,child:ProcessIdentity)=>/^\d+$/.test(parent.startedAt)&&/^\d+$/.test(child.startedAt)?
  BigInt(child.startedAt)>=BigInt(parent.startedAt):Date.parse(child.startedAt+' UTC')>=Date.parse(parent.startedAt+' UTC');

export async function readMcpIdentities(pids:readonly number[],query:ProcessQuery=execute,platform=process.platform):Promise<ProcessIdentity[]>{
  if(!pids.length)return[];
  if(platform==='linux')return pids.flatMap(pid=>{
    let source:string;
    try{source=readFileSync('/proc/'+pid+'/stat','utf8');}
    catch(error){if(['ENOENT','ESRCH'].includes((error as NodeJS.ErrnoException).code??''))return[];throw error;}
    let image:string|undefined;try{image=realpathSync('/proc/'+pid+'/exe');}catch{                          }
    const identity=parseProcProcess(pid,source,image);
    return ended(identity)?[]:[identity];
  });
  if(platform!=='darwin')return[];
  let stdout:string;
  try{({stdout}=await query('/bin/ps',['-ww','-p',[...new Set(pids)].join(','),'-o',PS_IDENTITY_FIELDS],{encoding:'utf8',env:psEnvironment('darwin'),timeout:3000,maxBuffer:1024*1024}));}
  catch(error){if((error as {code?:number;stdout?:string}).code===1&&!(error as {stdout?:string}).stdout?.trim())return[];throw error;}
  return stdout.split('\n').filter(line=>line.trim()).flatMap(line=>{
    const identity=parsePsProcess(line);if(!identity)throw Error('无法解析 MCP 进程身份');
    return ended(identity)?[]:[identity];
  });
}

                                                  
export async function readMcpProcesses(pids:readonly number[],query:ProcessQuery=execute,platform=process.platform):Promise<GroupProcess[]>{
  if(!pids.length)return[];
  const unique=[...new Set(pids)];
  if(platform==='linux')return unique.flatMap(pid=>{
    let source:string;
    try{source=readFileSync('/proc/'+pid+'/stat','utf8');}
    catch(error){if(['ENOENT','ESRCH'].includes((error as NodeJS.ErrnoException).code??''))return[];throw error;}
    let image:string|undefined;try{image=realpathSync('/proc/'+pid+'/exe');}catch{                          }
    const identity=parseProcProcess(pid,source,image),fields=source.slice(source.lastIndexOf(')')+2).trim().split(/\s+/),group=Number(fields[2]),session=Number(fields[3]);
    if(!Number.isSafeInteger(group)||group<=0||!Number.isSafeInteger(session)||session<=0)throw unavailable(identity);
    return ended(identity)?[]:[{...identity,group,session}];
  });
  if(platform!=='darwin')return[];
  const before=await readMcpIdentities(unique,query,platform);
  if(!before.length)return[];
                                                                         
  const script='function run(args){ObjC.bindFunction("getpgid",["int",["int"]]);ObjC.bindFunction("getsid",["int",["int"]]);return JSON.stringify(args.map(function(value){var pid=Number(value);return {pid:pid,group:$.getpgid(pid),session:$.getsid(pid)};}));}';
  const {stdout}=await query('/usr/bin/osascript',['-l','JavaScript','-e',script,'--',...before.map(identity=>String(identity.pid))],{encoding:'utf8',timeout:3000,maxBuffer:1024*1024});
  const metadata:unknown=JSON.parse(stdout);if(!Array.isArray(metadata))throw Error('无法读取 POSIX 进程组');
  const after=new Map((await readMcpIdentities(before.map(identity=>identity.pid),query,platform)).map(identity=>[identity.pid,identity]));
  return before.flatMap(identity=>{
    const current=after.get(identity.pid);if(!current)return[];
    if(current.startedAt!==identity.startedAt)throw unavailable(identity);
    const value=metadata.find(value=>value?.pid===identity.pid) as {group?:number;session?:number}|undefined;
    if(!Number.isSafeInteger(value?.group)||value!.group!<=0||!Number.isSafeInteger(value?.session)||value!.session!<=0)throw unavailable(identity);
    return[{...current,group:value!.group!,session:value!.session!}];
  });
}
async function groupSnapshot(groups:readonly number[],pinned:readonly number[]=[]):Promise<GroupProcess[]>{
  if(!groups.length)return readMcpProcesses(pinned);
  let output:string;
  try{output=(await execute(process.platform==='darwin'?'/usr/bin/pgrep':'pgrep',['-g',[...new Set(groups)].join(',')],{encoding:'utf8',env:psEnvironment(),timeout:3000,maxBuffer:65536})).stdout;}
  catch(error){if((error as {code?:number;stdout?:string}).code===1&&!(error as {stdout?:string}).stdout?.trim())output='';else throw error;}
  const pids=output.trim().split(/\s+/).filter(Boolean).map(Number);
  if(pids.some(pid=>!Number.isSafeInteger(pid)||pid<=0))throw Error('MCP 进程组清单无效');
  return readMcpProcesses([...pids,...pinned]);
}

                                                   
function verifyGroupMembers(root:GroupProcess,session:number,members:readonly GroupProcess[]):void{
  if(root.group!==root.pid||root.session!==session)throw unavailable(root);
  const identities=new Map(members.map(member=>[member.pid,member]));
  if(!members.some(member=>key(member)===key(root)))throw unavailable(root);
  for(const member of members){
    if(member.group!==root.group||member.session!==session)throw unavailable(root);
    const seen=new Set<number>();let child=member;
    while(child.pid!==root.pid){
      if(seen.has(child.pid))throw unavailable(root);seen.add(child.pid);
      const parent=identities.get(child.parentPid);
      if(!parent||!ordered(parent,child))throw blocked(member,'MCP 进程组内还有无法追溯到服务器根的进程，未停止原会话');
      child=parent;
    }
  }
}
export function verifyMcpGroup(native:GroupProcess,root:GroupProcess,members:readonly GroupProcess[]):McpGroupProof{
  if(root.parentPid!==native.pid||root.session!==native.session||!ordered(native,root))throw unavailable(root);
  verifyGroupMembers(root,native.session,members);
  return{native,root,group:root.group,session:root.session,members:[...members]};
}
export async function captureMcpGroups(native:ProcessIdentity,roots:readonly ProcessIdentity[],previous:readonly McpGroupProof[]=[],snapshot:typeof groupSnapshot=groupSnapshot):Promise<McpGroupProof[]>{
  if(!roots.length)return[];
  const observed=await snapshot(roots.map(root=>root.pid),[native.pid,...roots.map(root=>root.pid),...previous.flatMap(proof=>proof.members.map(member=>member.pid))]);
  const parent=observed.find(value=>key(value)===key(native));if(!parent)throw unavailable(roots[0]!);
  return roots.map(root=>{
    const leader=observed.find(value=>key(value)===key(root));if(!leader)throw unavailable(root);
    const current=verifyMcpGroup(parent,leader,observed.filter(member=>member.group===root.pid)),present=new Set(current.members.map(key));
    for(const member of previous.find(proof=>key(proof.root)===key(root))?.members??[])
      if(!present.has(key(member))&&observed.some(value=>key(value)===key(member)))throw blocked(member,'MCP 后代已离开核验过的进程组，未停止原会话');
    return current;
  });
}
export async function recheckMcpGroups(proofs:readonly McpGroupProof[]):Promise<McpGroupProof[]>{
  if(!proofs.length)return[];
  return captureMcpGroups(proofs[0]!.native,proofs.map(proof=>proof.root),proofs);
}
function surviving(proof:McpGroupProof,current:readonly ProcessIdentity[]):McpCleanupReceipt['survivors']{
  const captured=new Set(proof.members.map(key));
  return current.filter(identity=>captured.has(key(identity))).map(identity=>({pid:identity.pid,procStart:identity.startedAt,...(identity.image||identity.name?{image:path.basename(identity.image??identity.name)}:{})}));
}
interface CleanupIo {
  processes:(pids:readonly number[])=>Promise<GroupProcess[]>;
  groups:(groups:readonly number[])=>Promise<GroupProcess[]>;
  signal:(group:number,signal:'SIGTERM'|'SIGKILL')=>void;
  wait:(milliseconds:number)=>Promise<void>;
}
const cleanupIo:CleanupIo={processes:readMcpProcesses,groups:groupSnapshot,signal:(group,signal)=>{process.kill(-group,signal);},wait:delay};
                                                
export async function cleanupMcpGroups(proofs:readonly McpGroupProof[],io:CleanupIo=cleanupIo):Promise<McpCleanupReceipt[]>{
  if(!proofs.length)return[];
  const entries=proofs.map(proof=>({pins:proof,finished:false,receipt:{root:{pid:proof.root.pid,procStart:proof.root.startedAt},group:proof.group,session:proof.session,signals:[],outcome:'exited',survivors:surviving(proof,proof.members)} as McpCleanupReceipt}));
  const failed=(entry:typeof entries[number],error:unknown)=>{
    entry.finished=true;entry.receipt.outcome='unverified';
    entry.receipt.note='旧 MCP 进程组 '+entry.pins.group+' 的回收未完成：'+describeError(error)+'；已保留精确进程记录，没有扩大停止范围。';
  };
  const refresh=async()=>{
    let current:GroupProcess[];
    try{current=await io.processes(entries.flatMap(entry=>entry.receipt.survivors.map(member=>member.pid)));}
    catch(error){for(const entry of entries)if(!entry.finished)failed(entry,error);return;}
    const present=new Set(current.map(key));
    for(const entry of entries){
      entry.receipt.survivors=entry.receipt.survivors.filter(member=>present.has(member.pid+':'+member.procStart));
      if(!entry.receipt.survivors.length)entry.finished=true;
    }
  };
                                           
  await io.wait(1000);await refresh();
  for(const signal of ['SIGTERM','SIGKILL'] as const){
    const active=entries.filter(entry=>!entry.finished&&entry.receipt.survivors.length);if(!active.length)break;
    let current:GroupProcess[];
    try{current=await io.groups(active.map(entry=>entry.pins.group));}
    catch(error){for(const entry of active)failed(entry,error);await refresh();break;}
    const verified:typeof entries=[];
    for(const entry of active){
      const proof=entry.pins,members=current.filter(member=>member.group===proof.group),leader=members.find(member=>key(member)===key(proof.root));
      if(!leader){entry.finished=true;if(!entry.receipt.signals.length)entry.receipt.outcome='leader_gone';continue;}
      try{
        verifyGroupMembers(leader,proof.session,members);
        const known=new Set(proof.members.map(key)),added=members.filter(member=>!known.has(key(member)));
        entry.pins={...proof,members:[...new Map([...proof.members,...members].map(member=>[key(member),member])).values()]};
        entry.receipt.survivors.push(...surviving(entry.pins,added));verified.push(entry);
      }catch(error){failed(entry,error);}
    }
                                                
    let leaders:GroupProcess[];
    try{leaders=await io.processes(verified.map(entry=>entry.pins.root.pid));}
    catch(error){for(const entry of verified)failed(entry,error);await refresh();break;}
    let sent=false;
    for(const entry of verified){
      const proof=entry.pins;
      if(!leaders.some(leader=>key(leader)===key(proof.root)&&leader.group===proof.group&&leader.session===proof.session)){
        entry.finished=true;if(!entry.receipt.signals.length)entry.receipt.outcome='leader_gone';continue;
      }
      try{io.signal(proof.group,signal);entry.receipt.signals.push(signal);sent=true;}
      catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')failed(entry,error);else{entry.finished=true;if(!entry.receipt.signals.length)entry.receipt.outcome='leader_gone';}}
    }
    if(sent)await io.wait(signal==='SIGTERM'?2000:200);
    await refresh();
  }
  for(const {pins,receipt} of entries){
    if(receipt.outcome!=='unverified'&&receipt.outcome!=='leader_gone')receipt.outcome=receipt.survivors.length?'survivors':receipt.signals.length?'stopped':'exited';
    if(receipt.survivors.length&&!receipt.note)receipt.note=receipt.outcome==='leader_gone'?
      '旧 MCP 进程组 '+pins.group+' 的原组长身份或组归属已无法确认；未向数字组号发送信号，仍有 '+receipt.survivors.map(value=>value.pid).join('、')+' 尚未确认结束。':
      '旧 MCP 进程组 '+pins.group+' 已完成一次有界回收，仍有 '+receipt.survivors.map(value=>value.pid).join('、')+' 尚未确认结束；未重复发起回收。';
  }
  return entries.map(entry=>entry.receipt);
}
