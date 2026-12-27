import { randomUUID } from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {remoteWindowEvidence} from '../../hosts/window-container.js';
import {claimWindow,newTakeoverWindow,recordedWindow,registerWindow,observeWindow,cleanupWindowCompletion,windowDomain,
  type TakeoverWindow,type WindowClaim,type WindowProcess,type WindowReport,type WindowObservation} from '../../hosts/takeover-window.js';
import type {ClaudeHandoffTarget} from '../../hosts/claude/claude-child.js';
import type {AgyStoppingRoute,AgyHostOps} from '../../hosts/agy/contracts.js';
import {AgyRuntimeRecords,sameAgyHolder} from '../../hosts/agy/runtime-record.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readLinuxProcess} from '../../process/posix/posix-process.js';
import {matchesWindowProcess,verifiedWindowProcess} from '../../hosts/window-identity.js';
import {addWindowNative,sameWindowProcess} from '../../hosts/window-evidence.js';
import {closeVerifiedEndpoint,sameNativeEndpoint} from '../lifecycle/closed-generation.js';
import {legacyClaudeForeground} from '../lifecycle/claude-handback.js';
import {currentWindowScope,type WindowScope} from '../../process/window-scope.js';
import {activeTakeoverMember,claudeWindowEndpoint,custodySnapshot,followDeclaration,followTakeover,originalHolders,originalResumeHolders,takeoverMembershipMatches,takeoverPaused} from './takeover-custody.js';
import {takeoverCommandDomain,takeoverWindowIdentity,type TakeoverWait} from '../health/takeover-wait.js';
export {takeoverMembershipMatches};
import {bridgeHome} from '../../shared/local-paths.js';
import type { Store } from '../../storage/store.js';
import {permissionWritePending,revokeWindowTransfer} from '../../storage/membership-effects.js';
import type { Endpoint, Peer, RegisterInput } from '../../types.js';
import {BridgeError,RuntimeRecoveryHold} from '../../shared/errors.js';
import { processArguments, codexAppServerArguments, generationFormat, liveProcess, processAncestors, processIdentity, probeProcesses } from '../../process/process.js';
import { registrationWindow,windowKey } from '../../integration/hooks/session-bindings.js';
import {requireMemberEnabled} from '../member-control.js';
import { hostingRecord, writeHosting } from './session-hosting.js';
import {sameDirectory} from '../../shared/files.js';
import {matchingCodexForegroundWindows} from '../../hosts/codex/codex-foreground.js';
import {codexDeliveryHoldText} from '../delivery/codex-delivery-hold-text.js';
import type {TakeoverPermissionEvidence} from '../../hosts/takeover-permission.js';
import type {TakeoverPermissions} from './takeover-permission.js';
import type {PartnerProfiles} from '../profiles/partner-profile.js';
import {closeAgyForeground,recordClosedAgyGeneration} from '../rooms/agy-closure.js';
import {QuietTakeovers,resumeAfterAssertion,settlementCause,settlementDirectory} from './takeover-resume.js';
import {takeoverTranscript} from './takeover-transcript.js';
import {canResumeAgyAfterAssertion,detachedAgyHolder,pendingAgyEffects} from './agy-resume.js';
import {foreignRegistration,checkForeignWindows,coveredWindow,resumedSource} from './takeover-foreign.js';
import {DetachedWindows,invalidateDetached,type DetachedWindow,type DetachedEvidence} from './detached-window.js';
import {archiveDetached,inspectDetachedArchive} from './detached-archive.js';
import type {ProfileBaseline} from '../profiles/profile-return.js';

export interface Takeover {
  profileBefore?:ProfileBaseline;
  id:string;peerId:string;pairId:string;cooperationKind?:'room'|'pair';membershipId?:string|null;sessionId:string;
  kind:'remote'|'child';startedAt:number;endpoint?:Endpoint;foreground?:WindowProcess;controller?:WindowProcess;
  window?:TakeoverWindow;verifiedNative?:WindowProcess;assertedAt?:number;

  passive?:true;
  wait?:Omit<TakeoverWait,'domain'|'window'>&{assertAfterMs?:number};
  resumeRevoked?:true;
  detached?:DetachedWindow;
  archivedConflict?:true;
  foreign?:(WindowProcess&{address?:string;runtimeId?:string})[];
  foreignSince?:number;
  foreignConfirmed?:true;
  conflictOnly?:true;
  handle?:string;nextObservation?:number;handoffId?:string;adopted?:{endpoint?:Endpoint;retirementChecked?:boolean};permissionBaseline?:TakeoverPermissionEvidence;
  agy?:{configHome:string;ready?:true;sourceGeneration?:string;displaced?:true;stopping?:AgyStoppingRoute;wrapper?:true;
    release?:true;releaseVersion?:number;gated?:true;group?:number;job?:WindowJob;endpointEpoch?:string;bindingEpoch?:string};
  claude?:{generation:string;ready:boolean;target?:ClaudeHandoffTarget;scope?:WindowScope;distro?:string;
    endpoint?:Endpoint;foreground?:Endpoint;otherEndpoints?:Endpoint[]};
}
interface WindowJob {name:string;holder:{pid:number;startedAt:string}}
export async function dedicatedGroup(pid:number):Promise<number|undefined>{
  if(pid<=1)return;
  const group=process.platform==='linux'?readLinuxProcess(pid,false)?.group:
    Number((await promisify(execFile)('/bin/ps',['-p',String(pid),'-o','pgid='],{timeout:2000})).stdout.trim());
  return group===pid?group:undefined;
}
export type TakeoverReturn='ended'|'not_started'|WindowReport;
export interface TakeoverReturnHint {reason?:'opaque'}
const key=(peerId:string)=>'takeover:'+peerId;

function originalAgyProcess(lease:Takeover,route:AgyStoppingRoute){
  const {process}=route;
  if(route.roomId===lease.pairId&&route.memberId===lease.peerId&&route.membershipId===lease.membershipId&&
    route.sessionId===lease.sessionId&&route.generation&&process&&Number.isSafeInteger(process.pid)&&process.pid>0&&
    typeof process.startedAt==='string'&&process.startedAt)return process;
}


function launchSnapshot(lease:Takeover|undefined){
  if(!lease)return;

  if(lease.claude?.ready===false){
    const {wait,...reservation}=lease;
    const progress=wait?.reason==='stopping'&&typeof wait.since==='number'&&Object.keys(wait).length===2;
    return JSON.stringify(progress?reservation:lease);
  }
  const {wait,verifiedNative,nextObservation,window,agy,...issued}=lease;
  return JSON.stringify({...issued,window:window&&{...window,live:undefined},agy:agy&&{...agy,release:undefined,releaseVersion:undefined}});
}
export function matchesRemoteCodexTakeover(store:Store,lease:Takeover,peer:Peer,endpoint:Endpoint):boolean{
  const original=lease.endpoint,native=endpoint.native??endpoint;

  return !lease.passive&&!lease.foreign?.length&&lease.assertedAt===undefined&&lease.kind==='remote'&&lease.peerId===peer.id&&lease.sessionId===peer.sessionId&&takeoverMembershipMatches(store,lease)
    &&original?.mode==='app-server'&&!!endpoint.runtimeId&&!!native.pid&&!!native.procStart&&sameNativeEndpoint(original,endpoint);
}

export function observedCodexTakeoverWindow(store:Store,peer:Peer,endpoint:Endpoint):boolean{
  const lease=store.setting<Takeover>(key(peer.id));
  return endpoint.mode==='app-server'&&!!lease?.verifiedNative&&matchesRemoteCodexTakeover(store,lease,peer,endpoint);
}

