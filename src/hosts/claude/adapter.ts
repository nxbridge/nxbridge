import path from 'node:path';
import { EventEmitter } from 'node:events';
import {BridgeError} from '../../shared/errors.js';
import {type BridgeConfig,type DeliveryResult,type Endpoint,type Peer,type RegisterInput} from '../../types.js';
import {bridgeHome} from '../../shared/local-paths.js';
import {delay} from '../../shared/time.js';
import {readJson,sameDirectory} from '../../shared/files.js';
import {readJsonAfterWrite} from '../../shared/file-observation.js';
import {runCli} from '../../process/host-command.js';
import { prepareOwnedLaunch, recordHostLaunch, selectHostLaunch } from '../host-launch.js';
import { isRenamedWindowsHostImage, isStandaloneClaudeImage } from '../host-image.js';
import { selectSessionLaunch } from '../session-launch.js';
import {claudeBackgroundHost,liveProcess,processIdentity,processAncestors,processArguments,matchesProcess,type ProcessIdentity} from '../../process/process.js';
import type { CommonHostOps, DeliveryMessage, EffectiveModelProfile, HostRuntimeProbe } from '../host-contract.js';
import { deliverClaudeInbox, type SessionRecord } from './claude-inbox.js';
import { ClaudeReplySockets } from './claude-reply-sockets.js';
import { claudeBackground, claudeBackgroundMode, requireClaudeBackground, CLAUDE_UNRESOLVED_LAUNCH_NOTICE } from './claude-capability.js';
import { assertClaudeChildRelease, assertClaudeChildStopGeneration, claudeChild, childCall, ensureClaudeChild, findClaudeChild, stopClaudeChild, type ClaudeChildLaunchAffinity, type ClaudeChildLaunchCause, type ClaudeChildStopGeneration } from './claude-child.js';
import {assertClaudeUnwatched} from './claude-session.js';
import {probePeerRuntime} from '../../broker/health/probe.js';
import { assertNativeSupervisorRegistration, beginNativeLaunch, bindNativeLaunch, captureNativeProcess, failNativeLaunch, forgetNativeOwnership, isNativeResumeObservation, nativeLaunchHandle, nativeOwnership, nativeOwnershipForSession, nativeSupervisorAvailable, nativeSupervisorIdentity, saveNativeOwnership, verifyNativeSupervisorIdentity } from '../../process/owned-native.js';
import { ownedProcesses, ownedRecordMatchesGeneration, ownedRecordPredatesBoot, predatesLinuxBoot, releaseOwnedProcess, retireOwnedProcessRecord, type OwnedProcessRecord } from '../../process/owned-processes.js';
import { ownedProcessState, stopOwnedProcess } from '../../process/process-stop.js';
import type {ClaudeNativeReservation,ClaudeNativeRetirement} from '../../storage/process-retirements.js';
import type { NativeOwnership } from '../../process/owned-native.js';
import { restoreState } from '../../broker/pairing/pair-restore.js';
import { markOwnedCreationAbsent, ownedClaudeArgs, claudeInboxLaunchArgs } from '../owned-launch-policy.js';
import { requireClaudeBypassConsent } from './claude-autonomy.js';
import type { HostLaunch } from '../host-launch.js';
import { claudeProfileArgs } from '../../broker/profiles/profile-arguments.js';
import { profileChangeFailure } from '../../broker/profiles/partner-profile.js';
import type { PermissionClass,ModelProfile } from '../../types.js';
import {claudeRegistration} from './identity.js';
import {assertClaudeResumeOptions,claudePtyHistoryMatches} from './claude-resume.js';
import {assertRuntimeWorkloadIdle,configuredMcpInfrastructure,mcpCommands,nxbridgeMcpCommands,nxbridgeRuntimeInfrastructure} from '../../process/runtime-workload.js';

interface NativeAgent {id:string;sessionId:string;kind?:string;pid?:number;status?:string;state?:string}
interface NativeInventory {agents:NativeAgent[];supervisor:ProcessIdentity;launch:HostLaunch}
export type ClaudeReleaseGeneration={readonly kind:'child'}&ClaudeChildStopGeneration|{readonly kind:'native';readonly peerId:string}&ClaudeNativeReservation;
interface ClaudeReleaseControl {
  guard:()=>void;
  settled?:(receipt?:NonNullable<ClaudeNativeRetirement['settled']>)=>void;
  generation?:ClaudeReleaseGeneration;
  observeStopOnly?:boolean;
  legacyStopObservation?:true;
  acknowledgeStop?:()=>void;
  retainNativeProof?:boolean;
  deadline?:number;
}
const sameGeneration=(a:NativeOwnership['native'],b:NativeOwnership['native'])=>a?.pid===b?.pid&&a?.startedAt===b?.startedAt;
const nativeRetirementPending=(reason?:string)=>new BridgeError('claude_native_retirement_waiting',
  'Claude 原生后台预约尚未确认停止，保留原会话和窗口租约。'+(reason??''));

export class ClaudeAdapter extends EventEmitter implements CommonHostOps {
  modelProfile:(peer:Peer)=>ModelProfile=()=>({});
  private disabledMembers=new Set<string>();
  setEnabled(peer:Peer,_endpoint:Endpoint|undefined,enabled:boolean):void{if(enabled)this.disabledMembers.delete(peer.id);else this.disabledMembers.add(peer.id);}
  private requireMember(peer:Peer):void{if(this.disabledMembers.has(peer.id))throw new BridgeError('member_disabled','此成员的 nxbridge 已关闭，未访问原生宿主。');}
  private replySockets=new ClaudeReplySockets(receipt=>this.emit('receipt',receipt));
  private registrationProbes=new Map<string,{until:number;work:Promise<NativeOwnership|undefined>}>();
  private nativeRestartWaits=new Map<string,{launchId:string;at:number}>();
  private restartLaunches=new Map<string,{sessionId:string;launch:HostLaunch;inboxArgs:string[];profile?:ModelProfile}>();
  constructor(private config:BridgeConfig,private home=bridgeHome()){super();}
  probe(peer:Peer,endpoint?:Endpoint):Promise<HostRuntimeProbe>{return probePeerRuntime(peer,endpoint,this.home);}
  private childMode():boolean{return claudeBackgroundMode(claudeBackground(this.home,this.config))==='child';}

