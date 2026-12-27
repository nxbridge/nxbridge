import {physicalHold} from '../storage/claude-resume-state.js';
import type { Store } from '../storage/store.js';
import {permissionWritePending} from '../storage/membership-effects.js';
import type { RegisterInput, Peer } from '../types.js';
import { nativeOwnership, type NativeOwnership } from '../process/owned-native.js';
import {sameDirectory} from '../shared/files.js';
import {settleFileRead} from '../shared/file-observation.js';
import { managedRecoveryKey } from '../broker/recovery/managed-recovery.js';
import {BridgeError,describeError} from '../shared/errors.js';
import { managedRuntimes, runtimeFor, managedRuntimeState, writeExistingRuntime, type ManagedRuntime } from './managed-runtimes.js';
import { ownedProcesses } from '../process/owned-processes.js';
import { generationFormat, processIdentity, processAncestors,probeProcesses } from '../process/process.js';
import { assertedTakeover, hostingRecord } from '../broker/recovery/session-hosting.js';
import { daemonPermission } from './codex/codex-daemon.js';
import { codexParent, codexRuntimeEndpoint, codexSubagent } from './codex/codex-lineage.js';
import {addManagedConflict,clearManagedConflict,clearManagedRuntimeConflict,type ManagedConflict} from '../broker/recovery/managed-conflicts.js';

type ThreadIdentity={id:string;parentThreadId?:string|null;source?:any;threadSource?:string;status?:{type:string}};
export type ManagedThreadLookup=(runtime:ManagedRuntime,sessionId:string)=>Promise<ThreadIdentity|undefined>;
function sameRuntime(a:ManagedRuntime,b:ManagedRuntime|undefined):boolean{
  return !!b&&a.id===b.id&&a.kind===b.kind&&a.peerId===b.peerId&&a.endpoint===b.endpoint&&a.pid===b.pid&&a.procStart===b.procStart&&a.configHome===b.configHome&&a.configHomeExplicit===b.configHomeExplicit&&a.configHomeKey===b.configHomeKey&&a.sessionId===b.sessionId&&a.state===b.state;
}

async function nativeRelation(peer:Peer,runtime:ManagedRuntime,thread:ThreadIdentity,read:ManagedThreadLookup):Promise<'descendant'|'foreign'|'unverified'>{
  const seen=new Set<string>([thread.id]);let current=thread;
  for(let depth=0;depth<32;depth++){
    if(!codexSubagent(current))return 'foreign';
    const parent=codexParent(current);if(!parent||seen.has(parent))return 'unverified';if(parent===peer.sessionId)return 'descendant';
    seen.add(parent);const next=await read(runtime,parent);if(next?.id!==parent)return 'unverified';current=next;
  }
  return 'unverified';
}
export function managedDescendant(store:Store,peer:Peer,input:{kind?:string;parentId?:string}):boolean{
  let parent=input.parentId;const seen=new Set<string>();
  while(parent&&!seen.has(parent)){
    if(parent===peer.sessionId)return true;
    seen.add(parent);
    parent=store.peersForSession('codex',parent).find(row=>row.kind==='subagent'&&row.rootPeerId===peer.id)?.parentId??undefined;
  }
  return false;
}
export function clearManagedChildConflict(store:Store,peer:Peer,runtimeId:string,input:RegisterInput):void{
  if(managedDescendant(store,peer,input)||input.kind==='subagent'&&!input.parentId)clearManagedConflict(store,peer.id,runtimeId,input.sessionId);
}

