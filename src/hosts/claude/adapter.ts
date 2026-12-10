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
import {liveProcess,processIdentity,processAncestors,processArguments,matchesProcess,type ProcessIdentity} from '../../process/process.js';
import type { CommonHostOps, DeliveryMessage, EffectiveModelProfile, HostRuntimeProbe } from '../host-contract.js';
import { deliverClaudeInbox, type SessionRecord } from './claude-inbox.js';
import { ClaudeReplySockets } from './claude-reply-sockets.js';
import { claudeBackground, claudeBackgroundMode, requireClaudeBackground, CLAUDE_UNRESOLVED_LAUNCH_NOTICE } from './claude-capability.js';
import { claudeChild, childCall, ensureClaudeChild, findClaudeChild, stopClaudeChild, type ClaudeChildLaunchAffinity, type ClaudeChildLaunchCause } from './claude-child.js';
import {probePeerRuntime} from '../../broker/health/probe.js';
import { beginNativeLaunch, bindNativeLaunch, captureNativeProcess, failNativeLaunch, forgetNativeOwnership, isNativeResumeObservation, nativeLaunchHandle, nativeOwnership, nativeOwnershipForSession, nativeSupervisorAvailable, nativeSupervisorIdentity, saveNativeOwnership, verifyNativeSupervisorIdentity } from '../../process/owned-native.js';
import { ownedProcesses, ownedRecordMatchesGeneration, ownedRecordPredatesBoot, predatesLinuxBoot, releaseOwnedProcess, type OwnedProcessRecord } from '../../process/owned-processes.js';
import { ownedProcessState } from '../../process/process-stop.js';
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
    if(peer.owner!=='nxbridge'||child?.phase!=='active'||child.sessionId!==peer.sessionId)throw new BridgeError('profile_change_unsupported','此 Claude 原生后台暂不能在保留会话 ID 的同时切换设置；请在新建搭档时指定。');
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
  private async officialResumeInventory(proof:NativeOwnership,requireAbsenceProof=false):Promise<NativeAgent[]|undefined>{
    const readSupervisor=requireAbsenceProof?verifyNativeSupervisorIdentity:nativeSupervisorIdentity;
    const supervisor=await readSupervisor(proof.configHome);
    if(!supervisor)return requireAbsenceProof?[]:undefined;
    if(!supervisor.image||!path.isAbsolute(supervisor.image))return;
    const knownImage=process.platform==='win32'?isRenamedWindowsHostImage(supervisor.image,'claude'):isStandaloneClaudeImage(supervisor.image);
    if(!/^claude(?:\.exe)?$/i.test(supervisor.name)&&!knownImage)return;

    const config={...this.config,claudeCommand:undefined,claudeBinary:undefined,claudeHome:proof.configHome};
    const launch=selectHostLaunch('claude',config,{home:this.home,sessionId:proof.sessionId,configHome:proof.configHome,executable:supervisor.image});
    const result:unknown=JSON.parse(await runCli('claude',['agents','--json','--all'],{config,home:this.home,timeout:5000,
      launch:{...launch,executable:{command:supervisor.image,prefix:[]},explicitExecutable:true}}));
    const current=await readSupervisor(proof.configHome);
    if(current?.pid!==supervisor.pid||current.startedAt!==supervisor.startedAt||current.image!==supervisor.image||
      !Array.isArray(result)||!result.every(agent=>agent&&typeof agent.id==='string'&&typeof agent.sessionId==='string'))return;
    return result;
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
  async release(peer:Peer,beforeStop?:(agent:any)=>void|(()=>void)|Promise<void|(()=>void)>,control?:{guard:()=>void;settled?:()=>void}):Promise<void>{
    if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','用户窗口不由 nxbridge 停止。');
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

    const child=memberChild??(peer.sessionId?findClaudeChild(this.home,peer.sessionId,[peer.id]):undefined);if(child){
      if(beforeStop){

        if(predatesLinuxBoot(child.bootId)||child.native&&(await Promise.all([child.native,child.worker,child.wrapper].filter(Boolean).map(identity=>ownedProcessState(identity!)))).every(state=>state==='dead'))return;
        if(!child.idleStop)throw new BridgeError('claude_idle_stop_unsupported','当前 Claude worker 不支持核验空闲边界后停止，已保留原会话。');
        const current=await childCall(this.home,child,'status'),health=current.health;
        if(!current.idleStop||current.sessionId!==peer.sessionId||current.phase!=='active'||current.human||!health||!['ready','failed'].includes(health.state)||health.tools.length||!current.native||current.native.pid!==child.native?.pid||current.native.startedAt!==child.native?.startedAt)throw new BridgeError('session_busy','托管 Claude 仍在工作或身份无法核验，未自动停止。');
        const commit=await beforeStop({status:'idle',pid:current.native.pid,worker:current});
        await stopClaudeChild(this.home,current,undefined,{native:current.native,lastEventAt:health.lastEventAt},undefined,commit||undefined);
      }else await stopClaudeChild(this.home,child,undefined,undefined,control?.guard);
      control?.settled?.();
      return;
    }
    if(binding?.releasedToUser)throw new BridgeError('process_owned_by_user','该后台会话已经交给用户窗口，未停止。');
    if(binding?.phase==='failed'){if(!beforeStop){control?.settled?.();forgetNativeOwnership(binding);}return;}
    const previousBoot=predatesLinuxBoot(binding?.bootId);
    const readOwned=()=>ownedProcesses(this.home).records.filter(value=>value.role==='claude-native'&&value.peerId===peer.id&&(!previousBoot||ownedRecordPredatesBoot(value)));
    const releaseRecords=readOwned();
    const sessionId=peer.sessionId??binding?.sessionId,records=releaseRecords.filter(value=>!sessionId||value.sessionId===sessionId);
    if(!binding&&!records.length){if(!peer.sessionId&&!control?.settled)return;throw new BridgeError('claude_launch_unverified','缺少后台会话启动归属，保留进程。请运行 doctor 核对。');}
    if(binding?.sessionId&&peer.sessionId&&binding.sessionId!==peer.sessionId)throw new BridgeError('session_changed','后台归属与要释放的会话不符，未停止。');
    const changed=()=>new BridgeError('process_record_changed','Claude 后台的停止归属已经变化，已保留当前归属记录。');
    const assertOriginalBinding=()=>{
      control?.guard();
      const current=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
      if(!binding){if(current)throw changed();return;}
      if(!current||current.id!==binding.id||current.bootId!==binding.bootId||current.phase!==binding.phase||current.releasedToUser||
        current.peerId!==binding.peerId||current.sessionId!==binding.sessionId||current.handle!==binding.handle||
        current.native?.pid!==binding.native?.pid||current.native?.startedAt!==binding.native?.startedAt||
        !sameDirectory(current.home,binding.home)||!sameDirectory(current.configHome,binding.configHome))throw changed();
    };
    const directory=binding?.configHome??records[0]?.configHome??selectHostLaunch('claude',this.config,{sessionId:sessionId??undefined}).configHome;

    const available=!previousBoot&&await nativeSupervisorAvailable(directory);
    const agents=available?await this.list(sessionId??undefined,directory):[],matches=agents.filter(value=>sessionId?value.sessionId===sessionId:value.id===binding?.handle);
    if(matches.length>1)throw new BridgeError('ambiguous_background','同一会话存在多个后台实例，未停止。');
    const agent=matches[0];
    if(agent){
      if(agent.kind!=='background')throw new BridgeError('process_owned_by_user','当前会话由前台窗口运行，未停止用户窗口。');
      let assertStopAuthority=assertOriginalBinding;
      if(binding){
        const capture=binding.phase==='intent'?bindNativeLaunch:captureNativeProcess;
        binding=await capture(binding,agent);
      }else{
        const native=agent.pid?await processIdentity(agent.pid):undefined;
        const recorded=native&&records.find(value=>!value.releasedToUser&&ownedRecordMatchesGeneration(value,native));
        if(!recorded||!native)throw new BridgeError('claude_launch_unverified','当前后台 handle 不属于已记录的启动，未停止。');
        assertStopAuthority=()=>{
          assertOriginalBinding();
          if(!readOwned().some(value=>value.id===recorded.id&&!value.releasedToUser&&value.handle===recorded.handle&&
            value.sessionId===recorded.sessionId&&value.configHome===recorded.configHome&&
            value.proof.kind===recorded.proof.kind&&value.proof.launchId===recorded.proof.launchId&&ownedRecordMatchesGeneration(value,native)))throw changed();
        };
      }
      assertStopAuthority();
      const commit=await beforeStop?.(agent);
      await runCli('claude',['stop',agent.id],{config:this.config,home:this.home,sessionId:sessionId??undefined,
        launch:selectHostLaunch('claude',this.config,{home:this.home,sessionId:sessionId??undefined,configHome:directory}),beforeSpawn:()=>{assertStopAuthority();commit?.();}});
    }else if(beforeStop){
      if(previousBoot){

        assertOriginalBinding();if(binding)forgetNativeOwnership(binding);return;
      }

      const native=binding?.native;
      if(!native||!(await Promise.all([native,...releaseRecords.map(record=>record.identity)].map(ownedProcessState))).every(state=>state==='dead'))
        throw new BridgeError('claude_idle_stop_unverified','Claude 后台未发布可核验的空闲 handle，已保留原会话。');
      assertOriginalBinding();

      if(binding?.phase==='bound')forgetNativeOwnership(binding);
      return;
    }
    const selected=new Set(releaseRecords.map(record=>record.id));
    for(let pending=releaseRecords;;pending=[]){
      assertOriginalBinding();

      if(binding)for(const record of readOwned())if(record.proof.launchId===binding.id&&!selected.has(record.id)){
        selected.add(record.id);pending.push(record);
      }
      if(!pending.length)break;
      for(const record of pending)await releaseOwnedProcess(record,assertOriginalBinding);
    }
    if(!previousBoot&&binding?.phase==='intent')throw new BridgeError(binding.handle?'claude_release_pending':'claude_release_unresolved',binding.handle?'原生后台启动结果尚未确认，保留归属记录，稍后重试。':CLAUDE_UNRESOLVED_LAUNCH_NOTICE);
    if(control?.settled){
      if(!previousBoot&&(!binding?.native||await ownedProcessState(binding.native)!=='dead'))
        throw new BridgeError('claude_release_pending','原生 Claude 代次尚未确认退出，仍保留启动预约。');
      assertOriginalBinding();control.settled();
    }
    if(binding)forgetNativeOwnership(binding);
  }
  close():void{this.replySockets.close();}
}
