import {createLocalConnection} from '../../ipc/local-connection.js';
import WebSocket from 'ws';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {probeProcesses,processIdentity} from '../../process/process.js';
import {readJson} from '../../shared/files.js';
import {launchUnconfirmed,LAUNCH_WAIT_TEXT} from '../../shared/status-visibility.js';
import {type Endpoint,type Peer} from '../../types.js';
import {probeRuntimeIdentity,assertManagedRuntimeEndpoint,type ManagedRuntime} from '../../hosts/managed-runtimes.js';
import {remainingTime} from '../../shared/time-budget.js';
import type {HostRuntimeProbe} from '../../hosts/host-contract.js';
import {verifyClaudeInbox} from '../../hosts/claude/claude-inbox.js';
import type {ClaudeChildRecord} from '../../hosts/claude/claude-child.js';
import {codexSocketPathMissing,currentUnixSocketProof,proveUnixCodexSocket} from '../../ipc/unix-socket.js';
export async function probeSocket(address:string,timeout=600):Promise<boolean>{
  return new Promise(resolve=>{
    const socket=createLocalConnection(address),finish=(ok:boolean)=>{clearTimeout(timer);socket.destroy();resolve(ok);};
    const timer=setTimeout(()=>finish(false),timeout);
    socket.once('connect',()=>finish(true));socket.once('error',()=>finish(false));
  });
}
export async function probeAppServer(address:string,token?:string,timeout=750):Promise<boolean|undefined>{
  if(address.startsWith('unix://')){

    if(process.platform==='win32')return undefined;
    return probeSocket(address.slice(7),timeout);
  }
  if(!/^wss?:\/\//.test(address))return false;
  return new Promise(resolve=>{
    const socket=new WebSocket(address,{handshakeTimeout:timeout,...(token?{headers:{Authorization:`Bearer ${token}`}}:{})});
    let settled=false;const finish=(ok:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);socket.terminate();resolve(ok);};
    const timer=setTimeout(()=>finish(false),timeout);
    socket.once('open',()=>finish(true));socket.once('error',()=>finish(false));socket.once('close',()=>finish(false));
  });
}
export const hasCodexSocketPath=(address:string):boolean=>process.platform!=='win32'&&address.startsWith('unix://');


export async function verifiedRuntimeTransport(peer:Peer,endpoint:Endpoint,result:HostRuntimeProbe):Promise<boolean>{
  if(result.state!=='reachable'||result.deliveryIssue||!endpoint.active)return false;

  if(peer.host==='claude')return endpoint.mode==='claude-inbox'&&result.nativeState==='alive';
  if(peer.host!=='codex')return false;
  if(!hasCodexSocketPath(endpoint.address)){
    if(endpoint.mode==='app-server')return !endpoint.daemon&&!!(result.threadConfirmed||result.transportConfirmed);
    return endpoint.mode==='embedded'&&result.nativeState==='alive'&&
      (endpoint.daemon?!!result.transportConfirmed:!!endpoint.bridge);
  }
  const native=endpoint.native??endpoint;
  if(!native.pid||!native.procStart||result.nativeState!=='alive')return false;
  try{
    const proc=await processIdentity(native.pid);
    if(proc.startedAt!==native.procStart)return false;
    const proof=await proveUnixCodexSocket(endpoint.address.slice(7),proc);
    return await probeSocket(proof.requested)&&currentUnixSocketProof(proof);
  }catch{return false;}
}