export function foregroundMatchesTakeover(value:Takeover,host:Peer['host'],args:string[]):boolean{
  if(host==='agy')return false;
  if(codexAppServerArguments(args))return false;
  if(host==='codex'&&value.kind==='remote')return !!value.endpoint&&args.some((arg,index)=>arg==='--remote='+value.endpoint!.address||arg==='--remote'&&args[index+1]===value.endpoint!.address);
  return value.handle?args.includes('attach')&&args.includes(value.handle):args.includes(value.sessionId)&&args.some(arg=>['--resume','--session-id'].includes(arg));
}
async function observeForeground(store:Store,value:Takeover,host:Peer['host']):Promise<Takeover['foreground'][]|undefined>{
  if(host==='agy')return;
  const rows=[...new Map([
    ...store.bindings.all().filter(binding=>binding.host===host&&binding.sessionId===value.sessionId).map(binding=>({pid:binding.pid,startedAt:binding.procStart})),
    ...store.endpoints(value.peerId).flatMap(endpoint=>endpoint.native?[{pid:endpoint.native.pid,startedAt:endpoint.native.procStart}]:!endpoint.daemon&&endpoint.mode!=='app-server'&&endpoint.pid&&endpoint.procStart?[{pid:endpoint.pid,startedAt:endpoint.procStart}]:[])
  ].map(row=>[row.pid+':'+row.startedAt,row])).values()];
  const states=await probeProcesses(rows.map(row=>({pid:row.pid,procStart:row.startedAt})));if(states.includes('unknown'))return;
  const candidates=await Promise.allSettled(rows.filter((_row,index)=>states[index]==='alive').map(async row=>{const native=await processIdentity(row.pid),args=await processArguments(native,1500);if(native.startedAt!==row.startedAt)throw new BridgeError('process_identity_unknown','前台观察期间原生代次改变。');return foregroundMatchesTakeover(value,host,args)?{pid:native.pid,procStart:native.startedAt}:undefined;}));
  if(candidates.some(result=>result.status==='rejected'))return;
  return candidates.flatMap(result=>result.status==='fulfilled'&&result.value?[result.value]:[]);
}

export class Takeovers {
  private opening=new Set<string>();
  private quiet=new QuietTakeovers();
  private remoteSamples=new Map<string,Promise<void>>();
  codexIdle?:(peer:Peer,endpoint:Endpoint,observe:(stamp:string)=>void)=>Promise<boolean>;
  resumeBlocked?:(peer:Peer,detached?:boolean)=>boolean;
  resumeClaude?:(lease:Takeover,peer:Peer)=>void;
  reserveOpen(id:string):()=>void{
    if(this.opening.has(id))throw new BridgeError('foreground_active','已有同一成员的窗口正在打开。');
    this.opening.add(id);return()=>{this.opening.delete(id);};
  }
  agyBound?:(peer:Peer,lease:Takeover)=>void;
  agyState?:AgyHostOps['previousProcessState'];
  agyStopNotReceived?:AgyHostOps['stopNotReceived'];
  permissions?:Pick<TakeoverPermissions,'opened'|'foregroundMayHaveOpened'|'returned'>&Partial<Pick<TakeoverPermissions,'blocksControl'|'resumed'>>;
  confirmationBlocked?:(peer:Peer)=>boolean;
  assertHistoryAvailable?:(id:string)=>void;
  profiles?:Pick<PartnerProfiles,'foregroundReturned'>;
  readonly detached:DetachedWindows;
  constructor(private store:Store,private probe=probeProcesses,private observe=(value:Takeover,host:Peer['host'])=>observeForeground(store,value,host),private verify=verifiedWindowProcess,private alive=liveProcess,private ancestors=processAncestors,private home=bridgeHome()){
    this.detached=new DetachedWindows(store,lease=>this.detachedEligible(lease),
      lease=>this.detachedEvidence(lease),lease=>this.archive(lease));
  }
  get(id:string):Takeover|undefined{return this.store.setting(key(id));}
  inspectArchive(peerId:string,id:string,outcome?:TakeoverReturn){
    return inspectDetachedArchive(this.store,this.home,peerId,id,outcome,this.probe,this.verify);
  }
  allowsCodexSubscription(peer:Peer,endpoint:Endpoint):boolean{
    const lease=this.get(peer.id);if(!lease)return true;
    return matchesRemoteCodexTakeover(this.store,lease,peer,endpoint);
  }
  async codexSubscriptionGuard(peer:Peer,endpoint:Endpoint):Promise<()=>void>{
    const lease=this.get(peer.id),native=endpoint.native??endpoint;
    const holders=()=>{
      const native=this.get(peer.id)?.verifiedNative;
      return[...(native?[native]:[]),...matchingCodexForegroundWindows(this.store,endpoint.address,peer.sessionId??undefined,'local')
        .filter(window=>window.sessionId===peer.sessionId&&window.runtimeId===endpoint.runtimeId).map(window=>window.foreground)];
    };
    const same=(left:NonNullable<Takeover['foreground']>,right:NonNullable<Takeover['foreground']>)=>left.pid===right.pid&&left.procStart===right.procStart;
    const held=()=>{throw new RuntimeRecoveryHold('takeover_unverified',codexDeliveryHoldText('takeover_unverified').status);};
    let holder:Takeover['foreground'];
    const guard=()=>{
      const current=this.store.peer(peer.id),active=this.store.endpoint(peer.id);
      if(!lease||this.get(peer.id)?.id!==lease.id||!this.allowsCodexSubscription(current,endpoint)
        ||active&&!this.allowsCodexSubscription(current,active)||!holder||!holders().some(value=>same(value,holder!))||!this.alive(holder.pid))held();
    };
    if(!lease||!native.pid||!native.procStart||!this.allowsCodexSubscription(peer,endpoint))held();
    const candidates=[...new Map(holders().map(value=>[value.pid+':'+value.procStart,value])).values()];
    if(!candidates.length)held();
    const states=await this.probe([...candidates,{pid:native.pid!,procStart:native.procStart!}]);
    if(states.at(-1)!=='alive')held();
    for(const [index,candidate] of candidates.entries()){
      if(states[index]!=='alive')continue;

      if(lease!.verifiedNative&&same(lease!.verifiedNative,candidate)||await this.verify(lease!,'codex',candidate)){
        holder=candidate;break;
      }
    }
    guard();return guard;
  }

