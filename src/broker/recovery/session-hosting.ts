import type { Store } from '../../storage/store.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {type Endpoint,type Peer,type BridgeConfig} from '../../types.js';
import type { SessionPolicy } from '../../hosts/codex/codex-session-profile.js';
import { assertSessionProfileAvailable, waitForSessionProfile, sessionFile } from '../../hosts/codex/codex-session-profile.js';
import { timeCodexRestart, traceCodexRestartTarget, withCodexRestartTiming } from '../../hosts/codex/codex-restart-timing.js';
import {sameDirectory} from '../../shared/files.js';
import { launchEnvironmentProfile, prepareOwnedLaunch } from '../../hosts/host-launch.js';
import { selectSessionLaunch } from '../../hosts/session-launch.js';
import { launchProfileSource, type LaunchProfileAffinity } from '../../hosts/launch-profiles.js';
export { profileVersionSupported } from '../../hosts/host-version.js';
import type { CodexServiceTierPauseDetail } from '../../hosts/codex/codex-service-tier.js';
import { managedRuntimes, runtimeFor, managedRuntimeState, managedRuntimeNativeState, removeManagedRuntime, saveManagedRuntime, type ManagedRuntime, type RuntimeRecord } from '../../hosts/managed-runtimes.js';
import { codexSubagent, codexUserWindow } from '../../hosts/codex/codex-lineage.js';
import { nativeConfigHome, processIdentity, codexArguments, codexAppServerArguments, probeProcesses } from '../../process/process.js';
import { knownNativeProcesses, type KnownNativeProcess } from '../../process/native-processes.js';
import { ownedProcesses } from '../../process/owned-processes.js';
import { parkLaunchFailure, type LaunchPark } from '../../hosts/launch-park.js';
import type {CodexDeliveryHold} from '../delivery/codex-delivery-gate.js';

export interface HostingRecord {
  pairId:string;memberId:string;sessionId:string;configHome:string;cwd:string;origin:'user'|'managed';
  membershipId?:string|null;
  background:boolean;released?:boolean;phase?:'adopting'|'releasing'|'awaiting_window';
  verified?:boolean;verifying?:boolean;reason?:string;userStep?:string;policy?:SessionPolicy;at:number;
  phaseSince?:number;
  verificationRuntimeId?:string;verificationEndpoint?:string;verificationTakeoverId?:string;verificationError?:{code:string;message:string;pauseDetail?:CodexServiceTierPauseDetail};
  attempts?:number;nextAt?:number;bootstrapProbeKey?:string;launchPark?:LaunchPark;
  historyRecovery?:{fragments:number;bytes:number};
}
export const hostingKey=(id:string)=>'hosting:'+id;
export const codexForegroundEndKey=(address:string,sessionId:string)=>'codexForegroundEnd:'+address+'|'+sessionId;
export interface CodexForegroundEnd {runtimeId?:string;pid?:number;procStart?:string;epoch:string;exact:boolean;released?:boolean}
export function codexForegroundEnd(store:Store,peer:Peer,endpoint=store.endpoint(peer.id)):CodexForegroundEnd|undefined{
  if(!codexUserWindow(peer)||!peer.sessionId||!endpoint)return;
  const value=store.setting<CodexForegroundEnd>(codexForegroundEndKey(endpoint.address,peer.sessionId));return value?.epoch===endpoint.epoch?value:undefined;
}
export function hostingRecord(store:Store,peer:Peer):HostingRecord|undefined{
  const record=store.setting<HostingRecord>(hostingKey(peer.id)),room=store.cooperationFor(peer.id);
  return record&&room&&record.memberId===peer.id&&record.sessionId===peer.sessionId&&record.pairId===room.id&&
    (record.membershipId===undefined||record.membershipId===room.membershipId)?record:undefined;
}
const activeHandoff=(record:HostingRecord|undefined):boolean=>
  record?.phase==='adopting'||record?.phase==='releasing'||record?.phase!=='awaiting_window'&&record?.verifying===true;