export async function reconcileManagedCodexConflict(store:Store,home:string,peer:Peer,read:ManagedThreadLookup):Promise<void>{
  const key='managedRuntimeConflict:'+peer.id,conflict=store.setting<ManagedConflict>(key);if(!conflict||peer.host!=='codex')return;
  for(const runtimeId of conflict.overflowRuntimeIds??[]){
    const current=store.setting<ManagedConflict>(key);if(!current)break;
    const owned=runtimeFor(home,{peerId:peer.id,id:runtimeId})?.value;
    if(owned){if(await managedRuntimeState(home,owned)==='dead'&&sameRuntime(owned,runtimeFor(home,{peerId:peer.id,id:runtimeId})?.value))clearManagedRuntimeConflict(store,peer.id,runtimeId,current);}
    else{
      const endpoints=store.endpoints(peer.id).filter(endpoint=>endpoint.runtimeId===runtimeId),identities=endpoints.map(endpoint=>endpoint.native??endpoint);
      if(identities.length&&identities.every(identity=>identity.pid&&identity.procStart)&&(await probeProcesses(identities.map(identity=>({pid:identity.pid!,procStart:identity.procStart!,generationFormat:identity.generationFormat})))).every(state=>state==='dead')&&!runtimeFor(home,{peerId:peer.id,id:runtimeId}))clearManagedRuntimeConflict(store,peer.id,runtimeId,current);
    }
  }
  if(JSON.stringify(store.setting(key))!==JSON.stringify(conflict))return;
  const runtime=runtimeFor(home,{peerId:peer.id,id:conflict.runtimeId})?.value;if(!runtime)return;
  const member=store.cooperationFor(peer.id);let thread:ThreadIdentity|undefined,reason:'unloaded'|'native_descendant'|'legacy_unverified';
  try{
    thread=await read(runtime,conflict.sessionId);if(thread?.id!==conflict.sessionId)return;
    if(thread.status?.type==='notLoaded')reason='unloaded';
    else{
      const relation=codexSubagent(thread)&&!codexParent(thread)?'descendant':await nativeRelation(peer,runtime,thread,read);
      if(relation==='foreign')return;
      reason=relation==='descendant'?'native_descendant':'legacy_unverified';
    }
  }
  catch{return;}
  if(JSON.stringify(store.setting(key))!==JSON.stringify(conflict)||store.peer(peer.id).sessionId!==peer.sessionId||!store.membershipMatches(peer.id,member)||!sameRuntime(runtime,runtimeFor(home,{peerId:peer.id,id:runtime.id})?.value))return;
  if(clearManagedConflict(store,peer.id,runtime.id,thread.id,conflict))store.event('hosting.conflict.cleared',{peerId:peer.id,runtimeId:runtime.id,sessionId:thread.id,reason});
}


export function canRegisterCodexBackground(store:Store,peer:Peer,input:RegisterInput):boolean{
  if(!assertedTakeover(store,peer.id))return true;
  const endpoint=store.endpoint(peer.id),native=endpoint?.native??endpoint,observed=input.endpoint.native??input.endpoint;
  return peer.owner==='nxbridge'&&peer.sessionId===input.sessionId&&!store.bindings.current(peer.id)&&
    endpoint?.mode==='app-server'&&!endpoint.daemon&&!input.endpoint.daemon&&!!endpoint.runtimeId&&
    codexRuntimeEndpoint(endpoint,input.endpoint,'route')&&!!native?.pid&&!!native.procStart&&
    native.pid===observed.pid&&native.procStart===observed.procStart;
}