  private recordClaudeEndpoint(lease:Takeover,epoch:string,native:WindowProcess):boolean{
    const claude=lease.claude!,binding=this.store.bindings.current(lease.peerId);
    const ep=this.store.activeEndpoints(lease.peerId).find(row=>row.epoch===epoch&&claudeWindowEndpoint(row,native));
    if(!ep||!binding||ep.bindingEpoch!==binding.epoch||binding.sessionId!==lease.sessionId||!sameWindowProcess(binding,native))
      throw new BridgeError('handoff_changed','Claude 前台登记代次已改变。');
    const prior=claude.foreground,others=claude.otherEndpoints??[];
    if(prior&&sameNativeEndpoint(prior,ep)||ep.mode==='embedded'&&others.some(old=>sameNativeEndpoint(old,ep)))return false;
    const current=prior?.mode==='claude-inbox'&&ep.mode==='embedded'&&prior.bindingEpoch===ep.bindingEpoch?prior:ep;

    const history=[...others,...(prior?[prior]:[])].filter(row=>row.epoch!==ep.epoch&&row.epoch!==current.epoch);
    if(current!==ep)history.push(ep);
    claude.foreground=current;
    claude.otherEndpoints=history.length?history.map(({peerId,epoch,mode,address,pid,procStart,seenAt,active,bindingEpoch,generationFormat,native,runtimeId})=>
      ({peerId,epoch,mode,address,pid,procStart,seenAt,active,bindingEpoch,generationFormat,native,runtimeId})):undefined;
    return true;
  }
  canLaunch(lease:Takeover,peer:Peer):boolean{
    if(lease.adopted)return false;

    if(!lease.agy&&!lease.endpoint&&!lease.claude?.endpoint&&!lease.claude?.foreground&&(!lease.window||lease.window.legacy)){
      const binding=this.store.bindings.current(peer.id);
      const known=this.store.endpoints(peer.id).filter(ep=>ep.seenAt<=lease.startedAt&&(lease.handoffId?
        binding&&ep.bindingEpoch===binding.epoch&&claudeWindowEndpoint(ep,binding):ep.active));
      if(known.length===1)lease={...lease,endpoint:known[0]};
    }
    return activeTakeoverMember(this.store,lease,peer);
  }
  private passiveWindow(lease:Takeover,window:TakeoverWindow):void{
    const current=this.get(lease.peerId);
    if(!current||launchSnapshot(current)!==launchSnapshot(lease))return;
    this.store.transaction(()=>this.store.setSetting(key(lease.peerId),{...invalidateDetached(this.store,current),
      passive:true,verifiedNative:undefined,window:{...window,live:true}}));
  }
  async remoteWindow(sessionId:string,address:string,foreground:WindowProcess,runtimeId?:string):Promise<void>{
    await foreignRegistration(this.store,this.verify,this.quiet,'codex',sessionId,foreground,{address,runtimeId});
  }
  async registration(input:RegisterInput,ordinary?:{afterReturn?:()=>void}):Promise<Peer|undefined>{
    const window=registrationWindow(input);if(!window||input.kind==='subagent')return;
    const conflict=(unlinkedChild?:string)=>foreignRegistration(this.store,this.verify,this.quiet,input.host,input.sessionId,window,
      {configHome:window.configHome,runtimeId:input.endpoint.runtimeId,unlinkedChild});
    if(await conflict()){

      if(ordinary)throw new BridgeError('foreground_active','原会话仍在等待核实关窗。');
      return;
    }
    const candidates=this.store.peersForSession(input.host,input.sessionId).flatMap(peer=>{
      const lease=this.get(peer.id);
      if(lease?.kind!=='child'||lease.adopted||lease.sessionId!==input.sessionId)return[];
      if(lease.claude&&!lease.claude.ready)return[];
      if(input.host==='agy'){
        if(!lease.agy?.ready||lease.agy.gated&&!lease.foreground||!sameDirectory(lease.agy.configHome,window.configHome)||!sameDirectory(peer.cwd,input.cwd))
          throw new BridgeError('foreground_active','Gemini 尚未完成原会话交接。');
      }else if(![lease.claude?.endpoint,...this.store.endpoints(peer.id)].some(endpoint=>endpoint?.configHome&&sameDirectory(endpoint.configHome,window.configHome)))return[];
      return[{peer,lease}];
    });
    if(!candidates.length)return;
    if(candidates.length!==1)throw new BridgeError('foreground_active','同一会话有多个接管记录，未改写归属。');
    const {peer,lease}=candidates[0]!,holder=lease.window?.entry??lease.foreground??lease.controller;
    if(lease.window?.previousClaudeBinding){
      await conflict(lease.id);
      throw new BridgeError('foreground_active','原会话仍在等待核实关窗。');
    }
    const binding=this.store.bindings.current(peer.id);
    const bound=binding?.sessionId===input.sessionId&&sameWindowProcess(binding,window)&&sameDirectory(binding.configHome,window.configHome);

    if(bound&&lease.agy?.endpointEpoch===input.endpoint.epoch&&lease.agy.bindingEpoch===binding.epoch&&
      !lease.passive&&lease.assertedAt===undefined&&takeoverMembershipMatches(this.store,lease)&&
      (peer.state==='paused'||this.store.cooperationFor(peer.id)?.paused)&&originalHolders(this.store,lease,peer)&&
      this.store.activeEndpoints(peer.id).some(ep=>ep.epoch===input.endpoint.epoch&&ep.mode===input.endpoint.mode&&ep.address===input.endpoint.address)){
      requireMemberEnabled(this.store,peer);return peer;
    }
    if(!lease.agy&&!lease.passive&&lease.assertedAt===undefined&&takeoverMembershipMatches(this.store,lease)&&(bound||this.store.activeEndpoints(peer.id).some(endpoint=>
      endpoint.pid===window.pid&&endpoint.procStart===window.procStart&&endpoint.configHome&&sameDirectory(endpoint.configHome,window.configHome)))){
      const original=lease.claude?.foreground;
      if(!original||!bound||binding.transitioning&&!input.contextStart||original.bindingEpoch!==binding.epoch||
        !claudeWindowEndpoint(original,{...window,generationFormat:input.endpoint.generationFormat??generationFormat}))return;
      return this.store.transaction(()=>{
        requireMemberEnabled(this.store,peer);
        const registered=this.store.register(input);
        const changed=this.recordClaudeEndpoint(lease,input.endpoint.epoch,window);
        if(registered.id!==peer.id||!this.canLaunch(lease,registered))
          throw new BridgeError('handoff_changed','Claude 前台重载时原成员或绑定已改变。');
        if(changed)this.store.setSetting(key(peer.id),lease);
        return registered;
      });
    }
    if(!holder){
      if(await conflict(lease.id))throw new BridgeError('foreground_active','原会话仍在等待核实关窗。');
      return;
    }
    const authorized=this.canLaunch(lease,peer);
    const gated=lease.window?.protocol==='gated'||!!lease.agy?.gated&&!lease.window;
    const native={pid:window.pid,procStart:window.procStart,generationFormat};
    const registered=gated?await registerWindow(lease,peer.host,native):undefined;
    const chain=gated?undefined:await this.ancestors(window.pid,16);
    const linked=(entry:WindowProcess)=>chain?.some(identity=>identity.pid===entry.pid&&
      (identity.startedAt===entry.procStart||matchesWindowProcess(entry,identity)));
    if(gated?!registered:chain?.[0]?.pid!==window.pid||chain[0].startedAt!==window.procStart||!linked(holder)){
      if(await conflict(lease.id))throw new BridgeError('foreground_active','原会话仍在等待核实关窗。');
      if(!takeoverMembershipMatches(this.store,lease))return;
      if(gated)throw new BridgeError('foreground_active','原生窗口不属于本次接管入口，未改写成员。');
      if(lease.agy)throw new BridgeError('foreground_active','该 Gemini 会话已交给另一个窗口。');
      return;
    }
    const current=this.get(peer.id),currentHolder=current?.window?.entry??current?.foreground??current?.controller;
    if(!current&&!lease.agy){

      const prior=ordinary?.afterReturn;
      const check=()=>{
        prior?.();
        const latest=this.store.getPeer(peer.id);
        if(!authorized||!latest||latest.sessionId!==lease.sessionId||latest.owner!==peer.owner||!takeoverMembershipMatches(this.store,lease)||
          this.get(peer.id)||this.store.setting<{sessionId:string}>('takeoverAsserted:'+peer.id)?.sessionId===lease.sessionId||
          this.confirmationBlocked?.(latest))throw new BridgeError('session_changed','接管核验期间原会话或后台已经改变。');
        requireMemberEnabled(this.store,latest);
      };
      check();
      if(ordinary)ordinary.afterReturn=check;
      return;
    }
    if(current?.id!==lease.id)throw new BridgeError('session_changed','接管核验期间租约已经改变。');
    if(!currentHolder||chain&&!linked(currentHolder)||gated&&launchSnapshot(current)!==launchSnapshot(lease))
      throw new BridgeError('foreground_active','接管启动身份已经改变，未接纳其他窗口。');

    const evidence=registered??addWindowNative(recordedWindow(current),native);

    if(current.agy&&current.assertedAt===undefined&&!current.passive&&current.foreground&&
      (peer.state==='paused'||this.store.cooperationFor(peer.id)?.paused)&&takeoverMembershipMatches(this.store,current)&&
      originalHolders(this.store,current,this.store.peer(peer.id))&&sameWindowProcess(current.foreground,native)){
      const paused=this.store.peer(peer.id);
      requireMemberEnabled(this.store,paused);
      this.store.transaction(()=>{
        this.store.setSetting(key(peer.id),{...current,window:evidence});
        revokeWindowTransfer(this.store,peer.id);
      });
      return paused;
    }
    if(!authorized||!this.canLaunch(current,this.store.peer(peer.id))){

      this.passiveWindow(current,evidence);
      throw new BridgeError('session_changed','接管核验期间会话或房间已经改变。');
    }
    current.window=evidence;
    if(registered){
      current.foreground=current.verifiedNative=native;delete current.wait;
    }

    const agy=current.agy;
    if(agy)return this.store.transaction(()=>{
      requireMemberEnabled(this.store,peer);
      const occupied=this.store.bindings.get(windowKey(window));
      if(occupied?.active&&occupied.peerId!==peer.id)throw new BridgeError('session_changed','核验期间该窗口已登记其他成员。');
      const adopted=this.store.adopt(peer.id,input);
      const bound={...current,foreground:native,agy:{...agy,
        endpointEpoch:input.endpoint.epoch,bindingEpoch:this.store.bindings.current(peer.id)?.epoch}};
      this.store.setSetting(key(peer.id),bound);
      if(bound.agy.release)this.agyBound?.(adopted,bound);
      return this.store.peer(adopted.id);
    });
    return this.store.transaction(()=>{
      requireMemberEnabled(this.store,peer);
      const adopted=this.store.adopt(peer.id,input);this.store.updatePeer(peer.id,{owner:'nxbridge'});
      if(current.claude)this.recordClaudeEndpoint(current,input.endpoint.epoch,native);
      this.store.setSetting(key(peer.id),current);
      return this.store.peer(adopted.id);
    });
  }
  begin(peer:Peer,endpoint?:Endpoint,handoffId?:string,controller?:Takeover['controller'],handle?:string,permissionBaseline?:TakeoverPermissionEvidence,agy?:Takeover['agy'],gated=false):Takeover{
    const pair=this.store.cooperationFor(peer.id);if(!pair||!peer.sessionId)throw new BridgeError('session_changed','接管目标已改变。');
    if(this.get(peer.id))throw new BridgeError('foreground_active','原接管仍未结束，请返回已经打开的窗口。');

    this.assertHistoryAvailable?.(peer.id);
    const value:Takeover={id:randomUUID(),peerId:peer.id,pairId:pair.id,cooperationKind:pair.kind,membershipId:pair.membershipId,sessionId:peer.sessionId,kind:handoffId||agy?'child':'remote',startedAt:Date.now(),endpoint,handoffId,controller,handle,permissionBaseline,agy};
    if(gated||agy?.gated)value.window={...newTakeoverWindow('gated'),...(!gated?{legacy:true}:{})};
    if(peer.owner==='nxbridge'){
      const intent=this.store.setting<{serial?:number;queued?:{serial?:number}}>('partnerProfile:'+peer.id);
      value.profileBefore={model:peer.model,effort:peer.effort,serviceTier:peer.serviceTier,serial:intent?.queued?.serial??intent?.serial??0};
    }
    return this.store.transaction(()=>{
      this.permissions?.opened(value,peer);

      if(peer.host==='codex'){
        this.store.setSetting('memberHookBoundary:'+peer.id,{id:value.id,at:value.startedAt});
        this.store.deleteSetting('codexInput:'+peer.id);
      }
      this.store.setSetting(key(peer.id),value);this.store.event('takeover.requested',{peerId:peer.id,leaseId:value.id,sessionId:peer.sessionId});return value;
    });
  }
  beginClaude(peer:Peer,handoffId:string,controller:Takeover['controller'],generation:string,target?:ClaudeHandoffTarget,gated=false):Takeover{
    return this.store.transaction(()=>{
      const lease=this.begin(peer,undefined,handoffId,controller,undefined,undefined,undefined,gated);
      const scope=currentWindowScope();
      lease.claude={generation,ready:false,target,scope,distro:scope?undefined:process.env.WSL_DISTRO_NAME,endpoint:this.store.endpoint(peer.id)};
      this.store.setSetting(key(peer.id),lease);return lease;
    });
  }
  readyClaude(lease:Takeover):void{
    const current=this.get(lease.peerId);
    if(current?.claude?.ready!==false||launchSnapshot(current)!==launchSnapshot(lease))
      throw new BridgeError('handoff_changed','Claude 接管记录已经改变。');
    delete current.wait;
    current.claude.ready=true;this.store.setSetting(key(lease.peerId),current);
  }