export function writeHosting(store:Store,peer:Peer,patch:Partial<HostingRecord>={},home?:string):HostingRecord{
  const pair=store.cooperationFor(peer.id);if(!pair||!peer.sessionId)throw Error('托管状态必须属于当前房间及会话。');
  const prior=hostingRecord(store,peer),endpoints=store.endpoints(peer.id).sort((a,b)=>b.seenAt-a.seenAt);
  const value:HostingRecord={pairId:pair.id,memberId:peer.id,sessionId:peer.sessionId,configHome:home??prior?.configHome??endpoints.find(ep=>ep.configHome)?.configHome??'',cwd:peer.cwd,origin:prior?.origin??(peer.owner==='nxbridge'?'managed':'user'),background:prior?.background??peer.owner==='nxbridge',...prior,...patch,membershipId:pair.membershipId,at:Date.now()};
  if(patch.verified===true){delete value.launchPark;delete value.bootstrapProbeKey;delete value.verificationTakeoverId;}
  if(peer.owner==='user'){value.verifying=false;delete value.verificationRuntimeId;delete value.verificationEndpoint;delete value.verificationTakeoverId;delete value.verificationError;}
  const since=activeHandoff(value)?activeHandoff(prior)?prior?.phaseSince:value.at:undefined;
  if(since===undefined)delete value.phaseSince;else value.phaseSince=since;
  store.setSetting(hostingKey(peer.id),value);return value;
}
function verificationPending(peer:Peer,value:HostingRecord|undefined):boolean{
  return !!value?.verifying&&peer.owner==='nxbridge';
}

export function hostingHold(store:Store,peer:Peer):'session_conflict'|'hosting_transition'|'hosting_window_closed'|'hosting_awaiting_window'|'hosting_blocked'|undefined{
  if(peer.host!=='codex'||!peer.sessionId)return;
  if(store.setting('managedRuntimeConflict:'+peer.id))return'session_conflict';
  if(peer.owner==='user'&&codexForegroundEnd(store,peer))return'hosting_window_closed';
  const value=hostingRecord(store,peer);
  if(peer.owner==='nxbridge'&&(value?.reason==='bootstrap_policy_unsupported'||verificationPending(peer,value)&&value?.verificationError)
    ||value?.reason&&['adopting','releasing'].includes(value.phase??''))return'hosting_blocked';
  if(value?.phase==='awaiting_window')return'hosting_awaiting_window';
  if(verificationPending(peer,value)||value?.phase==='adopting'||value?.phase==='releasing')return'hosting_transition';
  if(peer.owner==='user'&&(!store.endpoint(peer.id)||peer.state==='offline'))return'hosting_window_closed';
}
export function hostingGate(store:Store,peer:Peer):boolean{return !!hostingHold(store,peer);}
export function hostingStatus(store:Store,peer:Peer,deliveryHold?:CodexDeliveryHold|null){
  const pair=store.cooperationFor(peer.id);
  if(peer.host!=='codex'||!peer.sessionId||!pair)return undefined;
  const value=hostingRecord(store,peer),endpoint=store.endpoint(peer.id),binding=store.bindings.current(peer.id),lease=store.setting<{foreground?:{pid:number;procStart:string}}>('takeover:'+peer.id);
  const holder=lease?.foreground??(binding?{pid:binding.pid,procStart:binding.procStart}:endpoint?.native??(endpoint?.pid&&endpoint.procStart?{pid:endpoint.pid,procStart:endpoint.procStart}:undefined));
  const preference=value?.background??peer.owner==='nxbridge'?'bg':'user';
  const hold=deliveryHold===undefined?hostingHold(store,peer):deliveryHold?.code,conflict=!!(store.setting('managedRuntimeConflict:'+peer.id)||store.setting('managedSessionConflict:'+peer.id));
  const verifying=verificationPending(peer,value),verificationError=verifying?value?.verificationError:undefined;
  const steadyPhase=peer.owner==='user'&&(!endpoint||peer.state==='offline')?'window_closed':peer.owner==='nxbridge'&&preference==='bg'&&!binding&&!lease?'background':'foreground';
  const phase=conflict||verificationError||peer.owner==='nxbridge'&&value?.reason==='bootstrap_policy_unsupported'||value?.reason&&['adopting','releasing'].includes(value.phase??'')?'blocked':value?.phase??(verifying?'verifying':steadyPhase);
  const counts=store.incomingDeliveryCounts(peer.id);
  const held=!!hold;
  return{preference,phase,...(value?.phaseSince!==undefined?{since:value.phaseSince}:{}),verifying:verifying&&!verificationError,name:peer.name,pair_id:pair.id,member_id:peer.id,session_id:peer.sessionId,config_home:value?.configHome??endpoint?.configHome??store.endpoints(peer.id).find(ep=>ep.configHome)?.configHome,cwd:peer.cwd,wake_capable:!!endpoint&&(endpoint.mode==='app-server'&&!endpoint.daemon||endpoint.mode==='embedded'&&!!endpoint.bridge),...(holder?{holder:{mode:endpoint?.daemon?'daemon':endpoint?.mode??'foreground',pid:holder.pid,generation:holder.procStart}}:{}),held_unsent:held?counts.accepted:0,uncertain:counts.unknown+counts.sending+counts.runtimeQueued,...(deliveryHold?{delivery_hold:{...deliveryHold}}:{}),...(value?.policy?{policy:value.policy}:{}),...(value?.historyRecovery?{history_recovery:value.historyRecovery}:{}),...(conflict?{reason:'session_conflict'}:verificationError?{reason:verificationError.code,user_step:verificationError.message}:value?.reason?{reason:value.reason}:{}),...(!verificationError&&value?.userStep?{user_step:value.userStep}:{})};
}
export function closeHostedWindow(store:Store,peer:Peer,epoch?:string):void{
  const record=hostingRecord(store,peer);store.deactivate(peer.id,epoch);
  const binding=store.bindings.current(peer.id);if(binding)store.bindings.save({...binding,active:false});
  store.updatePeer(peer.id,{state:'offline'});
  if(peer.sessionId&&store.cooperationFor(peer.id))writeHosting(store,peer,{...(record?.released?{phase:'awaiting_window' as const}:{phase:undefined}),reason:undefined});
}