export async function managedCodexRegistration(store:Store,home:string,input:RegisterInput,read?:ManagedThreadLookup,guard?:()=>void):Promise<Peer|undefined>{
  if(input.host!=='codex'||!input.endpoint.pid||!input.endpoint.procStart)return;
  const native={pid:input.endpoint.pid,startedAt:input.endpoint.procStart},observedState=input.endpoint.mode==='app-server'?input.state:undefined,records=managedRuntimes(home),owned=ownedProcesses(home).records;
  const identity=(pid:number|undefined,start:string|undefined)=>pid===native.pid&&start===native.startedAt;
  let matches=records.filter(({value:r})=>identity(r.pid,r.procStart)||identity(r.wrapperPid,r.wrapperProcStart)||owned.some(p=>identity(p.identity.pid,p.identity.startedAt)&&(p.proof.launchId===r.id||p.proof.launchId===r.endpoint)));
  if(!matches.length&&records.some(r=>r.value.state==='starting')){
    const chain=await processAncestors(native.pid,12);if(chain[0]?.startedAt!==native.startedAt)throw new BridgeError('managed_proof_unverified','原生登记进程代次已改变。');
    guard?.();
    matches=records.filter(({value:r})=>chain.some(p=>p.pid===r.pid&&p.startedAt===r.procStart||p.pid===r.wrapperPid&&p.startedAt===r.wrapperProcStart||owned.some(o=>o.identity.pid===p.pid&&o.identity.startedAt===p.startedAt&&(o.proof.launchId===r.id||o.proof.launchId===r.endpoint))));
  }
  if(matches.length>1)throw new BridgeError('managed_proof_unverified','原生登记同时匹配多个启动记录。');
  const runtime=matches[0]?.value;if(!runtime)return;

  if(runtime.kind==='owned'&&runtime.state==='ready'&&runtime.pid&&runtime.procStart&&runtime.generationFormat!==generationFormat){
    const live=await processIdentity(runtime.pid).catch(()=>undefined);
    guard?.();
    const latest=runtimeFor(home,{id:runtime.id});
    if(!latest||!sameRuntime(runtime,latest.value))throw new BridgeError('managed_proof_unverified','核验期间托管运行时已经变化。');
    if(live?.startedAt===runtime.procStart&&!['Z','X'].includes(live.state??'')){
      latest.value.generationFormat=runtime.generationFormat=generationFormat;
      writeExistingRuntime(latest);
    }
  }
  const canonical={pid:runtime.pid??native.pid,procStart:runtime.procStart??native.startedAt,...(runtime.generationFormat?{generationFormat:runtime.generationFormat}:{})};
  input.endpoint={...input.endpoint,mode:'app-server',address:runtime.endpoint,epoch:runtime.endpoint,configHome:runtime.configHome??input.endpoint.configHome,
    configHomeExplicit:runtime.configHome?runtime.configHomeExplicit:input.endpoint.configHomeExplicit,processKind:'app-server',runtimeId:runtime.id,...canonical,native:canonical,
    ...(runtime.kind==='owned'&&runtime.peerId&&runtime.sessionId===input.sessionId?{managedSessionId:input.sessionId}:{})};
  if(!runtime.peerId)return;
  const peer=store.peer(runtime.peerId),record=hostingRecord(store,peer);
  if(peer.sessionId&&peer.sessionId!==input.sessionId){
    const member=store.cooperationFor(peer.id);let thread:ThreadIdentity|undefined,child=false,unlinked=false,unverified=true;
    try{
      thread=read?await read(runtime,input.sessionId):undefined;
      if(thread?.id===input.sessionId&&read){
        unlinked=codexSubagent(thread)&&!codexParent(thread);
        const relation=unlinked?'descendant':await nativeRelation(peer,runtime,thread,read);
        child=relation==='descendant';unverified=relation==='unverified';
      }
    }catch{unverified=true;}
    guard?.();
    if(store.peer(peer.id).sessionId!==peer.sessionId||!store.membershipMatches(peer.id,member)||!sameRuntime(runtime,runtimeFor(home,{id:runtime.id})?.value))throw new BridgeError('managed_proof_unverified','线程核验期间原会话或运行时代次已改变。');
    if(unverified)throw new BridgeError('managed_proof_unverified','自有运行时暂时无法核验这个线程，未登记或改变原根会话；稍后重试。');
    if(child){
      input.kind='subagent';input.parentId=codexParent(thread!);const registered=store.register(input);store.updatePeer(registered.id,{parentId:input.parentId??null,rootPeerId:unlinked?undefined:peer.id});
      clearManagedConflict(store,peer.id,runtime.id,input.sessionId);
      return store.peer(registered.id);
    }
  }
  if(peer.sessionId&&peer.sessionId!==input.sessionId||runtime.sessionId&&runtime.sessionId!==input.sessionId){addManagedConflict(store,peer.id,runtime.id,input.sessionId);throw new BridgeError('session_conflict','专用运行时加载了其他会话，未将其登记成用户窗口。');}
  if(record?.released)return peer;
  return store.transaction(()=>{

    if(store.setting<{adopted?:unknown}>('takeover:'+peer.id)?.adopted||!canRegisterCodexBackground(store,peer,input))
      throw new BridgeError('foreground_active','原会话仍由接管窗口使用，未切回后台。');
    if(peer.owner==='user'&&permissionWritePending(store,peer.id))
      throw new BridgeError('restore_unconfirmed','原权限写入尚待核验，未切回后台。');
    const binding=store.bindings.current(peer.id);if(binding)store.bindings.save({...binding,active:false});
    const state=observedState??(['busy','needsHuman','paused','ready'].includes(peer.state)?peer.state:'unknown');
    const result=store.adopt(peer.id,{...input,state,permission:input.endpoint.codexPermission?daemonPermission(input.endpoint.codexPermission):input.permission});
    for(const old of store.activeEndpoints(peer.id))if(old.epoch!==input.endpoint.epoch)store.deactivate(peer.id,old.epoch);
    store.updatePeer(peer.id,{owner:'nxbridge'});return result;
  });
}