  private observeAgyGeneration(lease:Takeover,generation?:string):Takeover{
    const {agy}=lease,source=agy?.stopping?.generation??agy?.sourceGeneration;
    if(!source||!generation||generation===source||agy?.ready||agy?.displaced)return lease;
    const current=this.get(lease.peerId);
    if(!current?.agy||launchSnapshot(current)!==launchSnapshot(lease))return lease;
    current.agy.displaced=true;
    this.store.setSetting(key(lease.peerId),current);
    return current;
  }
  agyOpenCurrent(peerId:string,lease:Takeover|undefined,generation?:string):boolean{
    const current=this.get(peerId);
    if(!lease)return !current;
    if(!current?.agy||current.id!==lease.id||current.agy.ready)return false;
    const observed=this.observeAgyGeneration(current,generation);
    return !observed.agy?.displaced&&launchSnapshot(observed)===launchSnapshot(lease);
  }

  stoppingAgy(value:Takeover,route:AgyStoppingRoute):Takeover{
    const current=this.get(value.peerId);
    if(!current?.agy||current.agy.ready||current.agy.displaced||current.agy.stopping||launchSnapshot(current)!==launchSnapshot(value)||
      current.agy.sourceGeneration&&current.agy.sourceGeneration!==route.generation||
      !originalAgyProcess(current,route))
      throw new BridgeError('session_changed','Gemini 接管已经改变，未提交停止。');
    const pending={...current,agy:{...current.agy,stopping:route}};
    this.store.setSetting(key(value.peerId),pending);
    return pending;
  }
  readyAgy(value:Takeover):void{
    const current=this.get(value.peerId);
    if(!current?.agy||current.agy.displaced||launchSnapshot(current)!==launchSnapshot(value))throw new BridgeError('session_changed','Gemini 接管已改变。');
    this.store.setSetting(key(value.peerId),{...current,wait:undefined,agy:{...current.agy,sourceGeneration:undefined,stopping:undefined,ready:true}});
  }
  cancelUnpublishedAgy(lease:Takeover):void{
    const current=this.get(lease.peerId);
    if(current?.id!==lease.id||!current.agy||current.agy.ready||current.foreground)return;
    if(current.agy.stopping){this.noteWaiting(current,'stopping');return;}
    this.store.transaction(()=>this.discharge(current,'not_started'));
  }
  private async reconcileAgyStop(lease:Takeover,route:AgyStoppingRoute):Promise<boolean>{
    const {roomId,memberId,membershipId}=route,scope={roomId,memberId,membershipId};
    const original=originalAgyProcess(lease,route),domain=windowDomain(recordedWindow(lease));
    if(!original||domain==='cross-machine'||domain==='distro'){this.noteWaiting(lease,'stopping');return false;}
    const records=new AgyRuntimeRecords(this.home);
    try{
      const record=records.get(scope),unchanged=custodySnapshot(this.store,memberId);
      lease=this.observeAgyGeneration(lease,record?.generation);
      const same=record?.generation===route.generation&&record.sessionId===route.sessionId&&
        record.ownerMode===route.ownerMode&&record.bindingEpoch===route.bindingEpoch&&record.process?.pid===original.pid&&
        record.process.startedAt===original.startedAt&&record.process.generationFormat===original.generationFormat;
      let result:'dead'|'not_started'|undefined;
      if(domain==='reboot')result='dead';
      else if(same){

        if(domain==='same'&&await this.agyState?.(scope)==='dead')result='dead';
        else if(record.phase!=='closed'&&route.command&&await this.agyStopNotReceived?.(route))result='not_started';
      }else if(domain==='same'){

        const {pid,startedAt,generationFormat}=original;
        if((await this.probe([{pid,procStart:startedAt,generationFormat}]))[0]==='dead')result='dead';
      }
      const latest=records.get(scope);
      if(record?!sameAgyHolder(record,latest)||record.phase!==latest.phase:!!latest){
        this.observeAgyGeneration(lease,latest?.generation);
        return false;
      }
      if(launchSnapshot(this.get(memberId))!==launchSnapshot(lease)||!unchanged())return false;
      if(!result){this.noteWaiting(lease,'stopping');return false;}

      if(result==='dead'&&!lease.agy?.displaced&&same&&latest&&latest.phase!=='closed')records.saveWithRootEvidence({...latest,phase:'closed'});
      this.store.transaction(()=>{
        if(result==='dead')recordClosedAgyGeneration(this.store,route);
        this.discharge(lease,result);
      });
      return true;
    }catch(error){
      this.noteWaiting(lease,'settleFailed',error);throw error;
    }
  }
  async admit(lease:Takeover,claim:WindowClaim,authorize:()=>void):Promise<void>{
    const issued=this.get(lease.peerId);
    if(issued?.id!==lease.id||issued.assertedAt!==undefined||issued.passive||lease.assertedAt!==undefined||lease.passive)
      throw new BridgeError('session_changed','本次接管已不允许放行窗口。');
    const window=await claimWindow(lease,claim);
    authorize();
    const peer=this.store.peer(lease.peerId);
    const current=this.get(peer.id);
    if(!current||launchSnapshot(current)!==launchSnapshot(lease)||!this.canLaunch(current,peer)||
      lease.claude&&!lease.claude.ready||lease.agy&&!lease.agy.ready)
      throw new BridgeError('session_changed','窗口登记期间接管目标已改变，未启动。');
    this.store.transaction(()=>{
      current.window=window;current.foreground=window.entry;delete current.wait;
      this.permissions?.foregroundMayHaveOpened(current,peer);
      this.store.setSetting(key(peer.id),current);
      this.store.event('takeover.spawned',{peerId:peer.id,leaseId:lease.id,pid:claim.foreground.pid});
    });
  }