function holderTopology(store:Store,peer:Peer,stoppingEpoch?:string):string{
  const endpoints=store.endpoints(peer.id).map(ep=>JSON.stringify([ep.epoch,ep.mode,ep.address,ep.epoch!==stoppingEpoch&&ep.active,ep.pid,ep.procStart,ep.configHome,ep.runtimeId,ep.native,ep.bridge,ep.bindingEpoch,ep.processKind,ep.daemon?[ep.daemon.address,ep.daemon.rootSessionId,ep.daemon.forkedFromId]:null,ep.pendingContext])).sort();
  const b=store.bindings.current(peer.id);
  return JSON.stringify([endpoints,b?[b.key,b.epoch,b.peerId,b.sessionId,b.configHome,b.pid,b.procStart,b.threadId,b.active,b.transitioning]:null]);
}

export class SessionTransfers {
  private pending=new Map<string,{kind:'adopt'|'release';work:Promise<unknown>;cancel:()=>void}>();
  constructor(private store:Store,private config:BridgeConfig,private home:string,private ops:{
    hostingStatus?:(peer:Peer)=>ReturnType<typeof hostingStatus>;
    holder:(peer:Peer)=>Promise<'alive'|'dead'|'unknown'>;prepare:(peer:Peer)=>Promise<void>;stop:(peer:Peer,endpoint:Endpoint,guard:()=>void)=>Promise<void>;enabled:(peer:Peer)=>void;
    loaded?:(peer:Peer,endpoint:Endpoint)=>Promise<'alive'|'dead'|'unknown'>;daemon?:(peer:Peer,runtime:{pid:number;procStart:string})=>Promise<'alive'|'dead'|'unknown'>;cleanup?:(peer:Peer,endpoint:string,guard:()=>void)=>Promise<void>;
    inspect?:(runtime:ManagedRuntime,sessionId:string)=>Promise<{id:string;parentThreadId?:string|null;source?:any;threadSource?:string;status?:{type:string}}|undefined>;
    processes?:(host:'codex'|'claude')=>Promise<KnownNativeProcess[]>;identity?:typeof processIdentity;
  }){}
  private view(peer:Peer){return this.ops.hostingStatus?this.ops.hostingStatus(peer):hostingStatus(this.store,peer);}
  private assert(peer:Peer){this.ops.enabled(peer);const membership=this.store.cooperationFor(peer.id);if(peer.host!=='codex'||!peer.sessionId||!membership)throw new BridgeError('session_missing','托管切换需要房间中的 Codex 原会话。');return membership;}
  private human(peer:Peer):void{
    if(peer.state==='needsHuman'||this.store.questions(true).some(q=>q.from===peer.id||q.to===peer.id))throw new BridgeError('pending_approval','原会话仍有问题或审批待处理；请先 nxbridge open codex 打开并回答，再切换托管。');
  }
  private run(peer:Peer,kind:'adopt'|'release',work:(cancelled:()=>boolean)=>Promise<unknown>):Promise<unknown>{
    const pending=this.pending.get(peer.id);if(pending?.kind===kind)return pending.work;
    let cancelled=false;
    const run=()=>withCodexRestartTiming({kind:kind==='adopt'?'hosting_restore':'hosting_release'},timing=>this.store.event('codex.restart.timing',timing),()=>{
      traceCodexRestartTarget(peer,this.store.endpoint(peer.id));return work(()=>cancelled);
    });
    const execute=pending?pending.work.catch(()=>{}).then(run):run(),next=execute.finally(()=>{if(this.pending.get(peer.id)?.work===next)this.pending.delete(peer.id);});this.pending.set(peer.id,{kind,work:next,cancel:()=>{cancelled=true;}});return next;
  }
  private waiting(peer:Peer):unknown{const live=!!this.store.endpoint(peer.id)&&peer.state!=='offline';this.store.updatePeer(peer.id,{owner:'user'});writeHosting(this.store,this.store.peer(peer.id),{background:false,released:true,phase:live?undefined:'awaiting_window',reason:undefined,userStep:live?undefined:'按平时方式重新打开原 Codex 会话。',attempts:0,nextAt:undefined});return{status:'paired',hosting:this.view(this.store.peer(peer.id))};}
  async wait(peer:Peer):Promise<unknown>{this.assert(peer);if(this.pending.has(peer.id)||runtimeFor(this.home,{peerId:peer.id}))return this.release(peer);return this.waiting(peer);}
  private failed(peer:Peer,error:unknown,phase:'adopting'|'releasing'):void{const record=hostingRecord(this.store,peer);if(!record||phase==='adopting'&&record.released)return;const attempts=(record.attempts??0)+1,key=(error as {bootstrapProbeKey?:string}).bootstrapProbeKey,launchPark=phase==='adopting'?parkLaunchFailure(error,this.home,this.config,peer,record.configHome,this.store.setting<any>('managedLaunchProof:'+peer.id)??{}):undefined;writeHosting(this.store,peer,{phase,reason:(error as BridgeError).code??'holder_unknown',userStep:describeError(error),attempts,bootstrapProbeKey:key,launchPark,nextAt:launchPark||(error as BridgeError).code==='bootstrap_policy_unsupported'&&key?Number.MAX_SAFE_INTEGER:Date.now()+Math.min(300000,5000*2**Math.min(attempts-1,6))});}
  async reconcileOwned(peer:Peer):Promise<boolean>{
    if(this.pending.has(peer.id))return false;return this.settleOwned(peer);
  }
  private async settleOwned(peer:Peer):Promise<boolean>{
    const eligible=()=>{
      const current=this.store.peer(peer.id),record=hostingRecord(this.store,current);
      if(current.host!=='codex'||current.owner!=='nxbridge'||!current.sessionId||current.sessionId!==peer.sessionId||current.state==='offline'||!record?.background||record.phase!=='adopting'||record.released||record.verifying||record.verificationError||record.reason==='bootstrap_policy_unsupported'||this.store.bindings.current(peer.id)||this.store.setting('takeover:'+peer.id)||this.store.setting('managedSessionConflict:'+peer.id)||this.store.setting('managedRuntimeConflict:'+peer.id))return;
      const endpoint=this.store.endpoint(peer.id);
      if(!endpoint||endpoint.mode!=='app-server'||endpoint.daemon||!endpoint.configHome)return;
      const runtime=runtimeFor(this.home,{peerId:peer.id})?.value;
      if(!runtime||runtime.kind!=='owned'||runtime.state!=='ready'||runtime.sessionVerification||runtime.sessionId&&runtime.sessionId!==current.sessionId||!runtime.pid||!runtime.procStart||endpoint.address!==runtime.endpoint||endpoint.runtimeId&&endpoint.runtimeId!==runtime.id||endpoint.pid!==runtime.pid||endpoint.procStart!==runtime.procStart||!runtime.configHome||!sameDirectory(endpoint.configHome,runtime.configHome)||!sameDirectory(record.configHome,runtime.configHome))return;
      return{current,runtime,record};
    };
    if(peer.host!=='codex'||!this.ops.inspect)return false;
    const before=eligible();if(!before)return false;
    this.ops.enabled(before.current);const topology=holderTopology(this.store,peer);let thread:Awaited<ReturnType<NonNullable<typeof this.ops.inspect>>>;
    try{thread=await this.ops.inspect(before.runtime,peer.sessionId!);}catch{return false;}
    if(thread?.id!==peer.sessionId||!['active','idle'].includes(thread.status?.type??'')||codexSubagent(thread))return false;
    const after=eligible();if(!after||after.record.pairId!==before.record.pairId||after.record.membershipId!==before.record.membershipId||
      after.runtime.id!==before.runtime.id||after.runtime.pid!==before.runtime.pid||after.runtime.procStart!==before.runtime.procStart||holderTopology(this.store,peer)!==topology)return false;
    this.ops.enabled(after.current);writeHosting(this.store,after.current,{phase:undefined,verified:true,reason:undefined,userStep:undefined,attempts:0,nextAt:undefined});
    this.store.event('hosting.adopted',{peerId:peer.id,pairId:after.record.pairId,sessionId:peer.sessionId,reconciled:true});return true;
  }
  async adopt(peer:Peer,options:{home?:string;cwd?:string}={}):Promise<unknown>{
    const requestedPair=this.assert(peer),id=peer.sessionId!;
    return this.run(peer,'adopt',async cancelled=>{
      peer=this.store.peer(peer.id);this.ops.enabled(peer);
      const pair=requestedPair;
      if(cancelled()||!this.store.membershipMatches(peer.id,pair)||peer.sessionId!==id)throw new BridgeError('session_changed','等待托管切换期间，原房间、会话或用户选择已经改变。');
      const prior=hostingRecord(this.store,peer);
      const home=options.home??prior?.configHome??this.store.endpoints(peer.id).find(ep=>ep.configHome)?.configHome;
      if(!home)throw new BridgeError('original_home_changed','无法核验原 CODEX_HOME，请用 --home 明确指定。');
      if(prior?.configHome&&!sameDirectory(prior.configHome,home)||this.store.endpoints(peer.id).some(ep=>ep.configHome&&!sameDirectory(ep.configHome,home)))throw new BridgeError('original_home_changed','指定配置目录与原会话不一致，未切换托管。');
      if(options.cwd&&!sameDirectory(options.cwd,peer.cwd))throw new BridgeError('cwd_mismatch',`原目录为 ${peer.cwd}，请求目录为 ${options.cwd}；请先在原生窗口明确选择目录。`);
      let topology=holderTopology(this.store,peer),owner=peer.owner;
      const guard=(checkHolder=true)=>{const current=this.store.peer(peer.id);this.ops.enabled(current);if(current.owner!==owner||current.sessionId!==id||!this.store.membershipMatches(current.id,pair)||cancelled()||hostingRecord(this.store,current)?.released||this.store.setting('managedSessionConflict:'+peer.id)||this.store.setting('managedRuntimeConflict:'+peer.id)||checkHolder&&holderTopology(this.store,current)!==topology)throw new BridgeError('session_changed','托管切换期间会话、房间或原生持有者已经改变。');return current;};
      if(peer.owner==='nxbridge'&&this.store.endpoint(peer.id)&&peer.state!=='offline'){
        await this.settleOwned(peer);return{status:hostingGate(this.store,this.store.peer(peer.id))?'held':'paired',hosting:this.view(this.store.peer(peer.id))};
      }
      writeHosting(this.store,peer,{background:true,released:false,reason:undefined,userStep:undefined},home);
      try{
        const state=peer.owner==='nxbridge'?'dead':await this.ops.holder(peer),current=guard();
        if(state==='alive'){writeHosting(this.store,peer,{phase:undefined,reason:'holder_active',userStep:'已记录后台托管选择；原窗口退出后继续原会话。'});return{status:'paired',hosting:this.view(this.store.peer(peer.id))};}
        if(state==='unknown')throw new BridgeError('holder_unknown','原窗口或线程是否已退出尚无法核验，未启动第二个运行时。');
        this.human(current);
        this.store.transaction(()=>{guard();const binding=this.store.bindings.current(peer.id);if(binding)this.store.bindings.save({...binding,active:false});this.store.deactivate(peer.id);this.store.updatePeer(peer.id,{owner:'nxbridge',state:'offline'});writeHosting(this.store,this.store.peer(peer.id),{background:true,released:false,phase:'adopting',verified:false},home);const proof=this.store.setting<any>('managedLaunchProof:'+peer.id);this.store.setSetting('managedLaunchProof:'+peer.id,{...(proof?.sessionId===id?proof:{}),sessionId:id,configHome:home,adopted:true});});
        peer=this.store.peer(peer.id);owner=peer.owner;topology=holderTopology(this.store,peer);
        const profile=await waitForSessionProfile(sessionFile(home,id),id,undefined,{guard});
        if(profile.readFailure!=='missing')assertSessionProfileAvailable(profile);
        if(!profile.verified)throw new BridgeError('session_not_found','原配置目录中没有可核验的同 ID 持久历史；未创建新会话。');
        if(profile.settings.cwd&&!sameDirectory(profile.settings.cwd,peer.cwd)||!profile.settings.cwd&&profile.meta.cwd&&!sameDirectory(profile.meta.cwd,peer.cwd))throw new BridgeError('cwd_mismatch',`原生会话目录为 ${profile.settings.cwd??profile.meta.cwd}，成员目录为 ${peer.cwd}；请先在原窗口选择。`);
        await this.assertNoExternalHolder(peer);guard();
        const affinity=this.store.setting<LaunchProfileAffinity>('managedLaunchProof:'+peer.id),launch=await prepareOwnedLaunch(await selectSessionLaunch('codex',this.config,{home:this.home,sessionId:id,configHome:home,cwd:peer.cwd,
          ...(affinity?.executable?{executable:affinity.executable,profileId:affinity.profileId,profileSource:affinity.profileSource}:{})},{writer:profile.meta.cli_version}));

        const environmentProfile=launchEnvironmentProfile(launch);
        guard();this.store.setSetting('managedLaunchProof:'+peer.id,{sessionId:id,configHome:home,executable:launch.executable.command,profileId:environmentProfile?.id,profileSource:launch.profileSourceDecision?affinity?.profileSource:launchProfileSource(environmentProfile),version:launch.version!.trim(),adopted:true});
        await timeCodexRestart('prepare_hosting',()=>this.ops.prepare(this.store.peer(peer.id)));guard(false);
        if(!this.store.endpoint(peer.id)||this.store.peer(peer.id).state==='offline')throw new BridgeError('policy_verification_failed','原会话尚未完成权限核验，消息继续保留。');
        writeHosting(this.store,this.store.peer(peer.id),{phase:undefined,verified:true,reason:undefined,userStep:undefined,attempts:0,nextAt:undefined});this.store.event('hosting.adopted',{peerId:peer.id,pairId:pair.id,sessionId:id});
        return{status:'paired',hosting:this.view(this.store.peer(peer.id))};
      }catch(error){
        const current=this.store.getPeer(peer.id);
        if(current?.sessionId===id&&current.owner===owner&&this.store.membershipMatches(peer.id,pair)&&!cancelled())this.failed(current,error,'adopting');
        throw error;
      }
    });
  }
  async release(peer:Peer):Promise<unknown>{
    const membership=this.assert(peer),id=peer.sessionId!;
    const request=()=>{
      const current=this.store.peer(peer.id);this.ops.enabled(current);
      if(current.sessionId!==id||!this.store.membershipMatches(current.id,membership))throw new BridgeError('session_changed','释放前，房间或原会话已经改变。');
      return current;
    };

    const pending=this.pending.get(peer.id);
    if(pending?.kind==='adopt'){this.human(request());pending.cancel();}
    return this.run(peer,'release',async()=>{
      peer=request();const prior=hostingRecord(this.store,peer),lease=this.store.setting<any>('takeover:'+peer.id),topology=holderTopology(this.store,peer),owner=peer.owner;
      const unchanged=()=>{
        const current=request();
        if(current.owner!==owner||holderTopology(this.store,current)!==topology||this.store.setting<{id:string}>('takeover:'+peer.id)?.id!==lease?.id)throw new BridgeError('session_changed','释放核验期间原生持有者已经改变。');
        this.human(current);return current;
      };
      if(prior?.released&&peer.owner==='user'&&(!prior.phase||prior.phase==='awaiting_window'&&prior.verified))return{status:'paired',hosting:this.view(peer)};
      if(lease?.foreground&&(await probeProcesses([lease.foreground]))[0]==='alive'){
        unchanged();
        this.store.transaction(()=>{this.store.updatePeer(peer.id,{owner:'user'});writeHosting(this.store,this.store.peer(peer.id),{background:false,released:true,phase:undefined,verified:true,reason:undefined});});return{status:'paired',hosting:this.view(this.store.peer(peer.id))};
      }
      if(lease)throw new BridgeError('holder_unknown','临时接管窗口尚未核验退出，请返回原窗口后重试。');
      this.human(peer);const runtime=runtimeFor(this.home,{peerId:peer.id});
      if(peer.owner==='user'&&!runtime&&(!prior?.phase||prior.phase==='adopting')){
        if(pending?.kind==='adopt'||prior?.phase==='adopting'){
          const holder=await this.ops.holder(peer);peer=unchanged();
          if(holder==='dead')closeHostedWindow(this.store,peer);
        }
        return this.waiting(this.store.peer(peer.id));
      }
      if(!runtime&&prior?.released&&!this.store.endpoint(peer.id)){closeHostedWindow(this.store,peer);writeHosting(this.store,this.store.peer(peer.id),{phase:'awaiting_window',verified:true,reason:undefined});return{status:'paired',hosting:this.view(this.store.peer(peer.id))};}
      if(runtime){
        const exited=await this.retireExitedRuntime(runtime,unchanged);unchanged();
        if(exited){closeHostedWindow(this.store,peer);this.store.updatePeer(peer.id,{owner:'user'});writeHosting(this.store,this.store.peer(peer.id),{background:false,released:true,phase:'awaiting_window',verified:true,reason:undefined});return{status:'paired',hosting:this.view(this.store.peer(peer.id))};}
      }
      const stopEpoch=this.store.endpoint(peer.id)?.epoch??(runtime?this.store.endpoints(peer.id).find(ep=>ep.address===runtime.value.endpoint)?.epoch:undefined);
      const releasingTopology=holderTopology(this.store,peer,stopEpoch);
      const guard=()=>{
        const current=request(),record=hostingRecord(this.store,current);
        if(current.owner!=='user'||record?.phase!=='releasing'||!record.released||holderTopology(this.store,current,stopEpoch)!==releasingTopology||this.store.setting('takeover:'+peer.id))throw new BridgeError('session_changed','释放期间会话、选择或原生持有者已变化。');
        return current;
      };
      const fail=(error:unknown)=>{
        try{this.failed(guard(),error,'releasing');}catch(check){if((check as BridgeError).code!=='session_changed')throw check;}
      };
      const beginRelease=()=>this.store.transaction(()=>{this.store.updatePeer(peer.id,{owner:'user'});writeHosting(this.store,this.store.peer(peer.id),{background:false,released:true,phase:'releasing',reason:undefined,verified:false});});
      if(runtime&&runtime.value.state!=='ready'&&this.ops.cleanup){
        beginRelease();
        try{
          await this.ops.cleanup(guard(),runtime.value.endpoint,guard);
          const remaining=runtimeFor(this.home,{peerId:peer.id});
          if(remaining&&!await this.retireExitedRuntime(remaining,guard))throw new BridgeError('holder_unknown','启动中的原后台尚未核验退出。');
          closeHostedWindow(this.store,guard());writeHosting(this.store,this.store.peer(peer.id),{phase:'awaiting_window',verified:true,reason:undefined});return{status:'paired',hosting:this.view(this.store.peer(peer.id))};
        }catch(error){fail(error);throw error;}
      }
      const endpoint=this.store.endpoint(peer.id)??(runtime?{peerId:peer.id,address:runtime.value.endpoint,epoch:runtime.value.endpoint,mode:'app-server' as const,pid:runtime.value.pid??null,procStart:runtime.value.procStart??null,configHome:runtime.value.configHome,active:false,seenAt:Date.now()}:this.store.endpoints(peer.id).filter(ep=>ep.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0]);
      if(!endpoint)throw new BridgeError('holder_unknown','没有可核验的原后台端点，未报告可以打开原会话。');
      beginRelease();
      try{await timeCodexRestart('old_runtime',()=>this.ops.stop(this.store.peer(peer.id),endpoint,guard));closeHostedWindow(this.store,guard());writeHosting(this.store,this.store.peer(peer.id),{phase:'awaiting_window',verified:true,userStep:`原后台已退出。按平时方式打开原会话 ${id}（目录 ${peer.cwd}）。`});return{status:'paired',hosting:this.view(this.store.peer(peer.id))};}
      catch(error){fail(error);throw error;}
    });
  }
  private async retireExitedRuntime(record:RuntimeRecord,guard:()=>void):Promise<boolean>{
    if(await managedRuntimeNativeState(this.home,record.value)!=='dead')return false;
    const state=await managedRuntimeState(this.home,record.value);guard();
    const latest=record.value.peerId?runtimeFor(this.home,{peerId:record.value.peerId}):runtimeFor(this.home,{id:record.value.id});
    if(!latest)return true;
    const identity=(value:ManagedRuntime)=>JSON.stringify([value.peerId,value.owner,value.kind,value.sessionId,value.endpoint,value.pid,value.procStart,value.wrapperPid,value.wrapperProcStart,value.state]);
    if(latest.value.id!==record.value.id||identity(latest.value)!==identity(record.value))throw new BridgeError('session_changed','核验退出期间后台运行时已经改变。');
    if(state==='dead')removeManagedRuntime(latest);
    else if(latest.value.kind==='owned'&&latest.value.state!=='failed'){latest.value.state='failed';saveManagedRuntime(this.home,latest.value);}
    return true;
  }
  private async assertNoExternalHolder(peer:Peer):Promise<void>{
    const targetHome=hostingRecord(this.store,peer)?.configHome,records=managedRuntimes(this.home),owned=ownedProcesses(this.home).records;
    const rows=await(this.ops.processes?.('codex')??knownNativeProcesses(this.home,'codex',targetHome));
    for(const {value:runtime} of records){
      if(runtime.peerId===peer.id||runtime.configHome&&!sameDirectory(runtime.configHome,hostingRecord(this.store,peer)?.configHome??''))continue;
      const state=await managedRuntimeNativeState(this.home,runtime);if(state==='dead')continue;
      const endpoint:Endpoint={peerId:peer.id,mode:'app-server',address:runtime.endpoint,epoch:runtime.id,pid:runtime.pid??null,procStart:runtime.procStart??null,configHome:runtime.configHome,seenAt:Date.now(),active:true};
      const loaded=state==='alive'&&this.ops.loaded?await this.ops.loaded(peer,endpoint):'unknown';
      if(loaded!=='dead')throw new BridgeError(loaded==='alive'?'holder_active':'holder_unknown','另一后台仍可能持有原会话（端点 '+runtime.endpoint+'）；等待原线程卸载后再接手。');
    }
    const deadline=Date.now()+10000;
    for(const row of rows){
      if(Date.now()>deadline)throw new BridgeError('holder_unknown','原生持有者核验尚未完成，请稍后重试。');
      if(records.some(r=>r.value.pid===row.pid&&r.value.procStart===row.startedAt)||owned.some(r=>r.identity.pid===row.pid&&r.identity.startedAt===row.startedAt))continue;
      try{
      const identity=await(this.ops.identity??processIdentity)(row.pid);
      if(identity.startedAt!==row.startedAt)throw new BridgeError('holder_unknown','原生进程在核验期间变化。');
      const configHome=row.configHome??await nativeConfigHome(identity,'codex');if(configHome&&targetHome&&!sameDirectory(configHome,targetHome))continue;
      const args=await codexArguments(identity,1500);
      if(args.includes('--managed-daemon')){
        const loaded=this.ops.daemon?await this.ops.daemon(peer,{pid:identity.pid,procStart:identity.startedAt}):'unknown';
        if(loaded!=='dead')throw new BridgeError(loaded==='alive'?'holder_active':'holder_unknown',`共享 Codex daemon（PID ${row.pid}）${loaded==='alive'?'仍加载原会话':'的线程状态尚无法核验'}；请先在 ChatGPT 或 Codex 窗口关闭该会话，然后重试。`);
        continue;
      }
      if(!codexAppServerArguments(args)&&args.includes(peer.sessionId!))throw new BridgeError('holder_active',`原会话仍由 Codex 窗口 PID ${row.pid} 持有，请退出该窗口后重试。`);
      if(codexAppServerArguments(args)&&!args.includes('--managed-daemon')&&!args.includes('proxy')&&!args.some(arg=>/[\\/]app-server-(?:control|daemon)[\\/]/i.test(arg)))throw new BridgeError('holder_unknown',`原生 App Server（PID ${row.pid}）可能仍持有原会话，当前无法观察其线程。请先在 ChatGPT 应用中关闭该会话；若仍受阻，完全退出 ChatGPT 应用或对应 Codex 应用，再运行 nxbridge adopt codex --member ${peer.id} 重试。`);
      }catch(error){
        const code=(error as {code?:string}).code;if(code==='process_missing')continue;

        if(['ENOENT','ESRCH','process_identity_unknown'].includes(code??''))try{await(this.ops.identity??processIdentity)(row.pid);}catch(current){if((current as {code?:string}).code==='process_missing')continue;}
        throw error;
      }
    }
  }
}