export async function probePeerRuntime(peer:Peer,endpoint:Endpoint|undefined,home?:string,appServerProbe?:(identityVerified:boolean)=>Promise<boolean|undefined>,deadline?:number):Promise<HostRuntimeProbe>{
  const now=Date.now(),reasons:string[]=[],unknown:string[]=[];
  if(endpoint?.pendingContext&&endpoint.pid&&endpoint.procStart){
    const state=(await probeProcesses([{pid:endpoint.pid,procStart:endpoint.procStart,generationFormat:endpoint.generationFormat}],remainingTime(deadline,1500)))[0];
    return{state:state==='alive'?'starting':state==='dead'?'blocked':'unknown',nativeState:state,reasons:[state==='alive'?'native window registered; conversation awaits first native turn':state==='dead'?'native host exited or PID generation changed':'native host PID generation unverifiable'],checked_at:now};
  }
  if(!peer.sessionId){
    const failure=peer.launchFailure;
    const reason=failure?(launchUnconfirmed(failure.code)?LAUNCH_WAIT_TEXT.en:'搭档启动失败：'+failure.message):
      peer.state==='needsHuman'?'partner startup waits for user input/approval in its own window':'partner session not yet created';
    return{state:failure||['needsHuman','offline'].includes(peer.state)?'blocked':'starting',reasons:[reason],checked_at:now};
  }
  if(!endpoint)return{state:'blocked',reasons:['no registered delivery endpoint'],checked_at:now};
  const identities:{label:string;pid:number;procStart:string;generationFormat?:ManagedRuntime['generationFormat']}[]=[];
  let ownedRuntime:Awaited<ReturnType<typeof probeRuntimeIdentity>>;
  const native=endpoint.native??(endpoint.pid?{pid:endpoint.pid,procStart:endpoint.procStart??'',generationFormat:endpoint.generationFormat}:undefined);
  if(native)identities.push({label:'native host',...native});
  if(endpoint.mode==='embedded'&&!endpoint.daemon&&endpoint.bridge)identities.push({label:'MCP bridge',...endpoint.bridge});

  if(home&&peer.host==='codex'){
    try{ownedRuntime=await probeRuntimeIdentity(home,endpoint.address);if(ownedRuntime?.pid)identities.push({label:'owned App Server',pid:ownedRuntime.pid,procStart:ownedRuntime.procStart??'',generationFormat:ownedRuntime.generationFormat});}catch{unknown.push('owned runtime evidence unreadable');}
  }
  if(home&&peer.owner==='nxbridge'&&peer.host==='claude'){
    const id=createHash('sha256').update(peer.id).digest('hex').slice(0,16);
    try{
      const child=readJson<ClaudeChildRecord>(path.join(home,'run','claude-child-'+id+'.json'));
      if(child.peerId===peer.id&&child.sessionId===peer.sessionId&&['active','starting','failed'].includes(child.phase)){
        if(child.worker)identities.push({label:'owned Claude worker',pid:child.worker.pid,procStart:child.worker.startedAt,generationFormat:child.worker.generationFormat});
        if(child.phase==='failed')reasons.push('owned Claude worker failed');
        if(child.address&&!await probeSocket(child.address,remainingTime(deadline,600)))reasons.push('owned Claude worker endpoint unreachable');
      }
    }catch{                             }
  }
  const results=await probeProcesses(identities,remainingTime(deadline,1500));
  for(let i=0;i<results.length;i++)if(results[i]==='dead')reasons.push(identities[i]!.label+' exited or PID generation changed');else if(results[i]==='unknown')unknown.push(identities[i]!.label+' PID generation unverifiable');
  let deliveryIssue:HostRuntimeProbe['deliveryIssue'];
  if(peer.host==='codex'&&native&&results[0]==='alive'&&hasCodexSocketPath(endpoint.address)&&codexSocketPathMissing(endpoint.address.slice(7))){
    deliveryIssue='codex_socket_target_missing';reasons.push('Codex native process alive; protected socket pathname missing');
  }
  if(endpoint.mode==='claude-inbox'){
    let valid=true;
    if(process.platform!=='win32'&&native&&results[0]==='alive')try{verifyClaudeInbox(endpoint.address);}catch(error){
      valid=false;const code=(error as {code?:string}).code;
      if(code==='claude_inbox_missing')deliveryIssue=code;
      reasons.push(code==='claude_inbox_missing'?'Claude native process alive; inbox socket pathname missing':code==='invalid_inbox'?'Claude inbox is not a trusted Unix socket':'Claude inbox pathname could not be verified');
    }
    if(valid&&!await probeSocket(endpoint.address,remainingTime(deadline,600)))reasons.push('Claude inbox endpoint unreachable');
  }
  if(endpoint.mode==='app-server'&&results.every(result=>result==='alive')){

    if(home&&peer.host==='codex')await assertManagedRuntimeEndpoint(home,endpoint.address,ownedRuntime?.pid&&ownedRuntime.procStart?{pid:ownedRuntime.pid,procStart:ownedRuntime.procStart}:undefined);
    const reachable=await(appServerProbe?appServerProbe(!unknown.length&&!reasons.length):probeAppServer(endpoint.address,undefined,remainingTime(deadline,750)));
    if(reachable===false)reasons.push('App Server endpoint unreachable');else if(reachable===undefined)unknown.push('App Server endpoint reachability unverified');
  }
  if(!endpoint.active)reasons.push('delivery endpoint not connected/registered');
  return{state:reasons.length?'blocked':unknown.length?'unknown':'reachable',...(native?{nativeState:results[0]}:{}),...(deliveryIssue?{deliveryIssue}:{}),reasons:[...reasons,...unknown],checked_at:now};
}