  async watchRemote(peerId:string,id:string,signal:AbortSignal,paused:()=>boolean):Promise<void>{
    const start=performance.now();
    for(const at of [25,100,300,900]){
      try{await delay(Math.max(0,start+at-performance.now()),undefined,{signal,ref:false});}
      catch(error){if(signal.aborted)return;throw error;}
      if(paused())return;
      const lease=this.get(peerId),window=lease?.window;
      if(!lease||lease.id!==id||lease.kind!=='remote'||lease.assertedAt!==undefined||lease.passive||
        !window?.entry||window.lostAnchor||windowDomain(window)!=='same')return;
      const current=custodySnapshot(this.store,peerId);
      const sample=remoteWindowEvidence(lease,window,this.store.peer(peerId).host,this.home).then(result=>{
        if(result.window===window||paused()||!current())return;
        const latest=this.get(peerId);
        if(latest&&launchSnapshot(latest)===launchSnapshot(lease))
          this.store.setSetting(key(peerId),{...latest,window:result.window});
      });
      this.remoteSamples.set(id,sample);
      try{await sample;}finally{this.remoteSamples.delete(id);}
      if(paused())return;
      const saved=this.get(peerId);
      if(saved?.id!==id||saved.window?.lostAnchor||(saved.window?.remoteExit?.length??0)>1)return;
    }
  }
  async claimAgy(peerId:string,id:string,foreground:NonNullable<Takeover['foreground']>,job?:WindowJob,authorize?:()=>void):Promise<void>{
    const lease=this.get(peerId);

    const released=()=>this.store.peer(peerId).owner==='user'&&!!this.store.bindings.current(peerId)&&
      !!hostingRecord(this.store,this.store.peer(peerId))?.released;
    if(!lease&&!job&&released())return;
    if(lease?.id!==id||lease.assertedAt!==undefined||!lease.agy?.ready||!lease.controller)throw new BridgeError('session_changed','本次 Gemini 接管已经失效。');
    if(lease.agy.gated){
      if(foreground.pid===lease.controller.pid)throw new BridgeError('foreground_active','接管需要独立且未登记的启动进程。');
      return this.admit(lease,{foreground,windows_job:job},authorize??(()=>{}));
    }
    return this.claimLegacy(lease,foreground,authorize,released);
  }

  async claimLegacy(lease:Takeover,foreground:WindowProcess,authorize?:()=>void,released?:()=>boolean):Promise<void>{
    const {peerId,id,controller}=lease;
    if(lease.assertedAt!==undefined||recordedWindow(lease).protocol!=='legacy')throw new BridgeError('session_changed','原窗口交接已失效。');
    const authorized=this.canLaunch(lease,this.store.peer(peerId));
    const chain=controller?await this.ancestors(foreground.pid,16):undefined;
    if(chain?!matchesWindowProcess(foreground,chain[0])||!chain.slice(1).some(row=>matchesWindowProcess(controller,row)):
      (await this.probe([foreground]))[0]!=='alive')throw new BridgeError('process_identity_unknown','接管窗口代次或原启动器无法核验。');
    const current=this.get(peerId);
    if(!current&&released?.())return;
    if(current?.id!==id||current.sessionId!==lease.sessionId||current.handoffId!==lease.handoffId||recordedWindow(current).protocol!=='legacy'||
      (controller||current.controller)&&!sameWindowProcess(controller,current.controller))
      throw new BridgeError('session_changed','核验期间原窗口交接已改变。');
    this.claim(peerId,id,foreground,undefined,()=>{
      if(!authorized)throw new BridgeError('session_changed','原接管资格已失效，未移交控制权。');
      authorize?.();
    });
  }
  claim(peerId:string,id:string,foreground:WindowProcess,job?:WindowJob,authorize?:()=>void):void{
    const value=this.get(peerId),peer=this.store.peer(peerId);
    if(!value||value.id!==id||value.assertedAt!==undefined||value.adopted||value.window?.notStarted)
      throw new BridgeError('session_changed','接管目标已改变，未改写后台归属。');
    const entry=value.window?.entry??(value.agy?.endpointEpoch?undefined:value.foreground);
    if(value.claude&&!value.claude.ready||value.agy&&!value.agy.ready||entry&&!sameWindowProcess(entry,foreground))throw new BridgeError('foreground_active','此次接管尚未就绪或已登记另一窗口。');
    try{
      if(!this.canLaunch(value,peer))throw new BridgeError('session_changed','原接管资格已失效，未移交控制权。');
      authorize?.();
      if(authorize&&launchSnapshot(this.get(peerId))!==launchSnapshot(value))
        throw new BridgeError('session_changed','授权期间接管租约已改变。');
    }catch(error){
      const window=recordedWindow(value);
      if(!entry&&window.protocol==='legacy'&&error instanceof BridgeError&&['session_changed','member_disabled','host_disabled'].includes(error.code))
        this.passiveWindow(value,{...window,entry:foreground});
      throw error;
    }
    this.store.transaction(()=>{
      const claimed:Takeover={...value,foreground:value.agy?.endpointEpoch?value.foreground:foreground,...(job?{agy:{...value.agy!,job}}:{})};
      if(value.window?.protocol==='legacy')claimed.window={...value.window,entry:foreground};
      if(!value.foreground)this.permissions?.foregroundMayHaveOpened(claimed,peer);
      this.store.setSetting(key(peerId),claimed);this.store.event('takeover.spawned',{peerId,leaseId:id,pid:foreground.pid});
    });
  }
  private matching(lease:Takeover){
    if(lease.kind!=='remote')return[];
    const addresses=new Set(lease.endpoint?[lease.endpoint.address]:[]);
    if(lease.conflictOnly){
      for(const ep of this.store.activeEndpoints(lease.peerId))if(ep.mode==='app-server')addresses.add(ep.address);
      for(const window of lease.foreign??[])if(window.address)addresses.add(window.address);
    }
    return [...addresses].flatMap(address=>matchingCodexForegroundWindows(this.store,address,lease.sessionId));
  }
  private async inspect(lease:Takeover,outcome?:TakeoverReturn){
    const {peerId}=lease,other=this.matching(lease),host=this.store.peer(peerId).host;
    const before=JSON.stringify(lease),holders=JSON.stringify(other);
    const sameCustody=custodySnapshot(this.store,peerId);
    const marker=()=>lease.conflictOnly?this.store.rawSetting('takeoverResumed:'+peerId):undefined,source=marker();
    const legacyNative=()=>legacyClaudeForeground({home:this.home,store:this.store},lease);
    const evidence=legacyNative();
    const unchanged=()=>JSON.stringify(this.get(peerId))===before&&JSON.stringify(this.matching(lease))===holders&&sameCustody()&&
      marker()===source&&JSON.stringify(legacyNative())===JSON.stringify(evidence);
    const report=typeof outcome==='object'?outcome:undefined;

    const observed=evidence?.previousClaudeBinding?{...lease,window:{...recordedWindow(lease),
      previousClaudeBinding:lease.window?.previousClaudeBinding??evidence.previousClaudeBinding}}:
      evidence?.native?{...lease,window:addWindowNative(recordedWindow(lease),evidence.native)}:lease;
    const others=other.filter(row=>!coveredWindow(lease,row)).map(row=>row.foreground);
    const foreign=lease.foreign?.length?await checkForeignWindows(lease,lease.conflictOnly?others:[],this.probe):undefined;

    const result:WindowObservation=lease.conflictOnly?{verdict:'unknown',reason:'missing',backendDead:false,assertAfterMs:foreign?.after}:
      await observeWindow(observed,host,{home:this.home,probe:this.probe,verify:this.verify,report,others});
    if(!unchanged())return;
    const {window}=result;
    let nextObservation=lease.nextObservation;
    if(window?.protocol==='legacy'&&windowDomain(window)==='same'&&!lease.foreground&&!window.natives.length&&host!=='agy'&&result.verdict==='unknown'&&
      lease.controller&&Date.now()-lease.startedAt>=5000&&(nextObservation??0)<=Date.now()){
      const matches=await this.observe(lease,host);
      if(!unchanged())return;
      nextObservation=Date.now()+30_000;
      if(matches?.length){
        window.natives=matches.filter((p):p is WindowProcess=>!!p);window.live=true;
        result.assertAfterMs=undefined;
      }
    }

    if(lease.detached&&result.assertAfterMs===0)result.assertAfterMs=300_000;
    if(foreign?.remaining.length){
      if(foreign.active||result.verdict==='active'||result.verdict==='unknown'&&result.assertAfterMs===undefined)
        result.assertAfterMs=undefined;
      else result.assertAfterMs=Math.max(foreign.after,lease.detached||lease.assertedAt===undefined?result.assertAfterMs??0:0);
    }
    return{result,unchanged,nextObservation,foreign};
  }