  private async submitLaunch(peer:Peer,intent:NativeOwnership,launch:HostLaunch,args:string[],beforeLaunch?:()=>void|Promise<void>,beforeCreate?:()=>void|Promise<void>):Promise<NativeOwnership>{
    let marked=false,submitted=false;
    try{
      launch.env.NXBRIDGE_OWNED_LAUNCH='claude:'+intent.id;launch.env.NXBRIDGE_MANAGED_PEER=peer.id;
      this.requireMember(peer);
      const prepared=this.restartLaunches.get(peer.id),inboxArgs=prepared?.sessionId===peer.sessionId&&prepared.launch===launch?prepared.inboxArgs:await claudeInboxLaunchArgs(this.home,launch);
      const output=await runCli('claude',[...args,...inboxArgs],{cwd:peer.cwd,home:this.home,config:this.config,launch,timeout:30000,beforeSpawn:async()=>{await beforeLaunch?.();await beforeCreate?.();marked=!!beforeCreate;},onSpawn:()=>{submitted=true;this.restartLaunches.delete(peer.id);}});
      recordHostLaunch(this.home,'claude-background',launch);
      const result={...intent,handle:nativeLaunchHandle(output)};saveNativeOwnership(result);return result;
    }catch(error){failNativeLaunch(intent,error,!submitted);throw marked&&!submitted?markOwnedCreationAbsent(error):error;}
  }
  async deliver(peer:Peer,endpoint:Endpoint,message:DeliveryMessage,sender:Peer):Promise<DeliveryResult>{
    this.requireMember(peer);
    return deliverClaudeInbox(peer,endpoint,message,sender,()=>endpoint.configHome??selectHostLaunch('claude',this.config,{cwd:peer.cwd,sessionId:peer.sessionId??undefined}).configHome,()=>this.replySockets.address(path.dirname(endpoint.address)));
  }
  async create(peer:Peer,beforeLaunch?:()=>void|Promise<void>,sourcePermission:PermissionClass='unknown',beforeCreate?:()=>void|Promise<void>):Promise<string>{
    this.requireMember(peer);
    requireClaudeBackground(this.home,this.config);
    let binding=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
    if(binding?.phase==='unproven')throw new BridgeError('resume_identity_mismatch','还没核实原会话的恢复条件，未创建另一个后台。');
    if(this.childMode())return(await ensureClaudeChild(this.home,this.config,peer,beforeLaunch,sourcePermission,beforeCreate,{modelProfile:this.modelProfile(peer)})).sessionId;
    const name=`nxbridge-${peer.id}`;
    if(binding?.releasedToUser)throw new BridgeError('process_owned_by_user','该后台会话已经交给用户窗口，未自动恢复。');
    if(binding&&predatesLinuxBoot(binding.bootId)&&binding.phase!=='failed'){
      if(!binding.sessionId)throw new BridgeError('claude_start_pending','上次后台启动的会话 ID 尚未确认，保留启动记录，未创建其他会话。请运行 doctor。');
      if(peer.sessionId&&peer.sessionId!==binding.sessionId)throw new BridgeError('session_changed','后台启动记录属于其他会话，未自动恢复。');
      await this.wake({...peer,sessionId:binding.sessionId},undefined,undefined,beforeLaunch);return binding.sessionId;
    }
    const launch=await prepareOwnedLaunch(selectHostLaunch('claude',this.config,{home:this.home,cwd:peer.cwd,configHome:binding?.configHome,executable:binding?.executable,profileId:binding?.profileId}));
    if(binding?.phase==='failed'){forgetNativeOwnership(binding);binding=undefined;}
    if(binding){
      const before=await this.list(undefined,launch.configHome);
      this.requireMember(peer);
      const launched=before.filter(value=>value.id===binding!.handle&&value.kind==='background');
      if(launched.length===1){const bound=binding.phase==='intent'?await bindNativeLaunch(binding,launched[0]):await captureNativeProcess(binding,launched[0]);return bound.sessionId!;}
      if(binding.phase==='bound'&&binding.sessionId){await this.wake({...peer,sessionId:binding.sessionId},undefined,undefined,beforeLaunch);return binding.sessionId;}
      throw new BridgeError('claude_start_pending','上次后台启动结果尚未核验；保留启动记录，未重复创建。请运行 doctor。');
    }
    requireClaudeBypassConsent(launch.configHome,peer.cwd);
    for(const note of launch.notes)this.emit('diagnostic',note);
    await beforeLaunch?.();binding={...await beginNativeLaunch(this.home,peer,launch.configHome),executable:launch.executable.command,profileId:launch.profile?.id,hostVersion:launch.profile?.version};saveNativeOwnership(binding);
    const profile=this.modelProfile(peer);
    binding=await this.submitLaunch(peer,binding,launch,['--bg','--name',name,...ownedClaudeArgs(sourcePermission,profile),...claudeProfileArgs(profile)],beforeLaunch,beforeCreate);
    for(let i=0;i<15;i++){
      const agents=await this.list(undefined,launch.configHome);
      const matches=agents.filter(r=>r.id===binding!.handle);
      if(matches.length===1&&matches[0].sessionId){binding=await bindNativeLaunch(binding,matches[0]);return binding.sessionId!;}
      if(matches.length>1)throw new BridgeError('ambiguous_implicit','发现多个同名后台会话，需要人工选择。');
      await delay(300);
    }
    throw new BridgeError('claude_start_pending','后台 Claude 尚未发布可核验的会话身份；检查工作目录信任及插件状态。');
  }
  async list(sessionId?:string,configHome?:string,timeout?:number):Promise<any[]>{const launch=selectHostLaunch('claude',this.config,{home:this.home,sessionId,configHome});if(!await nativeSupervisorAvailable(launch.configHome))return[];return JSON.parse(await runCli('claude',['agents','--json','--all'],{config:this.config,home:this.home,sessionId,launch,timeout}));}
  async setProfile(peer:Peer,_endpoint:Endpoint,profile:ModelProfile,guard:()=>void):Promise<EffectiveModelProfile>{
    let submitted=false;try{
    guard();this.requireMember(peer);
    const child=claudeChild(this.home,peer.id);
    if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','只能修改 nxbridge 自己启动的后台搭档的模型和推理强度；你自己打开的窗口请在那个窗口里设置。');
    if(child?.phase!=='active'||child.sessionId!==peer.sessionId)
      throw Object.assign(new BridgeError('profile_change_unsupported',`此 Claude 原生后台（成员 ${peer.id}）暂不能在保留会话 ID 的同时切换设置；请在新建搭档时指定。`),{model_message:`background Claude (${peer.id}, default native mode) cannot change model/effort live while keeping the same session; set the profile when creating a new bg member`});
    submitted=true;const result=await childCall<EffectiveModelProfile>(this.home,child,'profile',profile);guard();return result;
    }catch(error){throw profileChangeFailure(error,submitted);}
  }
  async readProfile(peer:Peer):Promise<EffectiveModelProfile>{
    this.requireMember(peer);const child=claudeChild(this.home,peer.id);
    if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','只能读取当前自有托管 Claude 的设置。');
    if(child?.phase!=='active'||child.sessionId!==peer.sessionId)throw new BridgeError('claude_child_offline','托管 Claude 尚未就绪，等待原生设置回读。');
    return childCall(this.home,child,'profile.get');
  }
  async corroborateRegistration(input:RegisterInput,proof:NativeOwnership):Promise<NativeOwnership|undefined>{
    if(!proof.handle||isNativeResumeObservation(proof)||proof.releasedToUser||predatesLinuxBoot(proof.bootId)||!input.endpoint.pid||!input.endpoint.procStart)return;
    const key=JSON.stringify([proof.id,proof.peerId,proof.handle,proof.configHome,proof.phase,proof.native,input.sessionId,input.endpoint.pid,input.endpoint.procStart]),cached=this.registrationProbes.get(key);if(cached&&cached.until>Date.now())return cached.work;
    let timer:ReturnType<typeof setTimeout>|undefined;const deadline=performance.now()+1500;
    const probe=(async()=>{
      const matches=(await this.list(input.sessionId,proof.configHome,1000)).filter(agent=>agent.kind==='background'&&agent.id===proof.handle&&agent.sessionId===input.sessionId&&agent.pid===input.endpoint.pid);
      if(matches.length!==1)return;
      const captured=await(proof.phase==='intent'?bindNativeLaunch:captureNativeProcess)(proof,matches[0],undefined,deadline);
      return captured.native?.startedAt===input.endpoint.procStart?captured:undefined;
    })();

    const work=Promise.race([probe,new Promise<undefined>((_resolve,reject)=>{timer=setTimeout(()=>reject(new BridgeError('managed_proof_unverified','后台归属核验超时，保留原启动记录。')),1500);})]).finally(()=>clearTimeout(timer));

    const forget=()=>{if(this.registrationProbes.get(key)?.work===work)this.registrationProbes.delete(key);};
    void work.then(result=>{if(!result)forget();},forget);
    this.registrationProbes.set(key,{until:Date.now()+30000,work});if(this.registrationProbes.size>128)this.registrationProbes.delete(this.registrationProbes.keys().next().value!);return work;
  }
  async handle(sessionId:string):Promise<string>{
    const matches=(await this.list(sessionId)).filter(a=>a.sessionId===sessionId);
    if(matches.length!==1||!matches[0].id)throw new BridgeError('ambiguous_background','无法确认唯一的 Claude 原生后台 handle。');
    return matches[0].id;
  }
  async discover(sessionId:string,peerId?:string,launchId?:string):Promise<RegisterInput|undefined>{
    if(launchId!==undefined){
      if(!peerId||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(launchId))return;
      const proof=nativeOwnership(this.home,peerId);
      if(!proof||proof.id!==launchId||proof.sessionId!==sessionId)return;
      return this.registerNativeHandle(proof,true);
    }
    const child=findClaudeChild(this.home,sessionId,peerId?[peerId]:[]);
    if(child){if(child.phase!=='active'||!child.native||!liveProcess(child.native.pid)||(await processIdentity(child.native.pid)).startedAt!==child.native.startedAt)return;return child.registration?{...child.registration,state:child.human?'needsHuman':undefined}:undefined;}
    const binding=nativeOwnershipForSession(this.home,sessionId),directory=selectHostLaunch('claude',this.config,{home:this.home,sessionId,configHome:binding?.configHome}).configHome;
    const live=(await this.list(sessionId,directory)).filter(a=>a.sessionId===sessionId&&a.pid&&liveProcess(a.pid));
    if(live.length>1)throw new BridgeError('ambiguous_endpoint','Claude 同一会话有多个存活实例。');
    if(!live.length)return undefined;
    const agent=live[0],captured:{record?:SessionRecord}={};
    if(binding?.phase==='bound'&&!binding.releasedToUser)await captureNativeProcess(binding,agent,record=>{captured.record=record;});
    else{
      let record:SessionRecord;
      try{record=await readJsonAfterWrite(path.join(directory,'sessions',`${agent.pid}.json`),performance.now()+250,{missing:true});}
      catch{throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，保留当前后台和启动记录。');}
      if(!record||typeof record.sessionId!=='string')throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，保留当前后台和启动记录。');
      if(record.sessionId!==sessionId||!matchesProcess(record,await processIdentity(agent.pid)))return undefined;captured.record=record;
    }
    const record=captured.record;if(!record?.messagingSocketPath)return undefined;
    const registration=claudeRegistration({record,pid:agent.pid},record.messagingSocketPath);registration.endpoint.configHome=directory;
    return{...registration,state:agent.status==='waiting'?'needsHuman':agent.status==='busy'?'busy':'ready'};
  }
  async wake(peer:Peer,_endpoint?:Endpoint,_signal?:AbortSignal,beforeLaunch?:(cause?:ClaudeChildLaunchCause,workerLaunchId?:string)=>void|Promise<void>,affinity?:ClaudeChildLaunchAffinity):Promise<void>{
    this.requireMember(peer);
    requireClaudeBackground(this.home,this.config);
    const previous=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
    if(previous?.phase==='unproven')throw new BridgeError('resume_identity_mismatch','还没核实原会话的恢复条件，未重复启动。');
    if(this.childMode()||peer.sessionId&&findClaudeChild(this.home,peer.sessionId,[peer.id])){
      const prepared=this.restartLaunches.get(peer.id),restart=prepared?.sessionId===peer.sessionId?prepared:undefined;
      await ensureClaudeChild(this.home,this.config,peer,beforeLaunch,undefined,undefined,{
        ...affinity,configHome:affinity?.configHome??restart?.launch.configHome,modelProfile:restart?restart.profile:affinity?.modelProfile,
      });
      this.restartLaunches.delete(peer.id);return;
    }
    if(previous?.sessionId&&previous.sessionId!==peer.sessionId)throw new BridgeError('session_changed','后台启动记录属于后继会话，未恢复旧会话或覆盖启动记录。');
    if(previous?.releasedToUser)throw new BridgeError('process_owned_by_user','该后台会话已经交给用户窗口，未自动恢复。');
    let binding=predatesLinuxBoot(previous?.bootId)?undefined:previous;
    const agents=await this.list(peer.sessionId??undefined,affinity?.configHome??previous?.configHome);
    if(binding?.phase==='intent'){
      const launched=agents.filter(a=>a.kind==='background'&&a.id===binding!.handle&&a.sessionId===peer.sessionId);
      if(launched.length!==1)throw new BridgeError('claude_start_pending','上次后台启动结果尚未核验，未重复恢复。');
      binding=await bindNativeLaunch(binding,launched[0]);
    }
    const live=agents.filter(a=>a.sessionId===peer.sessionId&&a.pid&&liveProcess(a.pid));
    if(live.length>1)throw new BridgeError('ambiguous_endpoint','同一 Claude 会话存在多个在线实例，未恢复或停止。');
    const existing=live[0];
    if(existing){
      this.nativeRestartWaits.delete(peer.id);
      if(existing.kind!=='background')throw new BridgeError('process_owned_by_user','该会话已由前台窗口运行，未认领用户窗口。');
      if(binding?.phase==='bound'){await captureNativeProcess(binding,existing);return;}
      const actual=await processIdentity(existing.pid);
      if(ownedProcesses(this.home).records.some(value=>!value.releasedToUser&&value.role==='claude-native'&&value.peerId===peer.id&&value.sessionId===peer.sessionId&&ownedRecordMatchesGeneration(value,actual)))return;
      throw new BridgeError('claude_launch_unverified','同一会话的在线进程不是 nxbridge 启动的，未认领用户窗口。');
    }
    if(binding?.native&&await ownedProcessState(binding.native)!=='dead')throw new BridgeError('claude_start_pending','原后台进程尚未核验退出，未重复恢复。');
    if(binding){

      const managed=agents.some(agent=>agent.kind==='background'&&agent.id===binding!.handle&&agent.sessionId===peer.sessionId&&['working','blocked'].includes(agent.state));
      const controllers=ownedProcesses(this.home).records.filter(value=>value.role==='claude-native'&&!value.releasedToUser&&
        value.peerId===peer.id&&value.sessionId===peer.sessionId&&value.proof.launchId===binding!.id&&
        (process.platform!=='linux'||!ownedRecordPredatesBoot(value))&&
        (value.identity.pid!==binding!.native?.pid||value.identity.startedAt!==binding!.native?.startedAt));
      const rebuilding=managed||(await Promise.all(controllers.map(value=>ownedProcessState(value.identity)))).some(state=>state!=='dead');
      const current=nativeOwnership(this.home,peer.id);
      if(current?.id!==binding.id||current.releasedToUser)throw new BridgeError('process_record_changed','核验退出期间后台归属已改变，未重复恢复。');
      if(rebuilding){
        let wait=this.nativeRestartWaits.get(peer.id);if(wait?.launchId!==binding.id){wait={launchId:binding.id,at:Date.now()};this.nativeRestartWaits.set(peer.id,wait);}
        if(Date.now()-wait.at>=60000)throw new BridgeError('claude_native_recovery_waiting','后台 Claude 的原会话超过一分钟没有恢复，配对和消息都已保留；需要先在 Claude 的后台列表里停止这个原会话（claude stop），nxbridge 随后会自动接着运行。');
        throw new BridgeError('claude_start_pending','原后台管理器或 PTY 正在恢复同一会话，等待它重新发布 Claude 身份，未重复启动。');
      }
    }
    this.nativeRestartWaits.delete(peer.id);
    const prepared=this.restartLaunches.get(peer.id),launch=prepared?.sessionId===peer.sessionId?prepared.launch:await prepareOwnedLaunch(await selectSessionLaunch('claude',this.config,{home:this.home,cwd:peer.cwd,sessionId:peer.sessionId??undefined,configHome:affinity?.configHome??previous?.configHome,executable:previous?.executable??affinity?.executable,profileId:previous?.profileId??affinity?.profileId}));
    assertClaudeResumeOptions(launch,previous?.nativeImage);
    if(await restoreState(peer,launch.configHome)==='gone')throw new BridgeError('session_not_found','原配置目录中没有该 Claude 会话，请先在原生窗口恢复原会话。');
    const current=nativeOwnership(this.home,peer.id,{includePreviousBoot:true}),expected=binding??previous;
    if(current?.id!==expected?.id||current?.bootId!==expected?.bootId||current?.releasedToUser)throw new BridgeError('process_record_changed','准备恢复期间后台归属已改变，未覆盖当前记录。');
    let intent:NativeOwnership={...await beginNativeLaunch(this.home,peer,launch.configHome),executable:launch.executable.command,profileId:launch.profile?.id,hostVersion:launch.profile?.version};saveNativeOwnership(intent);
    intent=await this.submitLaunch(peer,intent,launch,['--resume',peer.sessionId!,'--bg'],beforeLaunch);
    for(let i=0;i<20;i++){
      const matches=(await this.list(peer.sessionId??undefined,launch.configHome)).filter(a=>a.sessionId===peer.sessionId&&a.id===intent.handle);
      if(matches.length===1&&matches[0].pid&&liveProcess(matches[0].pid)){await bindNativeLaunch(intent,matches[0]);return;}
      await delay(250);
    }
    throw new BridgeError('resume_identity_mismatch','恢复后没有发现同一 ID 的存活 Claude；保持原配对，请核对是否创建了副本。');
  }
  async createManualCopy(peer:Peer,source:NativeOwnership,beforeLaunch:()=>void|Promise<void>):Promise<string>{
    this.requireMember(peer);
    if(peer.owner!=='nxbridge'||peer.sessionId!==source.sessionId||source.releasedToUser||predatesLinuxBoot(source.bootId))throw new BridgeError('claude_launch_unverified','自动权限恢复缺少原后台启动证明。');
    if(nativeOwnership(this.home,peer.id))throw new BridgeError('claude_start_pending','后台已有未结算启动，未重复创建权限恢复副本。');
    const launch=await prepareOwnedLaunch(await selectSessionLaunch('claude',this.config,{home:this.home,cwd:peer.cwd,sessionId:peer.sessionId!,configHome:source.configHome,executable:source.executable,profileId:source.profileId}));
    await beforeLaunch();
    let intent:NativeOwnership={...await beginNativeLaunch(this.home,{...peer,sessionId:null},launch.configHome),executable:launch.executable.command,profileId:launch.profile?.id,hostVersion:launch.profile?.version};saveNativeOwnership(intent);

    intent=await this.submitLaunch(peer,intent,launch,['--resume',peer.sessionId!,'--bg','--permission-mode','default'],beforeLaunch);
    const registration=await this.manualCopyRegistration(peer);
    if(!registration)throw new BridgeError('claude_start_pending','手动审批后台尚未发布可核验身份；保留启动记录，不重复创建。');
    return registration.sessionId;
  }
  async manualCopyRegistration(peer:Peer):Promise<RegisterInput|undefined>{
    const proof=nativeOwnership(this.home,peer.id);
    if(proof)return this.registerNativeHandle(proof);
  }
  protected async officialNativeInventory(scope:{configHome:string;sessionId?:string},supervisor:ProcessIdentity,readSupervisor=verifyNativeSupervisorIdentity,deadline?:number):Promise<NativeInventory|undefined>{
    const {configHome,sessionId}=scope;
    if(!supervisor.image||!path.isAbsolute(supervisor.image))return;
    const knownImage=process.platform==='win32'?isRenamedWindowsHostImage(supervisor.image,'claude'):isStandaloneClaudeImage(supervisor.image);
    if(!/^claude(?:\.exe)?$/i.test(supervisor.name)&&!knownImage)return;

    const config={...this.config,claudeCommand:undefined,claudeBinary:undefined,claudeHome:configHome};
    const selected=selectHostLaunch('claude',config,{home:this.home,sessionId,configHome,executable:supervisor.image});
    const launch={...selected,executable:{command:supervisor.image,prefix:[]},explicitExecutable:true};
    const result:unknown=JSON.parse(await runCli('claude',['agents','--json','--all'],{config,home:this.home,timeout:5000,deadline,launch}));
    const current=await readSupervisor(configHome);
    if(current?.pid!==supervisor.pid||current.startedAt!==supervisor.startedAt||current.image!==supervisor.image||
      !Array.isArray(result)||!result.every(agent=>agent&&typeof agent.id==='string'&&typeof agent.sessionId==='string'))return;
    return{agents:result,supervisor,launch};
  }
  private async officialResumeInventory(proof:NativeOwnership,requireAbsenceProof=false):Promise<NativeAgent[]|undefined>{
    const readSupervisor=requireAbsenceProof?verifyNativeSupervisorIdentity:nativeSupervisorIdentity;
    const supervisor=await readSupervisor(proof.configHome);
    if(!supervisor)return requireAbsenceProof?[]:undefined;
    return (await this.officialNativeInventory(proof,supervisor,readSupervisor))?.agents;
  }

  async observeResumeHandle(proof:NativeOwnership):Promise<{differentSession:boolean;originalAbsent:boolean}|undefined>{
    if(!proof.handle||!proof.sessionId||proof.releasedToUser||proof.phase!=='intent'&&!isNativeResumeObservation(proof))return;
    const agents=await this.officialResumeInventory(proof,true);
    if(!agents)return;
    const returned=agents.filter(agent=>agent.id===proof.handle);
    if(returned.length>1)return;
    return {differentSession:returned.some(agent=>agent.kind==='background'&&agent.sessionId!==proof.sessionId),
      originalAbsent:!agents.some(agent=>agent.sessionId===proof.sessionId&&
        (agent.pid||!['completed','exited','failed','stopped'].includes(agent.state??'')))};
  }
  private async registerNativeHandle(proof:NativeOwnership,exact=false):Promise<RegisterInput|undefined>{
    if(!proof.handle||proof.releasedToUser||proof.phase==='failed'||proof.phase==='unproven')return;
    const agents=exact?await this.officialResumeInventory(proof):await this.list(undefined,proof.configHome,5000);
    const matches=(agents??[]).filter(agent=>agent.id===proof.handle&&agent.kind==='background');
    if(matches.length!==1||!matches[0].sessionId)return;
    if(exact){
      const current=nativeOwnership(this.home,proof.peerId);
      if(current?.id!==proof.id||current.phase!==proof.phase||current.releasedToUser||current.sessionId!==proof.sessionId||
        current.handle!==proof.handle||!sameDirectory(current.configHome,proof.configHome)||
        current.native?.pid!==proof.native?.pid||current.native?.startedAt!==proof.native?.startedAt)return;
    }
    const captured:{record?:SessionRecord}={};
    proof=await(proof.phase==='intent'?bindNativeLaunch:captureNativeProcess)(proof,matches[0],record=>{captured.record=record;});
    const agent=matches[0],record=captured.record;if(!agent.pid||!proof.native||!record?.messagingSocketPath)return;
    const registration=claudeRegistration({record,pid:agent.pid},record.messagingSocketPath);
    return{...registration,endpoint:{...registration.endpoint,configHome:proof.configHome},state:agent.status==='waiting'?'needsHuman':agent.status==='busy'?'busy':'ready'};
  }
  async preflightRestart(peer:Peer,endpoint:Endpoint):Promise<ModelProfile|undefined>{
    this.requireMember(peer);requireClaudeBackground(this.home,this.config);
    const child=claudeChild(this.home,peer.id),binding=nativeOwnership(this.home,peer.id);
    const launch=await prepareOwnedLaunch(await selectSessionLaunch('claude',this.config,{home:this.home,cwd:peer.cwd,sessionId:peer.sessionId??undefined,configHome:child?.configHome??binding?.configHome??endpoint.configHome,executable:child?.executable??binding?.executable,profileId:child?.profileId??binding?.profileId}));
    if(!child&&!this.childMode())assertClaudeResumeOptions(launch,binding?.nativeImage);
    if(await restoreState(peer,launch.configHome)==='gone')throw new BridgeError('session_not_found','原配置目录中没有该 Claude 会话，未停止原进程。');
    if(child?.launchSourcePermission!==undefined||endpoint.nativePermission?.mode==='bypassPermissions')requireClaudeBypassConsent(launch.configHome,peer.cwd);
    const inboxArgs=await claudeInboxLaunchArgs(this.home,launch,true);

    const actual=child?await childCall<ModelProfile>(this.home,child,'profile.get'):undefined,profile=actual?{model:actual.model,...(actual.effort!==undefined?{effort:actual.effort}:{})}:undefined;this.requireMember(peer);
    this.restartLaunches.set(peer.id,{sessionId:peer.sessionId!,launch,inboxArgs,profile});
    return profile;
  }
  async assertIdleWorkload(peer:Peer,endpoint:Pick<Endpoint,'pid'|'procStart'|'configHome'|'nativeSession'>):Promise<void>{
    if(!endpoint.pid||!endpoint.procStart)throw new BridgeError('runtime_workload_unverified','缺少原生进程代次，未停止 Claude。');
    const child=claudeChild(this.home,peer.id),binding=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
    if(predatesLinuxBoot(child?.bootId)||predatesLinuxBoot(binding?.bootId))throw new BridgeError('process_record_changed','上次系统启动的进程归属已失效，未停止 Claude。');
    const native=await processIdentity(endpoint.pid);
    if(native.startedAt!==endpoint.procStart)throw new BridgeError('process_record_changed','原生 Claude 代次已改变，未停止。');
    const identities=[child?.worker,child?.wrapper,child?.native,binding?.native].filter(Boolean);
    const owners=ownedProcesses(this.home).records.filter(record=>!record.releasedToUser&&!(process.platform==='linux'&&ownedRecordPredatesBoot(record))&&
      record.peerId===peer.id&&(!record.sessionId||record.sessionId===peer.sessionId)&&
      (record.proof.launchId===binding?.id||identities.some(identity=>identity!.pid===record.identity.pid&&identity!.startedAt===record.identity.startedAt)||record.native?.pid===native.pid&&record.native.startedAt===native.startedAt));
    const configHome=endpoint.configHome??child?.configHome??binding?.configHome;
    const commands=configHome?nxbridgeMcpCommands(this.home,'claude',configHome):[];
    for(const file of [configHome&&path.join(configHome,'.claude.json'),path.join(peer.cwd,'.mcp.json')]){
      if(!file)continue;
      try{const config=readJson<any>(file);commands.push(...mcpCommands(config.mcpServers),...mcpCommands(config.projects?.[peer.cwd]?.mcpServers));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new BridgeError('runtime_workload_unverified','无法读取原会话的 MCP 启动配置，未停止 Claude。');}
    }
    await assertRuntimeWorkloadIdle({native,owners,infrastructure:async candidate=>
      (!child&&await this.nativePtyInfrastructure(peer,native,candidate,binding,owners,endpoint.nativeSession?.transcriptPath))||
      await nxbridgeRuntimeInfrastructure(this.home,candidate)||configuredMcpInfrastructure(native,commands,candidate)});
  }
  private async nativePtyInfrastructure(peer:Peer,native:ProcessIdentity,candidate:ProcessIdentity,binding:NativeOwnership|undefined,owners:OwnedProcessRecord[],transcript?:string):Promise<boolean>{
    if(!binding||binding.phase!=='bound'||binding.releasedToUser||!binding.handle||!binding.nativeImage||
      binding.peerId!==peer.id||binding.sessionId!==peer.sessionId||binding.native?.pid!==native.pid||binding.native.startedAt!==native.startedAt||
      candidate.pid!==native.parentPid||!native.image||!candidate.image||
      !sameDirectory(binding.nativeImage,native.image)||!sameDirectory(native.image,candidate.image))return false;
    const matches=(record:OwnedProcessRecord)=>record.role==='claude-native'&&record.proof.kind==='native-session'&&record.proof.launchId===binding.id&&
      record.peerId===peer.id&&record.sessionId===binding.sessionId&&record.handle===binding.handle&&!!record.configHome&&
      sameDirectory(record.configHome,binding.configHome)&&!record.releasedToUser&&ownedRecordMatchesGeneration(record,candidate);
    const owner=owners.find(matches);if(!owner)return false;

    const args=await processArguments(candidate,1500);
    if(!args.includes('--bg-pty-host'))return false;
    const selectors=(option:string)=>args.flatMap((arg,i)=>arg===option?[args[i+1]]:arg.startsWith(option+'=')?[arg.slice(option.length+1)]:[]);
    const sessionId=binding.sessionId!,ids=selectors('--session-id'),history=selectors('--resume');
    const initial=ids.length===1&&ids[0]===sessionId&&!history.length;
    const resumed=!ids.length&&history.length===1&&!!history[0]&&(history[0]===sessionId||!!transcript&&
      claudePtyHistoryMatches(history[0],transcript,binding.configHome,sessionId));
    if(!initial&&!resumed)throw new BridgeError('claude_pty_session_unverified','无法核对原生后台控制进程与会话历史的对应关系，已保留原会话。');
    const [currentNative,currentParent]=await processAncestors(native.pid,2,1500);
    if(currentNative?.startedAt!==native.startedAt||currentParent?.pid!==candidate.pid||
      currentParent.startedAt!==candidate.startedAt)return false;
    const current=nativeOwnership(this.home,peer.id);
    return !!current&&current.phase==='bound'&&!current.releasedToUser&&current.id===binding.id&&
      current.peerId===binding.peerId&&current.sessionId===binding.sessionId&&current.handle===binding.handle&&
      current.native?.pid===native.pid&&current.native.startedAt===native.startedAt&&current.nativeImage===binding.nativeImage&&
      sameDirectory(current.configHome,binding.configHome)&&
      ownedProcesses(this.home).records.some(record=>record.id===owner.id&&matches(record));
  }
  private async releaseGeneration(peer:Peer,expected:ClaudeReleaseGeneration,control:ClaudeReleaseControl):Promise<void>{
    const changed=()=>new BridgeError('process_record_changed','Claude 后台的停止归属已经变化，保留当前进程与记录。');
    const unverified=()=>new BridgeError('claude_release_pending','无法确认原 Claude 后台代次已退出，已保留原窗口与会话。');
    control.guard();
    if(expected.peerId!==peer.id||expected.sessionId!==peer.sessionId)throw changed();
    if(expected.kind==='child'){
      const guard=()=>{control.guard();assertClaudeChildStopGeneration(claudeChild(this.home,peer.id),expected);};
      guard();
      const record=claudeChild(this.home,peer.id)!;
      const result=await stopClaudeChild(this.home,record,undefined,undefined,guard,undefined,expected);
      assertClaudeChildStopGeneration(result,expected);
      if((await Promise.all([expected.native,expected.worker,...(expected.wrapper?[expected.wrapper]:[])].map(value=>ownedProcessState(value)))).some(state=>state!=='dead'))throw unverified();
      guard();control.settled?.();return;
    }
    return this.releaseNativeReservation(peer.id,expected,control);
  }
  private requiredNativeReservation(peerId:string,expected:ClaudeNativeReservation):NativeOwnership{
    const current=nativeOwnership(this.home,peerId,{includePreviousBoot:true});
    if(claudeChild(this.home,peerId)||!current||current.phase!=='bound'||current.releasedToUser||
      current.peerId!==peerId||current.id!==expected.launchId||current.handle!==expected.handle||
      current.sessionId!==expected.sessionId||current.bootId!==expected.bootId||
      !sameDirectory(current.home,this.home)||!sameDirectory(current.configHome,expected.configHome))
      throw new BridgeError('process_record_changed','Claude 后台预约归属已经变化，保留当前会话与记录。');
    return current;
  }
  private async releaseBoundNative(binding:NativeOwnership&{handle:string;sessionId:string},control?:ClaudeReleaseControl,
    beforeStop?:Parameters<ClaudeAdapter['release']>[1]):Promise<void>{
    const {id:launchId,peerId,handle,sessionId,configHome,bootId,native}=binding;
    const reservation={launchId,handle,sessionId,configHome,bootId,native};
    return this.releaseNativeReservation(peerId,reservation,{...control,guard:()=>control?.guard(),settled:receipt=>{
      if(!receipt)return;
      control?.settled?.(receipt);
      if(!control?.retainNativeProof)this.cleanupNativeRetirement(peerId,reservation,receipt,()=>control?.guard());
    }},beforeStop);
  }
  private reservationRecords(peerId:string,expected:ClaudeNativeReservation):OwnedProcessRecord[]{
    const {records}=ownedProcesses(this.home);
    return records.filter(record=>record.role==='claude-native'&&record.peerId===peerId&&record.sessionId===expected.sessionId&&
      !!record.configHome&&sameDirectory(record.configHome,expected.configHome)&&record.proof.kind==='native-session'&&
      record.proof.launchId===expected.launchId&&record.handle===expected.handle);
  }
  private async nativeRetirementInventory(expected:ClaudeNativeReservation,deadline?:number):Promise<NativeInventory>{
    let inventory:NativeInventory|undefined;
    try{
      const supervisor=await verifyNativeSupervisorIdentity(expected.configHome,Math.min(deadline??Infinity,performance.now()+1500),deadline);
      if(supervisor)inventory=await this.officialNativeInventory(expected,supervisor,
        deadline===undefined?undefined:directory=>verifyNativeSupervisorIdentity(directory,Math.min(deadline,performance.now()+250),deadline),deadline);
    }catch{                           }
    if(!inventory||inventory.agents.some(agent=>agent.pid!=null&&(!Number.isSafeInteger(agent.pid)||agent.pid<=0)))
      throw nativeRetirementPending('官方后台清单无法核验。');
    return inventory;
  }
  private assertNativeStop(configHome:string,sessionId:string,native:ProcessIdentity,assertOwner:()=>void):void{
    assertOwner();
    if(!liveProcess(native.pid))throw new BridgeError('claude_attachment_unverified','无法核验原 Claude 后台仍为可停止的无人接入代次。');
    assertClaudeUnwatched(configHome,sessionId,{pid:native.pid,procStart:native.procStartFt??native.procStart??native.startedAt});
  }
  private async releaseNativeReservation(peerId:string,expected:ClaudeNativeReservation,control:ClaudeReleaseControl,
    beforeStop?:Parameters<ClaudeAdapter['release']>[1]):Promise<void>{
    const guard=()=>{
      control.guard();
      if(control.legacyStopObservation===true){
        if(control.observeStopOnly!==true||!expected.native||claudeChild(this.home,peerId)||
          nativeOwnership(this.home,peerId,{includePreviousBoot:true}))throw nativeRetirementPending();
        return;
      }
      return this.requiredNativeReservation(peerId,expected);
    };
    const generation=(binding:NativeOwnership|undefined)=>binding?binding.native:expected.native;
    const related=(agent:NativeAgent)=>agent.id===expected.handle||agent.sessionId===expected.sessionId;
    const terminal=(agent:NativeAgent)=>!agent.pid&&['completed','exited','failed','stopped'].includes(agent.state??'');
    const reservationEntries=(inventory:NativeInventory)=>{
      const entries=inventory.agents.filter(agent=>agent.id===expected.handle);
      if(entries.length>1||entries.some(agent=>agent.sessionId!==expected.sessionId))throw nativeRetirementPending();
      return inventory.agents.filter(related);
    };
    const historicalStop=(entries:NativeAgent[],binding:NativeOwnership|undefined,supervisor:ProcessIdentity)=>{
      const [agent]=entries,receipt=binding?.stopReceipt;

      return entries.length===1&&!!agent&&agent.id===expected.handle&&agent.sessionId===expected.sessionId&&
        agent.kind==='background'&&agent.state==='done'&&!Object.hasOwn(agent,'pid')&&!Object.hasOwn(agent,'status')&&
        !!receipt&&!!binding?.native&&receipt.launchId===expected.launchId&&receipt.handle===expected.handle&&
        receipt.sessionId===expected.sessionId&&receipt.bootId===expected.bootId&&!predatesLinuxBoot(binding.bootId)&&
        typeof receipt.configHome==='string'&&sameDirectory(receipt.configHome,expected.configHome)&&
        sameGeneration(receipt.native,binding.native)&&sameGeneration(receipt.supervisor,supervisor);
    };
    const reservationStopped=(entries:NativeAgent[],binding:NativeOwnership|undefined,supervisor:ProcessIdentity)=>
      entries.every(terminal)||historicalStop(entries,binding,supervisor);
    const preflight=guard(),inventory=await this.nativeRetirementInventory(expected,control.deadline);
    let binding=guard();
    if(!sameGeneration(generation(preflight),generation(binding)))throw nativeRetirementPending();
    let entries=reservationEntries(inventory),observationDeadline:number|undefined,stoppedNative:NativeOwnership['native'];
    const stopped=reservationStopped(entries,binding,inventory.supervisor);

    if(stopped&&historicalStop(entries,binding,inventory.supervisor)&&control.deadline!==undefined){
      stoppedNative=binding?.native;
      observationDeadline=Math.min(control.deadline,performance.now()+3500);
    }
    if(!stopped){
      const live=entries.filter(agent=>!terminal(agent));
      const agent=live[0]!;
      if(!binding||binding.stopReceipt!==undefined||control.observeStopOnly||predatesLinuxBoot(binding.bootId)||live.length!==1||
        agent.id!==expected.handle||
        agent.sessionId!==expected.sessionId||agent.kind!=='background'||!agent.pid)
        throw nativeRetirementPending();

      if(agent.pid!==binding.native?.pid||await ownedProcessState(binding.native,{deadline:control.deadline})!=='alive'){
        try{
          const before=binding,proofDeadline=Math.min(control.deadline??Infinity,performance.now()+1500);
          binding=await captureNativeProcess(before,agent,undefined,proofDeadline,()=>{
            if(!sameGeneration(generation(guard()),before.native))throw nativeRetirementPending();
          },control.deadline);
        }
        catch{throw nativeRetirementPending();}
      }
      const identity=binding.native;
      if(!identity||identity.pid!==agent.pid||sameGeneration(identity,inventory.supervisor))throw nativeRetirementPending();
      const native=await processIdentity(identity.pid,{deadline:control.deadline}).catch(()=>undefined);
      if(native?.startedAt!==identity.startedAt)throw nativeRetirementPending();
      const assertOwner=()=>{
        const current=guard();
        if(current?.stopReceipt!==undefined||!sameGeneration(generation(current),identity))throw nativeRetirementPending();
        const records=this.reservationRecords(peerId,expected);
        if(records.some(record=>
          record.releasedToUser||record.windowsJob||record.posixGroup||record.windowsHolder))throw nativeRetirementPending();

        if(ownedProcesses(this.home).records.some(record=>record.peerId===peerId&&record.releasedToUser&&ownedRecordMatchesGeneration(record,native)))
          throw nativeRetirementPending();
        assertNativeSupervisorRegistration(expected.configHome,inventory.supervisor);
      };
      const beforeSpawn=()=>{

        if(control.deadline!==undefined&&control.deadline-performance.now()<10000)throw nativeRetirementPending();
        try{this.assertNativeStop(expected.configHome,expected.sessionId,native,assertOwner);}
        catch(error){if(error instanceof BridgeError&&['claude_attachment_unverified','session_changed'].includes(error.code))
          throw nativeRetirementPending();throw error;}
      };
      beforeSpawn();
      const commit=await beforeStop?.(agent);
      await this.stopOfficialNativeReservation(expected,inventory.launch,()=>{beforeSpawn();commit?.();},control.deadline);
      const stopped=guard();
      if(!stopped||!sameGeneration(stopped.native,identity))throw nativeRetirementPending();
      const {launchId,handle,sessionId,configHome,bootId}=expected,{pid,startedAt}=inventory.supervisor;

      saveNativeOwnership({...stopped,stopReceipt:{launchId,handle,sessionId,configHome,bootId,
        native:identity,supervisor:{pid,startedAt}}});
      control.acknowledgeStop?.();
      stoppedNative=identity;
      observationDeadline=Math.min(control.deadline??Infinity,performance.now()+3500);
    }
    const deadline=observationDeadline??control.deadline;
    let native:NativeOwnership['native'],records:OwnedProcessRecord[];
    let rereadAfterStop=!stopped;
    for(;;){
      if(observationDeadline!==undefined&&rereadAfterStop){
        if(!sameGeneration(generation(guard()),stoppedNative)||performance.now()>=observationDeadline)
          throw nativeRetirementPending('原生停止后的预约观察未完成。');
        const observed=await this.nativeRetirementInventory(expected,observationDeadline);
        if(!sameGeneration(observed.supervisor,inventory.supervisor))throw nativeRetirementPending();
        entries=reservationEntries(observed);
        if(entries.some(agent=>agent.pid&&agent.pid!==stoppedNative?.pid))throw nativeRetirementPending();
      }
      const known=guard();native=generation(known);
      if(stoppedNative&&!sameGeneration(native,stoppedNative))throw nativeRetirementPending();
      records=this.reservationRecords(peerId,expected);
      const currentRecords=records.filter(record=>!predatesLinuxBoot(record.bootId));
      if(records.some(record=>record.releasedToUser||record.windowsJob||record.posixGroup||record.windowsHolder)||
        currentRecords.some(record=>sameGeneration(record.identity,inventory.supervisor)))throw nativeRetirementPending('停止范围内有待核对的进程归属。');

      const previousBoot=predatesLinuxBoot(known?.bootId);
      const ownedIdentities=previousBoot?[]:[expected.native,native].filter(value=>value!==undefined);
      const identities=ownedIdentities.concat(currentRecords.map(record=>record.identity));
      if(!previousBoot&&!identities.length&&!records.length)throw nativeRetirementPending();
      const states=await Promise.all(identities.map(identity=>ownedProcessState(identity,{deadline})));
      if(reservationStopped(entries,known,inventory.supervisor)&&states.every(state=>state==='dead'))break;

      if(observationDeadline===undefined||states.includes('unknown')||performance.now()>=observationDeadline)
        throw nativeRetirementPending(states.some(state=>state!=='dead')?'尚未核验原启动的全部进程已经退出。':'尚未核验原预约在官方清单中已经停止。');
      await delay(Math.min(150,Math.max(0,observationDeadline-performance.now())));
      rereadAfterStop=true;
    }

    const refreshed=await this.nativeRetirementInventory(expected,deadline);
    const current=guard();
    if(!sameGeneration(refreshed.supervisor,inventory.supervisor)||!sameGeneration(generation(current),native)||
      !reservationStopped(reservationEntries(refreshed),current,refreshed.supervisor))throw nativeRetirementPending('最终清单中的预约或管理器代次已经变化。');
    assertNativeSupervisorRegistration(expected.configHome,refreshed.supervisor);
    const snapshot=(entries:OwnedProcessRecord[])=>entries.map(record=>JSON.stringify(record)).sort().join('\n');
    if(snapshot(this.reservationRecords(peerId,expected))!==snapshot(records)||deadline!==undefined&&performance.now()>=deadline)
      throw nativeRetirementPending('最终归属记录或退出核验期限已经变化。');
    control.settled?.({native,recordIds:records.map(record=>record.id).sort()});
  }
  protected stopOfficialNativeReservation(expected:ClaudeNativeReservation,launch:HostLaunch,beforeSpawn:()=>void,deadline?:number):Promise<string>{
    return runCli('claude',['stop',expected.handle],{config:this.config,home:this.home,timeout:10000,deadline,launch,beforeSpawn});
  }
  cleanupNativeRetirement(peerId:string,expected:ClaudeNativeReservation,receipt:NonNullable<ClaudeNativeRetirement['settled']>,guard:()=>void):void{
    guard();
    const current=nativeOwnership(this.home,peerId,{includePreviousBoot:true});
    if(current){

      const binding=this.requiredNativeReservation(peerId,expected);
      if(!sameGeneration(binding.native,receipt.native))throw nativeRetirementPending();
    }
    const records=this.reservationRecords(peerId,expected);
    if(records.some(record=>!receipt.recordIds.includes(record.id)||record.releasedToUser||
      record.windowsJob||record.posixGroup||record.windowsHolder))throw nativeRetirementPending();
    for(const record of records)retireOwnedProcessRecord(record,'owned-release',guard);
    if(current)forgetNativeOwnership(current);
  }
  async release(peer:Peer,beforeStop?:(agent:any)=>void|(()=>void)|Promise<void|(()=>void)>,control?:ClaudeReleaseControl):Promise<void>{
    if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','用户窗口不由 nxbridge 停止。');
    if(control?.generation)return this.releaseGeneration(peer,control.generation,control);
    control?.guard();
    let binding=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});