export async function managedRegistration(store:Store,home:string,input:RegisterInput,read=(id:string)=>nativeOwnership(home,id),
  corroborate?:(proof:NativeOwnership,input:RegisterInput)=>Promise<NativeOwnership|undefined>,guard?:()=>void,
  resumed?:{peerId:string;guard:()=>void;launching:()=>boolean}):Promise<Peer|undefined>{
  if(input.host!=='claude'||!['root','fork'].includes(input.kind??'root')||!input.endpoint.configHome||!input.endpoint.pid||!input.endpoint.procStart)return;
  const candidates=store.peersForSession(input.host,input.sessionId);
  const eligible=(proof:NativeOwnership|undefined,id:string):proof is NativeOwnership=>!!proof&&proof.peerId===id&&
    !proof.releasedToUser&&(proof.phase==='bound'||proof.phase==='intent')&&proof.sessionId===input.sessionId&&
    sameDirectory(proof.home,home)&&sameDirectory(proof.configHome,input.endpoint.configHome!);
  const bound=(proof:NativeOwnership)=>proof.phase==='bound'&&proof.native?.pid===input.endpoint.pid&&
    proof.native?.startedAt===input.endpoint.procStart&&(!proof.native.generationFormat||proof.native.generationFormat===generationFormat);
  const matches:{peer:Peer;proof:NativeOwnership;member:NonNullable<ReturnType<Store['cooperationFor']>>}[]=[];
  let pending=false;
  for(const peer of candidates){
    if(resumed&&peer.id!==resumed.peerId)continue;
    const member=store.cooperationFor(peer.id);if(!member)continue;

    if(store.setting('takeover:'+peer.id))continue;
    let proof:NativeOwnership|undefined;
    try{
      proof=read(peer.id);
      if(!eligible(proof,peer.id))continue;
      if(resumed&&!bound(proof)&&(!proof.handle||resumed.launching())){

        const launch=proof.id;
        proof=await settleFileRead(()=>read(peer.id),p=>p?.id===launch&&!bound(p)&&(!p.handle||resumed.launching()),
          performance.now()+1000,{readOnLateWake:true});
        if(!eligible(proof,peer.id)||proof.id!==launch)continue;
        resumed.guard();
      }
      if(!bound(proof)){
        pending||=proof.phase==='intent';
        if(!proof.handle||!corroborate||resumed?.launching())continue;
        proof=await corroborate(proof,input);
      }
    }catch(error){pending=true;store.event('context.managed.proof_unverified',{peerId:peer.id,error:describeError(error)});continue;}
    if(proof&&bound(proof))matches.push({peer,proof,member});
  }
  if(matches.length!==1){if(!resumed&&!matches.length&&pending)throw new BridgeError('managed_proof_unverified','后台归属尚未核验，当前窗口可登记并由用户选择，未接管原成员。');return;}
  const {peer:previous,proof,member}=matches[0]!;
  return store.transaction(()=>{
    guard?.();
    const fresh=read(previous.id);
    if(!eligible(fresh,previous.id)||fresh.id!==proof.id||resumed&&!bound(fresh))return;
    resumed?.guard();
    if(fresh.native&&(fresh.native.pid!==input.endpoint.pid||fresh.native.startedAt!==input.endpoint.procStart))throw new BridgeError('managed_proof_unverified','核验期间后台代次改变，未接管原成员。');
    if(store.getPeer(previous.id)?.sessionId!==input.sessionId||!store.membershipMatches(previous.id,member))return;
    if(store.setting('takeover:'+previous.id))return;
    if(physicalHold(store,previous))throw new BridgeError('managed_proof_unverified','Claude 正在核对原启动预约，未用迟到的登记接管成员。');
    const binding=store.bindings.current(previous.id),sameWindow=binding?.pid===input.endpoint.pid&&binding.procStart===input.endpoint.procStart&&sameDirectory(binding.configHome,input.endpoint.configHome!);
    const changed=!sameWindow||previous.owner!=='nxbridge'||!!store.setting('managedSessionConflict:'+previous.id);
    if(!sameWindow){store.deactivate(previous.id);if(binding)store.bindings.save({...binding,active:false});}
    const peer=store.adopt(previous.id,{...input,endpoint:{...input.endpoint,managedSessionId:input.sessionId}});store.updatePeer(peer.id,{owner:'nxbridge'});
    store.setSetting('managedAdopted:'+peer.id,null);store.setSetting('managedSessionConflict:'+peer.id,null);
    const incident=store.setting<{state:string}>(managedRecoveryKey(peer.id));
    if(incident&&!['ready','closed'].includes(incident.state))store.setSetting(managedRecoveryKey(peer.id),{...incident,state:'ready'});
    if(changed)store.event('context.managed.rejoined',{peerId:peer.id,sessionId:input.sessionId,provenance:'owned_launch',native:{pid:input.endpoint.pid,procStart:input.endpoint.procStart}});
    return store.peer(peer.id);
  });
}