  private available(lease:Takeover,peer:Peer,detached=false):boolean{
    return (detached||!lease.detached&&!lease.passive&&!lease.resumeRevoked)&&!this.opening.has(peer.id)&&!lease.agy?.release&&
      (!lease.claude||lease.claude.ready)&&(!lease.agy||!!lease.agy.ready)&&
      !permissionWritePending(this.store,peer.id)&&!(!detached&&peer.owner==='nxbridge'&&this.permissions?.blocksControl?.(peer.id))&&
      !this.confirmationBlocked?.(peer)&&!this.resumeBlocked?.(peer,detached)&&!this.store.restartUnsettled(peer.id);
  }
  private detachedEligible(lease:Takeover):boolean{
    const {peerId,membershipId}=lease,peer=this.store.peer(peerId);
    if(!lease.detached||lease.archivedConflict||this.store.cooperationFor(peerId)||!this.available(lease,peer,true)||
      (lease.conflictOnly?!resumedSource(this.store,lease,peer):!originalHolders(this.store,lease,peer)))return false;

    if(membershipId&&this.store.rooms.hasUnsettled(membershipId))return false;
    if(lease.agy){
      try{detachedAgyHolder(this.store,this.home,lease,peer);}catch{return false;}
    }
    return true;
  }
  private async detachedEvidence(lease:Takeover,observed?:NonNullable<Awaited<ReturnType<Takeovers['inspect']>>>):Promise<DetachedEvidence>{
    const check=observed??await this.inspect(lease);
    if(!check?.unchanged())return 'interrupted';
    const {result,foreign}=check,after=result.assertAfterMs;
    if(result.verdict!=='unknown'&&result.verdict!=='active'&&!foreign?.remaining.length)return 'exited';
    if(!after||result.verdict==='active'||foreign&&foreign.remaining.length!==lease.foreign?.length)return 'active';
    if(!this.detachedEligible(lease))return 'blocked';
    const peer=this.store.peer(lease.peerId);
    const backend=lease.conflictOnly?resumedSource(this.store,lease,peer)?.backend:lease.adopted?lease.adopted.endpoint:lease.endpoint;
    let turn:string|undefined;
    if(peer.host==='codex'&&backend?.mode==='app-server'&&!result.backendDead){
      if(!await this.codexIdle?.(peer,backend,stamp=>{turn=stamp;}))return 'active';
      if(!check.unchanged())return 'interrupted';
    }
    const sample=await takeoverTranscript(this.store,lease,peer);
    if(!sample||!check.unchanged())return 'interrupted';
    const window=result.window??recordedWindow(lease);
    const identity=JSON.stringify([lease.id,lease.sessionId,lease.pairId,lease.membershipId,peer.owner,
      lease.foreground,lease.controller,{...window,live:undefined},lease.foreign,backend?.runtimeId,lease.handoffId,
      lease.agy?.endpointEpoch,lease.agy?.bindingEpoch,sample.configHome]);
    const stamp=JSON.stringify([sample.file,sample.stamp,result.backendDead,turn]);
    return{proof:{identity,stamp,configHome:sample.configHome,after},modifiedAt:sample.modifiedAt};
  }
  private archive(lease:Takeover){
    const {peerId,sessionId,endpoint}=lease,peer=this.store.peer(peerId);
    archiveDetached(this.store,lease,lease.detached!.observation!.configHome);
    if(lease.agy)detachedAgyHolder(this.store,this.home,lease,peer)();
    else if(lease.handoffId){
      if(!this.resumeClaude)throw new BridgeError('handoff_changed','无法核实原窗口的交接记录。');
      this.resumeClaude(lease,peer);
    }else if(lease.adopted){
      if(!endpoint||this.store.endpoints(peerId).some(ep=>ep.epoch===endpoint.epoch&&!sameNativeEndpoint(ep,endpoint)))
        throw new BridgeError('session_changed','原窗口的端点已改变。');
      closeVerifiedEndpoint(this.store,undefined,endpoint,sessionId);
      this.store.updatePeer(peerId,{owner:'nxbridge'});
      this.store.deleteSetting('managedAdopted:'+peerId);
    }
    this.permissions?.resumed?.(lease,peer);
    this.store.deleteSetting('takeoverResumed:'+peerId);
    this.store.deleteSetting('agyForegroundResume:'+peerId);
    if(peer.state!=='paused'&&!this.store.activeEndpoints(peerId).length&&!this.store.bindings.current(peerId))
      this.store.updatePeer(peerId,{state:'offline'});
    this.store.event('takeover.detached_acquired',{peerId,leaseId:lease.id});
  }
  private eligible(lease:Takeover,peer:Peer){
    if(!this.available(lease,peer))return false;
    if(lease.foreign?.length&&(!takeoverMembershipMatches(this.store,lease)||takeoverPaused(this.store,peer)))return false;
    return lease.conflictOnly?!!resumedSource(this.store,lease,peer):originalResumeHolders(this.store,lease,peer);
  }
  private canConfirm(lease:Takeover,after:number|undefined,since:number):boolean{
    const {peerId,membershipId}=lease,peer=this.store.peer(peerId);
    if(after===undefined||!takeoverMembershipMatches(this.store,lease)||after>0&&Date.now()-(lease.foreignSince??since)<after||
      (lease.foreign?.length?lease.foreignConfirmed:lease.assertedAt!==undefined)||!this.eligible(lease,peer))return false;
    return peer.host!=='agy'||!membershipId||!pendingAgyEffects(this.store,{memberId:peerId,roomId:lease.pairId,membershipId});
  }
  wait(id:string,scope?:'member'|'detached'):TakeoverWait|undefined{
    const lease=this.get(id),wait=lease?.wait;
    if(!lease||!wait)return;

    if(scope){
      const member=lease.archivedConflict?!!this.store.cooperationFor(id):takeoverMembershipMatches(this.store,lease);
      if(member!==(scope==='member'))return;
    }
    const {assertAfterMs,token,...visible}=wait;
    if(lease.assertedAt!==undefined&&!lease.resumeRevoked&&wait.reason!=='foreign'&&wait.readiness!=='window'&&takeoverPaused(this.store,this.store.peer(id)))
      return{since:wait.since,reason:'asserted',readiness:'paused',domain:takeoverCommandDomain(),window:takeoverWindowIdentity(lease)};
    return{...visible,domain:takeoverCommandDomain(),window:takeoverWindowIdentity(lease),
      ...(lease.foreign?.length?{foreignCount:lease.foreign.length,includeOriginal:!lease.conflictOnly&&lease.assertedAt===undefined}:{}),
      ...(token&&this.canConfirm(lease,assertAfterMs,wait.since)?{token}:{})};
  }