    const observation=isNativeResumeObservation(binding),unverifiedStop=()=>new BridgeError('claude_release_pending','未核实恢复回执的进程归属，不能确认原生停止结果。');
    if(binding?.phase==='unproven'){
      if(beforeStop||control?.settled)throw unverifiedStop();
      return;
    }
    const memberChild=claudeChild(this.home,peer.id);
    if(observation&&(!memberChild||memberChild.sessionId!==(peer.sessionId??binding?.sessionId))){
      if(beforeStop||control?.settled)throw unverifiedStop();
      return;
    }

    const child=memberChild;if(child){
      if(peer.sessionId&&child.sessionId!==peer.sessionId)throw new BridgeError('session_changed','托管 Claude 已切换会话，未停止。');
      const guard=()=>{control?.guard();assertClaudeChildRelease(this.home,child);};
      guard();
      const expected=child.launchId&&child.configHome&&child.worker&&child.native?{
        peerId:child.peerId,sessionId:child.sessionId,address:child.address,configHome:child.configHome,
        launchId:child.launchId,bootId:child.bootId,worker:child.worker,wrapper:child.wrapper,native:child.native,
      }:undefined;
      if(beforeStop){

        if(predatesLinuxBoot(child.bootId)||child.native&&(await Promise.all([child.native,child.worker,child.wrapper].filter(Boolean).map(identity=>ownedProcessState(identity!)))).every(state=>state==='dead'))return;
        if(!child.idleStop)throw new BridgeError('claude_idle_stop_unsupported','当前 Claude worker 不支持核验空闲边界后停止，已保留原会话。');
        const current=await childCall(this.home,child,'status'),health=current.health;
        if(!current.idleStop||current.sessionId!==peer.sessionId||current.phase!=='active'||current.human||!health||!['ready','failed'].includes(health.state)||health.tools.length||!current.native||current.native.pid!==child.native?.pid||current.native.startedAt!==child.native?.startedAt)throw new BridgeError('session_busy','托管 Claude 仍在工作或身份无法核验，未自动停止。');
        guard();
        const commit=await beforeStop({status:'idle',pid:current.native.pid,worker:current});
        await stopClaudeChild(this.home,current,undefined,{native:current.native,lastEventAt:health.lastEventAt},guard,()=>{guard();commit?.();},expected);
      }else await stopClaudeChild(this.home,child,undefined,undefined,guard,undefined,expected);
      control?.settled?.();
      return;
    }
    if(binding?.releasedToUser)throw new BridgeError('process_owned_by_user','该后台会话已经交给用户窗口，未停止。');
    if(binding?.phase==='failed'){if(!beforeStop){control?.settled?.();forgetNativeOwnership(binding);}return;}
    const previousBoot=predatesLinuxBoot(binding?.bootId);
    if(binding?.handle&&binding.sessionId&&binding.phase==='bound'){
      if(peer.sessionId&&peer.sessionId!==binding.sessionId)throw new BridgeError('session_changed','后台归属与要释放的会话不符，未停止。');
      return this.releaseBoundNative({...binding,handle:binding.handle,sessionId:binding.sessionId},control,beforeStop);
    }
    if(binding?.phase==='bound'&&(binding.handle||previousBoot))
      throw nativeRetirementPending();
    const readOwned=()=>ownedProcesses(this.home).records.filter(value=>value.role==='claude-native'&&value.peerId===peer.id&&(!previousBoot||ownedRecordPredatesBoot(value)));
    const sessionId=peer.sessionId??binding?.sessionId;
    const records=readOwned().filter(value=>(!sessionId||value.sessionId===sessionId)&&
      (!binding||value.proof.launchId===binding.id||value.proof.launchId===undefined&&value.configHome&&sameDirectory(value.configHome,binding.configHome)));
    if(!binding&&!records.length){if(!peer.sessionId&&!control?.settled)return;throw new BridgeError('claude_launch_unverified','缺少后台会话启动归属，保留进程。请运行 doctor 核对。');}
    if(binding?.sessionId&&peer.sessionId&&binding.sessionId!==peer.sessionId)throw new BridgeError('session_changed','后台归属与要释放的会话不符，未停止。');
    const changed=()=>new BridgeError('process_record_changed','Claude 后台的停止归属已经变化，已保留当前归属记录。');
    const assertOriginalBinding=()=>{
      control?.guard();
      if(claudeChild(this.home,peer.id))throw changed();
      const current=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
      if(!binding){if(current)throw changed();return;}
      if(!current||current.id!==binding.id||current.bootId!==binding.bootId||current.phase!==binding.phase||current.releasedToUser||
        current.peerId!==binding.peerId||current.sessionId!==binding.sessionId||current.handle!==binding.handle||
        current.native?.pid!==binding.native?.pid||current.native?.startedAt!==binding.native?.startedAt||
        !sameDirectory(current.home,binding.home)||!sameDirectory(current.configHome,binding.configHome))throw changed();
    };
    const directory=binding?.configHome??records[0]?.configHome??selectHostLaunch('claude',this.config,{sessionId:sessionId??undefined}).configHome;

    const supervisor=previousBoot?undefined:await nativeSupervisorIdentity(directory);
    const agents=supervisor?await this.list(sessionId??undefined,directory):[],matches=agents.filter(value=>
      !!sessionId&&value.sessionId===sessionId||!!binding?.handle&&value.id===binding.handle);
    const live=matches.filter(value=>value.pid||!['completed','exited','failed','stopped'].includes(value.state));
    if(live.length>1||matches.filter(value=>binding?.handle&&value.id===binding.handle).length>1||
      matches.some(value=>binding?.handle&&value.id===binding.handle&&sessionId&&value.sessionId!==sessionId))
      throw new BridgeError('ambiguous_background','原 handle 或会话对应的后台实例无法唯一核验，未停止。');
    const agent=live[0];
    let nativeForFallback:ProcessIdentity|undefined;
    if(agent){
      if(agent.kind!=='background')throw new BridgeError('process_owned_by_user','当前会话由前台窗口运行，未停止用户窗口。');
      const native=agent.pid?await processIdentity(agent.pid):undefined;
      if(!native||typeof agent.sessionId!=='string'||!agent.sessionId||typeof agent.id!=='string'||!agent.id)
        throw new BridgeError('claude_attachment_unverified','Claude 后台尚未发布可核验的原生进程与接入状态，未停止。');
      let assertStopAuthority=assertOriginalBinding;
      if(binding){
        const capture=binding.phase==='intent'?bindNativeLaunch:captureNativeProcess;
        binding=await capture(binding,agent);
        if(binding.phase==='bound'&&binding.handle&&binding.sessionId)
          return this.releaseBoundNative({...binding,handle:binding.handle,sessionId:binding.sessionId},control,beforeStop);
        assertStopAuthority=()=>{
          assertOriginalBinding();
          if(!sameGeneration(binding?.native,native))throw changed();
        };
      }else{
        const recorded=records.find(value=>!value.releasedToUser&&value.sessionId===agent.sessionId&&
          !!value.configHome&&sameDirectory(value.configHome,directory)&&(!value.handle||value.handle===agent.id)&&ownedRecordMatchesGeneration(value,native));
        if(!recorded)throw new BridgeError('claude_launch_unverified','当前后台 handle 不属于已记录的启动，未停止。');
        assertStopAuthority=()=>{
          assertOriginalBinding();
          if(!readOwned().some(value=>value.id===recorded.id&&!value.releasedToUser&&value.handle===recorded.handle&&
            value.sessionId===recorded.sessionId&&value.configHome===recorded.configHome&&
            value.proof.kind===recorded.proof.kind&&value.proof.launchId===recorded.proof.launchId&&ownedRecordMatchesGeneration(value,native)))throw changed();
        };
      }
      const guard=()=>this.assertNativeStop(directory,agent.sessionId,native,()=>{
        assertStopAuthority();assertNativeSupervisorRegistration(directory,supervisor!);
      });
      guard();
      const commit=await beforeStop?.(agent);
      await runCli('claude',['stop',agent.id],{config:this.config,home:this.home,sessionId:sessionId??undefined,
        launch:selectHostLaunch('claude',this.config,{home:this.home,sessionId:sessionId??undefined,configHome:directory}),beforeSpawn:()=>{guard();commit?.();}});
      assertOriginalBinding();
      const terminal=await this.list(agent.sessionId,directory);
      const current=await nativeSupervisorIdentity(directory);
      assertOriginalBinding();
      if(!sameGeneration(supervisor,current)||terminal.some(value=>(value.id===agent.id||value.sessionId===agent.sessionId)&&
        (value.pid||!['completed','exited','failed','stopped'].includes(value.state)))||await ownedProcessState(native)!=='dead')
        throw nativeRetirementPending();
      for(const record of records)if(await ownedProcessState(record.identity)!=='dead')throw nativeRetirementPending();
    }else if(beforeStop){
      if(previousBoot){

        assertOriginalBinding();if(binding)forgetNativeOwnership(binding);return;
      }

      const native=binding?.native;
      if(!native||!(await Promise.all([native,...records.map(record=>record.identity)].map(ownedProcessState))).every(state=>state==='dead'))
        throw new BridgeError('claude_idle_stop_unverified','Claude 后台未发布可核验的空闲 handle，已保留原会话。');
      assertOriginalBinding();

      if(binding?.phase==='bound')forgetNativeOwnership(binding);
      return;
    }else if(!previousBoot){
      const identities=binding?.native?[binding.native,...records.map(record=>record.identity)]:records.map(record=>record.identity);
      if((await Promise.all(identities.map(identity=>ownedProcessState(identity)))).some(state=>state!=='dead')){

        const candidates=await Promise.all((binding?.native?[binding.native]:identities).map(identity=>processIdentity(identity.pid).then(value=>
          value.startedAt===identity.startedAt?value:undefined,()=>undefined)));
        if(sessionId)for(const candidate of candidates){
          if(!candidate)continue;
          try{this.assertNativeStop(directory,sessionId,candidate,assertOriginalBinding);nativeForFallback=candidate;break;}catch(error){
            if(!(error instanceof BridgeError)||!['claude_attachment_unverified','session_changed'].includes(error.code))throw error;
          }
        }
        if(!nativeForFallback)throw new BridgeError('claude_attachment_unverified','无法核验原 Claude 后台无人接入，已保留进程。');
      }
    }
    const selected=new Set(records.map(record=>record.id));
    for(let pending=records;;pending=[]){
      assertOriginalBinding();

      if(binding)for(const record of readOwned())if(record.proof.launchId===binding.id&&record.sessionId===sessionId&&
        record.configHome&&sameDirectory(record.configHome,directory)&&!selected.has(record.id)){
        selected.add(record.id);pending.push(record);
      }
      if(!pending.length)break;

      const parent=nativeForFallback&&await claudeBackgroundHost(nativeForFallback,binding?undefined:sessionId??undefined);
      for(const record of pending.sort((a,b)=>Number(!!parent&&sameGeneration(b.identity,parent))-Number(!!parent&&sameGeneration(a.identity,parent)))){
        const state=previousBoot?'dead':await ownedProcessState(record.identity);
        if(state==='dead')await releaseOwnedProcess(record,assertOriginalBinding);
        else{
          const native=nativeForFallback,sid=sessionId??agent?.sessionId;
          if(!native||!sid||!sameGeneration(record.identity,native)&&!sameGeneration(record.identity,parent)||
            record.sessionId!==sid||!record.configHome||!sameDirectory(record.configHome,directory)||
            record.windowsJob||record.posixGroup||record.windowsHolder)
            throw new BridgeError('claude_attachment_unverified','无法核验后继 Claude 进程的接入状态，已保留进程。');
          await stopOwnedProcess(record.identity,{beforeSignal:()=>{
            this.assertNativeStop(directory,sid,native,()=>{
              assertOriginalBinding();
              const current=readOwned().find(value=>value.id===record.id);
              if(!current||current.releasedToUser||!sameGeneration(current.identity,record.identity)||
                current.proof.kind!==record.proof.kind||current.proof.launchId!==record.proof.launchId||
                current.handle!==record.handle||current.sessionId!==record.sessionId||current.configHome!==record.configHome||
                current.windowsJob||current.posixGroup||current.windowsHolder)throw changed();
            });
          }});
          retireOwnedProcessRecord(record,'owned-release',assertOriginalBinding);
        }
      }
    }
    if(!previousBoot&&binding?.phase==='intent')throw new BridgeError(binding.handle?'claude_release_pending':'claude_release_unresolved',binding.handle?'原生后台启动结果尚未确认，保留归属记录。':CLAUDE_UNRESOLVED_LAUNCH_NOTICE);
    if(control?.settled){
      if(!previousBoot&&(!binding?.native||await ownedProcessState(binding.native)!=='dead'))
        throw new BridgeError('claude_release_pending','原生 Claude 代次尚未确认退出，仍保留启动预约。');
      assertOriginalBinding();control.settled();
    }
    if(binding)forgetNativeOwnership(binding);
  }
  close():void{this.replySockets.close();}
}