  async confirmClosed(peerId:string,token:string,authorize:()=>void):Promise<{confirmed:true;detached?:{receipt:string;name:string;notify:boolean}}>{
    const unavailable=()=>new BridgeError('takeover_confirmation_unavailable','现在不能确认这次关窗。请以当前状态里这位成员的提示为准。');
    const lease=this.get(peerId);
    if(lease?.detached)return this.detached.confirm(lease,token,authorize);
    if(!lease?.wait||lease.wait.token!==token||!this.canConfirm(lease,lease.wait.assertAfterMs,lease.wait.since))throw unavailable();
    const check=await this.inspect(lease);
    if(!check)throw unavailable();
    if(lease.foreign?.length){
      if(check.result.assertAfterMs===undefined||check.foreign?.remaining.length!==lease.foreign.length){
        this.saveForeign(lease,check);
        throw unavailable();
      }
    }else if(check.result.verdict!=='unknown')throw unavailable();
    authorize();
    if(!check.unchanged()||!this.canConfirm(lease,check.result.assertAfterMs,lease.wait.since))throw unavailable();
    this.store.transaction(()=>{
      this.quiet.reset(lease.id);
      this.store.setSetting(key(peerId),{...lease,assertedAt:lease.assertedAt??Date.now(),verifiedNative:undefined,
        foreignConfirmed:lease.foreign?.length?true:undefined,window:check.result.window??lease.window,
        wait:{since:lease.wait!.since,reason:'asserted'}});
      this.store.event('takeover.asserted',{peerId,leaseId:lease.id});
    });
    return{confirmed:true};
  }
  noteWaiting(lease:Takeover,reason:'stopping'|'settleFailed',error?:unknown):void{
    if(JSON.stringify(this.get(lease.peerId))!==JSON.stringify(lease))return;
    if(reason==='stopping'&&lease.wait?.reason===reason)return;
    this.quiet.reset(lease.id);
    const cause=settlementCause(error);
    const failure=reason==='settleFailed'?{failures:lease.wait?.cause===cause?(lease.wait.failures??0)+1:1,cause,
      directory:cause==='access'?settlementDirectory(error,this.home,lease):undefined}:{};
    this.store.setSetting(key(lease.peerId),{...lease,wait:{since:lease.wait?.since??Date.now(),reason,...failure}});
  }
  private saveObservation(lease:Takeover,result:WindowObservation,nextObservation?:number,readiness?:TakeoverWait['readiness']){
    let wait:Takeover['wait'];

    if(lease.assertedAt!==undefined)wait={since:lease.wait?.since??lease.assertedAt,reason:'asserted',readiness,
      ...(readiness==='observing'?{failures:lease.wait?.failures,cause:lease.wait?.cause,directory:lease.wait?.directory}:{})};
    else if(lease.passive&&lease.wait)wait=lease.wait;
    else if(!result.native||lease.passive){
      const since=lease.wait?.since??Date.now(),{reason,assertAfterMs}=result;
      const token=this.canConfirm(lease,assertAfterMs,since)?lease.wait?.token??randomUUID():undefined;
      wait={since,reason,assertAfterMs,token};
    }
    const update={...lease,window:result.window??lease.window,verifiedNative:lease.passive?undefined:result.native,wait,nextObservation};
    if(JSON.stringify(update)!==JSON.stringify(lease))this.store.setSetting(key(lease.peerId),update);
  }
  private discharge(lease:Takeover,backend:string):void{
    this.quiet.reset(lease.id);
    if(lease.detached)this.detached.exited(lease);
    if(this.store.setting<{leaseId:string}>('takeoverResumed:'+lease.peerId)?.leaseId===lease.id)
      this.store.deleteSetting('takeoverResumed:'+lease.peerId);
    if(lease.membershipId)this.store.rooms.recordSettlement(lease.membershipId);
    if(lease.foreground&&this.store.setting<{sessionId:string}>('takeoverAsserted:'+lease.peerId)?.sessionId===lease.sessionId)
      this.store.setSetting('takeoverAsserted:'+lease.peerId,null);
    if(this.store.getPeer(lease.peerId)?.host==='codex')this.store.deleteSetting('codexInput:'+lease.peerId);
    this.store.setSetting(key(lease.peerId),null);
    this.store.event('takeover.returned',{peerId:lease.peerId,leaseId:lease.id,backend});
  }
  settleUnpublished(lease:Takeover,settle:()=>void):boolean{
    if(lease.claude?.ready!==false||JSON.stringify(this.get(lease.peerId))!==JSON.stringify(lease))return false;
    this.store.transaction(()=>{settle();this.discharge(lease,'not_started');});
    return true;
  }
  private closeAgy(lease:Takeover,peer:Peer):boolean{
    const {peerId,sessionId,membershipId,foreground,agy}=lease;
    if(!agy?.ready||!foreground)return false;
    const original=originalHolders(this.store,lease,peer);
    if(agy.endpointEpoch){
      recordClosedAgyGeneration(this.store,{memberId:peerId,membershipId,sessionId,ownerMode:'foreground',
        generation:agy.endpointEpoch,bindingEpoch:agy.bindingEpoch,
        process:{pid:foreground.pid,startedAt:foreground.procStart,generationFormat:foreground.generationFormat}});
    }else{
      for(const ep of this.store.endpoints(peerId))
        if(ep.mode==='agy-foreground'&&ep.pid===foreground.pid&&ep.procStart===foreground.procStart&&
          ep.bindingEpoch&&this.store.bindings.context(peerId,ep.bindingEpoch)?.sessionId===sessionId)
          closeAgyForeground(this.store,membershipId,ep,sessionId);
    }
    if(!original||!takeoverMembershipMatches(this.store,lease)||this.store.activeEndpoints(peerId).length||this.store.bindings.current(peerId))return false;
    if(peer.state!=='paused'&&!this.store.cooperationFor(peerId)?.paused)this.store.updatePeer(peerId,{state:'offline'});
    return followTakeover(this.store,lease,peer);
  }
  private revokeSuccessor(lease:Takeover){
    if(lease.assertedAt===undefined||lease.resumeRevoked)return lease;
    const peer=this.store.peer(lease.peerId);
    if(takeoverMembershipMatches(this.store,lease)&&(lease.conflictOnly?resumedSource(this.store,lease,peer):
      originalResumeHolders(this.store,lease,peer)))return lease;
    this.quiet.reset(lease.id);
    const revoked={...lease,resumeRevoked:true as const,foreignConfirmed:undefined,
      wait:{since:lease.wait?.since??Date.now(),reason:lease.foreign?.length?'foreign' as const:'asserted' as const,
        readiness:'revoked' as const}};
    this.store.setSetting(key(lease.peerId),revoked);
    return revoked;
  }

  private saveForeign(lease:Takeover,{foreign,result,unchanged}:NonNullable<Awaited<ReturnType<Takeovers['inspect']>>>){
    this.quiet.reset(lease.id);
    if(!foreign||!unchanged())return false;
    const {remaining}=foreign,{peerId}=lease;
    if(!remaining.length&&lease.conflictOnly){
      if(lease.detached)this.detached.exited(lease);
      this.store.setSetting(key(peerId),null);return true;
    }
    const changed=remaining.length!==lease.foreign!.length;
    if(lease.detached&&(changed||!result.assertAfterMs))lease=invalidateDetached(this.store,lease);
    const since=lease.wait?.since??Date.now();
    const after=result.assertAfterMs;
    const token=!changed&&this.canConfirm(lease,after,since)?lease.wait?.token??randomUUID():undefined;
    const wait:Takeover['wait']=remaining.length?{since,reason:'foreign',assertAfterMs:after,token,readiness:lease.resumeRevoked?'revoked':undefined}:
      {since,reason:lease.assertedAt===undefined?'missing':'asserted'};
    const next={...lease,window:result.window??lease.window,foreign:remaining.length?remaining:undefined,
      foreignSince:remaining.length?lease.foreignSince??since:undefined,foreignConfirmed:undefined,wait};
    if(JSON.stringify(next)!==JSON.stringify(lease))this.store.setSetting(key(peerId),next);
    return false;
  }
  private async observeAssertion(lease:Takeover,observation:NonNullable<Awaited<ReturnType<Takeovers['inspect']>>>){
    const {result,unchanged,nextObservation}=observation,{peerId,id}=lease;
    const wait=(readiness:TakeoverWait['readiness'])=>{
      if(readiness!=='observing')this.quiet.reset(id);
      if(unchanged())this.saveObservation(lease,result,nextObservation,readiness);
      return false;
    };
    const peer=this.store.peer(peerId);
    const available=()=>{
      const current=this.store.peer(peerId);
      if(lease.conflictOnly)return this.eligible(lease,current)&&(current.host!=='agy'||!lease.membershipId||
        !pendingAgyEffects(this.store,{memberId:peerId,roomId:lease.pairId,membershipId:lease.membershipId}));
      return this.available(lease,current)&&followDeclaration(this.store,lease,current)&&
        (!lease.agy||canResumeAgyAfterAssertion(this.store,this.home,lease,current));
    };
    if(lease.resumeRevoked)return wait('revoked');
    if(result.verdict==='active'||result.assertAfterMs===undefined)return wait('window');
    if(!available())return wait('blocked');
    const backend=lease.conflictOnly?resumedSource(this.store,lease,peer)?.backend:lease.adopted?lease.adopted.endpoint:lease.endpoint;
    let turn:string|undefined;
    if(peer.host==='codex'&&backend?.mode==='app-server'&&!result.backendDead){
      if(!await this.codexIdle?.(peer,backend,stamp=>{turn=stamp;}))return wait('active');
      if(!unchanged())return wait('blocked');
    }
    const sample=await takeoverTranscript(this.store,lease,peer);
    if(!unchanged()||!available())return wait('blocked');
    if(!sample)return wait('unreadable');
    if(peer.host==='codex')sample.stamp+=JSON.stringify([backend?.runtimeId,result.backendDead,turn]);
    const readiness=this.quiet.observe(id,sample);
    if(readiness!=='ready')return wait(readiness);
    this.quiet.reset(id);
    try{
      this.store.transaction(()=>{
        if(lease.conflictOnly){
          this.store.setSetting(key(peerId),null);
          this.store.event('takeover.conflict_cleared',{peerId,leaseId:id});
          return;
        }
        this.permissions?.resumed?.(lease,peer);
        resumeAfterAssertion(this.store,this.home,{...lease,window:result.window??lease.window},peer,sample,this.resumeClaude);
        if(lease.agy)this.profiles?.foregroundReturned(lease,this.store.peer(peerId));
      });
    }catch(error){
      this.noteWaiting(lease,'settleFailed',error);
      throw error;
    }
    return true;
  }
  async returned(peerId:string,id:string,outcome?:TakeoverReturn,
    settle?:(lease:Takeover,peer:Peer,exited:{foreground?:Takeover['foreground'];endpoint?:Endpoint})=>boolean|void,
    hint?:TakeoverReturnHint):Promise<boolean>{

    const sample=this.remoteSamples.get(id);
    if(sample)await sample;
    let value=this.get(peerId);if(!value)return true;if(value.id!==id||value.claude?.ready===false)return false;
    value=this.revokeSuccessor(value);
    const currentSession=this.store.peer(peerId).sessionId;
    if(value.resumeRevoked&&currentSession&&currentSession!==value.sessionId){

      this.store.transaction(()=>{
        this.store.setSetting(key(peerId),null);
        this.store.event('takeover.superseded',{peerId,leaseId:id});
      });
      return true;
    }
    if(value.agy&&!value.agy.ready){
      if(this.opening.has(peerId)){
        if(!value.agy.displaced&&value.membershipId&&value.agy.sourceGeneration){
          const record=new AgyRuntimeRecords(this.home).get({memberId:peerId,roomId:value.pairId,membershipId:value.membershipId});
          this.observeAgyGeneration(value,record?.generation);
        }
        return false;
      }
      if(value.agy.stopping)return this.reconcileAgyStop(value,value.agy.stopping);
      this.cancelUnpublishedAgy(value);return true;
    }
    let observation=await this.inspect(value,outcome);

    if(typeof outcome==='object'&&!observation?.unchanged()){
      value=this.get(peerId);
      if(!value)return true;
      if(value.id!==id)return false;
      observation=await this.inspect(value,outcome);
    }
    if(!observation?.unchanged()){this.quiet.reset(id);return false;}
    const {result,nextObservation}=observation;
    if(value.detached&&(result.verdict==='unknown'||result.verdict==='active'||value.foreign?.length)){
      const state=value.detached,lease=value;
      if(!result.assertAfterMs||result.verdict==='active'||observation.foreign&&observation.foreign.remaining.length!==value.foreign?.length){
        if(value.foreign?.length)return this.store.transaction(()=>this.saveForeign(lease,observation!));
        this.store.transaction(()=>this.store.setSetting(key(peerId),invalidateDetached(this.store,lease)));
        value=this.get(peerId)!;
      }else if(state.offer||state.observation){
        await this.detached.observe(lease,()=>this.detachedEvidence(lease,observation));
        if(!observation.unchanged())return false;
      }
    }
    if(value.foreign?.length){
      if(value.foreignConfirmed&&result.assertAfterMs!==undefined&&observation.foreign?.remaining.length===value.foreign.length)
        return this.observeAssertion(value,observation);
      return this.saveForeign(value,observation);
    }
    if(result.verdict==='active'||result.verdict==='unknown'){
      if(value.assertedAt!==undefined)return this.observeAssertion(value,observation);
      this.saveObservation(value,result,nextObservation);
      if(hint&&result.missingExitProof&&this.canConfirm(value,0,Date.now()))hint.reason='opaque';
      return false;
    }
    const lease={...value,window:result.window??value.window},peer=this.store.peer(peerId);
    const opened=result.verdict!=='not_started'&&(!!lease.foreground||!!lease.window?.natives.length||lease.window?.protocol!=='gated');
    const backend=lease.adopted?.endpoint??lease.endpoint;
    try{
      this.store.transaction(()=>{
        const follow=lease.agy?this.closeAgy(lease,peer):settle?.(lease,peer,{foreground:opened?lease.foreground:undefined,
          endpoint:result.backendDead?backend:undefined})!==false;
        if(opened&&!lease.agy&&!lease.passive){
          if(!lease.foreground)this.permissions?.foregroundMayHaveOpened(lease,peer);
          this.permissions?.returned(lease,peer);
        }
        if(opened&&follow&&!lease.passive)this.profiles?.foregroundReturned(lease,this.store.peer(peerId));
        if(peer.sessionId===lease.sessionId&&hostingRecord(this.store,peer)?.verificationTakeoverId===id)
          writeHosting(this.store,peer,{verifying:false,verificationRuntimeId:undefined,verificationEndpoint:undefined,verificationTakeoverId:undefined,verificationError:undefined});
        this.discharge(lease,result.backendDead?'dead':'unknown');
      });
    }catch(error){
      this.noteWaiting(value,'settleFailed',error);
      if(error instanceof BridgeError&&error.code==='session_changed'&&lease.agy)return false;
      throw error;
    }
    cleanupWindowCompletion(this.home,lease);
    return true;
  }
}


export function recordManagedAdoption(store:Store,peer:Peer,input:RegisterInput,original?:Endpoint):void{
  if(peer.host==='codex'&&hostingRecord(store,peer)?.released){writeHosting(store,peer,{phase:undefined,verified:true,reason:undefined});return;}
  if(store.setting(key(peer.id)))throw new BridgeError('foreground_active','原接管尚未结束，未覆盖其租约。');
  const pair=store.cooperationFor(peer.id);if(!pair||!peer.sessionId)throw new BridgeError('session_changed','原房间已改变。');

  const window=registrationWindow(input),endpoint=window?store.activeEndpoints(peer.id).find(ep=>
    ep.mode===input.endpoint.mode&&ep.address===input.endpoint.address&&ep.pid===window.pid&&ep.procStart===window.procStart&&
    ep.configHome&&sameDirectory(ep.configHome,window.configHome)):store.endpoint(peer.id);
  const lease:Takeover={id:randomUUID(),peerId:peer.id,pairId:pair.id,cooperationKind:pair.kind,membershipId:pair.membershipId,sessionId:peer.sessionId,kind:'remote',startedAt:Date.now(),...(endpoint?{endpoint}:{}),...(window?{foreground:{pid:window.pid,procStart:window.procStart}}:{}),adopted:{endpoint:original}};
  lease.window=newTakeoverWindow('adopted',lease.foreground);
  lease.verifiedNative=lease.foreground;
  store.setSetting(key(peer.id),lease);store.setSetting('managedAdopted:'+peer.id,{at:lease.startedAt,leaseId:lease.id,sessionId:peer.sessionId});store.event('takeover.adopted',{peerId:peer.id,leaseId:lease.id,sessionId:peer.sessionId});
}
