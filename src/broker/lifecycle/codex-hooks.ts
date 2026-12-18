import path from 'node:path';
import type {RefreshRisk} from './codex-refresh-delivery.js';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {existsSync} from 'node:fs';
import type {Store} from '../../storage/store.js';
import type {BridgeConfig,Endpoint,Peer} from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {sameDirectory} from '../../shared/files.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {managedRuntimeNativeState,managedRuntimes,type ManagedRuntime} from '../../hosts/managed-runtimes.js';
import {CodexHookRefreshReader,completeCodexHookRefresh,codexHookInstallPending,type CodexHookRefreshRecord} from '../../hosts/codex/codex-hook-refresh.js';
import {hookRefreshIssueMessage,type RefreshWait} from '../../hosts/codex/codex-hook-text.js';
import {codexRuntimeEndpoint,codexRuntimeRoute,type CodexRuntimeRoute} from '../../hosts/codex/codex-lineage.js';
import {codexOpenRestartEligible} from '../../hosts/codex/codex-open.js';
import {configHookTrustMessage,codexResumeCommand,hookRefreshRetryLimitMessage,hookRefreshUnavailableMessage,staleUserWindowsMessage,userWindowReloadText,type HookRefreshState,type HookRefreshWorkBlocker} from '../../hosts/codex/codex-hook-text.js';
import {parseCodexNativeWorkBlocker,type CodexNativeWorkBlocker} from '../../shared/codex-native-work.js';
import {hookApprovalRequired,type CodexHookTrust,type HookTrustObservation} from '../../hosts/codex/codex-hook-trust.js';
import {CodexUserHookGenerations,codexUserHookCandidates,isCodexUserHookStorageBusy,type CodexUserHookWindow,type TrustObservationBatch} from '../../hosts/codex/codex-user-hook-generations.js';
import type {IntegrationEvidence} from '../pairing/pair-anomalies.js';
import {ownedProcessState} from '../../process/process-stop.js';
import {codexHome} from '../../shared/local-paths.js';
import {activeRuntime} from '../../install/runtime-install.js';
import {codexPluginDisabled} from '../../hosts/codex/codex-registration.js';
import {codexRestartHold,intactCodexRestartSource,codexRestartSourceId} from '../../hosts/codex/codex-restart-profile.js';
import {deterministicEntryFailure,retryableRestartConfigFailure} from '../../hosts/launch-failure.js';
import {currentRecoveryScope,managedRecoveryKey,recoveryExitFor,type ManagedIncident} from '../recovery/managed-recovery.js';
import {hostingRecord,verifiedCodexUserRoute} from '../recovery/session-hosting.js';

type ProcessTurns=Record<string,{started?:string;observed?:string}>;
interface Hooks {
  epoch?():number;
  observeTarget?(id:string):()=>boolean;
  blocked?(id:string):boolean;
  identityPending?(peer:Peer):boolean;
  takingOver?(id:string):boolean;
  deliveryWait?(peer:Peer):RefreshWait|undefined;
  wakeHistory?(peer:Peer):'scanning'|'closed'|'unverified'|undefined;
  risk?(peer:Peer,endpoint:Endpoint):RefreshRisk[]|undefined;
  retire?(risks:RefreshRisk[],requestId:string):void;
  paused():boolean;enabled(id:string):boolean;afterPump():Promise<void>|undefined;
  autoRefresh():boolean;
  servingBuildId():string|undefined;
  pendingUpgrade?():{createdAt:number;notice?:import('../../ipc/broker-upgrade-retry.js').UpgradeNotice}|undefined;
  inFlight(requestId:string):boolean;
  endpoint(peer:Peer):Endpoint|undefined;evidence(peer:Peer,record?:boolean):IntegrationEvidence;
  rulesSessionStartNeeded?(peer:Peer,endpoint:Endpoint):boolean;
  nativeActive?(peer:Peer,endpoint:Endpoint):boolean;
  progress(peer:Peer,endpoint:Endpoint):unknown;
  workProgress?(peer:Peer,endpoint:Endpoint,processTurns?:ProcessTurns):unknown;
  wakeKey?(peer:Peer,endpoint:Endpoint):string|undefined;
  readiness(peer:Peer,endpoint:Endpoint):Promise<{ready:boolean;progress?:unknown;blocker?:CodexNativeWorkBlocker;error?:string;code?:string}>;
  restart(peer:Peer,endpoint:Endpoint,onRequest:(requestId:string)=>void,membership:CooperationMembership):Promise<{restarted?:boolean;text?:string}>;
  changed(peer:Peer):void;track(work:Promise<void>):void;
}
interface Target {peer:Peer;endpoint:Endpoint;configHome:string}
interface RequestBroker {pid:number;startedAt:string}
type RefreshClock={at:number;phase?:'scanning'|'resumed'};
interface AcceptedConsent {member:CooperationMembership;risks:RefreshRisk[]}
interface Attempt {failedProof?:string;recheckProof?:boolean;proofRequestId?:string;accepted?:AcceptedConsent;buildId?:string;markers?:string[];wakeKey?:string;peerId:string;sessionId:string;source:CodexRuntimeRoute;configHome:string;progress:string;startedAt?:number;held:boolean;phase?:'preflight'|'committing'|'stopping';requestId?:string;requestBroker?:RequestBroker;submitted?:boolean;maintenanceResumeFailures?:number;maintenanceResumeFailureRequestId?:string;readiness?:string;retryUsed?:boolean;retryAfter?:number;retryProgress?:string;blocked?:boolean;error?:string;code?:string;pausedBefore?:boolean;pausedByFailure?:boolean;quarantined?:boolean;blocker?:{pid:number;procStart:string;image?:string};nativeWork?:CodexNativeWorkBlocker;nativeWorkAt?:number;workProgress?:string;processTurns?:ProcessTurns}
const parseRequestBroker=(value:unknown):RequestBroker|undefined=>{
  const broker=value as Partial<RequestBroker>|null|undefined,pid=broker?.pid,startedAt=broker?.startedAt;
  if(typeof pid!=='number'||!Number.isSafeInteger(pid)||pid<=0||typeof startedAt!=='string'||!startedAt)return;
  return{pid,startedAt};
};
const attemptsKey='codexHookRestarts';

function restartBlocker(error:unknown){
  const blocker=(error as {restartBlocker?:Attempt['blocker']}|undefined)?.restartBlocker;
  return blocker&&{pid:blocker.pid,procStart:blocker.procStart};
}

const manualRetryCodes=new Set(['runtime_workload_active','runtime_workload_unverified','hooks_readiness_unavailable']);
const automaticRoute=(endpoint:Endpoint|undefined):endpoint is Endpoint&{runtimeId:string;pid:number;procStart:string}=>!!endpoint?.active&&endpoint.mode==='app-server'&&!endpoint.daemon&&!!endpoint.runtimeId&&!!endpoint.pid&&!!endpoint.procStart&&endpoint.processKind!=='foreground'&&!endpoint.nativeSession?.interactive;
const validAttempt=(value:unknown):value is Attempt=>{
  const attempt=value as Attempt|undefined;
  return!!attempt&&typeof attempt.peerId==='string'&&typeof attempt.sessionId==='string'&&typeof attempt.held==='boolean'&&typeof attempt.progress==='string'&&typeof attempt.configHome==='string'&&attempt.source?.mode==='app-server'&&typeof attempt.source.address==='string'&&typeof attempt.source.epoch==='string';
};


export class CodexHooks {
  private refreshReader=new CodexHookRefreshReader();
  private refreshByRuntime=new Map<string,CodexHookRefreshRecord[]>();
  private exitedGenerations=new Set<string>();
  private checkOfflineMarks=true;
  private attempts:Map<string,Attempt>;
  private observed=new Map<string,string>();
  private checking?:Promise<void>;
  private refreshStartedAt?:number;
  private refreshCompleted=false;
  private formationObservedAt?:number;
  private work?:Promise<void>;
  private readonly inspections=new Map<string,string>();
  private readonly inspectionFailed=new Set<string>();
  private readonly due=new Map<string,RefreshClock>();
  private restartTail=Promise.resolve();
  private readonly pendingEdges=new Set<string>();
  private reschedule=false;
  private activeRuntime?:string;
  private readonly instance=randomUUID();
  private readonly shown=new WeakMap<Attempt,string>();
  private activeRequest?:{id:string;attempt:Attempt;current:()=>boolean;eligible:()=>boolean;accepted?:AcceptedConsent;rechecking?:Attempt};
  private invalidAttemptsFile?:string;
  private invalidAttemptsKey?:string;
  private attemptsUnavailable=false;
  private archiveError?:string;
  private recordErrors:string[]=[];
  private userRecordsError?:string;
  private userRecordsBusy?:{since:number;error:string};
  private userRefresh?:{at:number;candidates:string};
  private configObservation?:HookTrustObservation;
  private readinessRetries=new Map<string,{due:number;delay:number;resetAt:number}>();
  constructor(private store:Store,private config:BridgeConfig,private home:string,private trust:CodexHookTrust,private hooks:Hooks,private now=()=>performance.now(),private users:Pick<CodexUserHookGenerations,'refresh'|'observeTrust'|'windows'|'liveWindows'|'ledgerPath'|'quarantinedFiles'>=new CodexUserHookGenerations(home)){
    const raw=store.rawSetting(attemptsKey);
    for(const [key,at,phase] of store.setting<[string,number,RefreshClock['phase']?][]>('codexRefreshSince')??[])this.due.set(key,{at,phase});
    let saved:{version?:number;entries?:unknown;invalidFile?:string;invalidKey?:string}|undefined;
    try{saved=raw===undefined?undefined:JSON.parse(raw);}catch{                           }
    const entries:[string,Attempt][]=Array.isArray(saved?.entries)?saved.entries.flatMap(value=>Array.isArray(value)&&value.length===2&&typeof value[0]==='string'&&validAttempt(value[1])?[[value[0],{...value[1],requestBroker:parseRequestBroker(value[1].requestBroker),nativeWork:parseCodexNativeWorkBlocker(value[1].nativeWork)}] as [string,Attempt]]:[]):[];
    const readable=raw===undefined||saved?.version===1&&Array.isArray(saved.entries)&&entries.length===saved.entries.length&&new Map(entries).size===entries.length;
    if(readable){this.attempts=new Map(entries);this.invalidAttemptsFile=saved?.invalidFile;this.invalidAttemptsKey=saved?.invalidKey;}
    else{
      this.attempts=new Map();

      for(const [key,attempt]of entries){
        const peer=store.getPeer(attempt.peerId);
        if(attempt.held&&peer?.owner==='nxbridge'&&peer.sessionId===attempt.sessionId)this.attempts.set(key,{...attempt,quarantined:true});
      }
      const quarantine=(peer:Peer,requestId:string,source?:unknown)=>{
        if([...this.attempts.values()].some(attempt=>attempt.peerId===peer.id&&attempt.sessionId===peer.sessionId))return;
        const endpoint=hooks.endpoint(peer),route=source as CodexRuntimeRoute|undefined;
        const original=route?.mode==='app-server'&&typeof route.address==='string'&&typeof route.epoch==='string'?route:endpoint?codexRuntimeRoute(endpoint):{mode:'app-server' as const,address:'',epoch:'',runtimeId:'unverified',pid:null,procStart:null};
        this.attempts.set('quarantine:'+peer.id,{peerId:peer.id,sessionId:peer.sessionId!,source:original,configHome:endpoint?.configHome??config.codexHome??codexHome(),progress:'record_invalid',held:true,submitted:true,quarantined:true,requestId,code:'hooks_attempts_invalid'});
      };
      for(const request of store.unresolvedRestartRequests()){
        const peer=request.peerId?store.getPeer(request.peerId):undefined;
        if(peer?.host==='codex'&&peer.owner==='nxbridge'&&peer.sessionId&&peer.sessionId===request.sessionId)quarantine(peer,request.requestId,request.expectedRuntime);
      }
      for(const peer of store.peers())if(peer.host==='codex'&&peer.owner==='nxbridge'&&peer.sessionId&&peer.pauseReason==='restart_incomplete')quarantine(peer,'quarantine-'+randomUUID());
      this.invalidAttemptsFile=path.join(home,'nxbridge.db');this.attemptsUnavailable=true;
      this.saveAttempts();
    }

    let removed=false;
    for(const [key,attempt] of this.attempts)if(attempt.held&&(!attempt.requestId||attempt.submitted===false&&!store.restartRequest(attempt.requestId))){this.attempts.delete(key);removed=true;}


    for(const attempt of this.attempts.values())if(this.invalidateLegacyBlocker(attempt))removed=true;
    if(removed)this.saveAttempts();
  }
  private invalidateLegacyBlocker(attempt:Attempt):boolean{
    if(process.platform!=='linux'||attempt.held||attempt.code!=='runtime_workload_active'||attempt.blocker?.image!=='codex-code-mode-host (deleted)')return false;
    delete attempt.blocker;delete attempt.error;delete attempt.code;delete attempt.blocked;
    delete attempt.readiness;delete attempt.retryProgress;attempt.progress='';
    return true;
  }
  get pending():boolean{return!!(this.work||this.checking||this.inspections.size);}
  prune(peers:ReadonlyMap<string,Peer>,endpoints:readonly Endpoint[]):void{
    this.checkOfflineMarks=true;
    const scopes=new Map<string,{configHome:string;cwd:string}>();
    const add=(configHome:string,cwd:string)=>scopes.set(JSON.stringify([path.resolve(configHome),path.resolve(cwd)]),{configHome,cwd});
    for(const endpoint of endpoints){
      if(!endpoint.active)continue;
      const peer=peers.get(endpoint.peerId),home=endpoint.configHome??this.config.codexHome;
      if(peer?.host==='codex'&&home)add(home,peer.cwd);
    }
    for(const window of [...this.users.windows(),...this.users.liveWindows()])add(window.configHome,window.cwd);
    for(const key of this.observed.keys())if(!scopes.has(key))this.observed.delete(key);
    this.trust.prune(scopes.values());
  }

  private serviceOutdated():boolean{return activeRuntime(this.home)?.buildId!==this.hooks.servingBuildId();}
  private configTargets(peer:Peer):Target[]{
    if(peer.host!=='codex'||!this.hooks.enabled(peer.id))return[];
    return this.store.activeEndpoints(peer.id).flatMap(endpoint=>{
      const configHome=endpoint.configHome??this.config.codexHome;return configHome?[{peer,endpoint,configHome}]:[];
    });
  }
  private targets(ids?:readonly string[]):Target[]{
    if(ids)return [...new Set(ids)].flatMap(id=>{
      const peer=this.store.getPeer(id);
      return peer?this.configTargets(peer):[];
    });

    return this.store.activeEndpoints().flatMap(endpoint=>{
      const configHome=endpoint.configHome??this.config.codexHome,peer=this.store.getPeer(endpoint.peerId);
      return configHome&&peer?.host==='codex'&&this.hooks.enabled(peer.id)?[{peer,endpoint,configHome}]:[];
    });
  }
  private userCandidates(){
    const {peers,endpoints}=this.store.codexPatrolRoutes('window');
    return codexUserHookCandidates(peers,endpoints,this.store.bindings.all());
  }
  private userConfigIssues(trust:HookTrustObservation,targets:Target[],ids?:readonly string[],human=false,memberScope=false){
    const key=(window:CodexUserHookWindow)=>JSON.stringify([window.configHome,window.sessionId,window.pid,window.procStart]);
    const visible=(window:{peerId:string})=>!memberScope||!ids||ids.includes(window.peerId);
    const windows=new Map(this.users.windows().filter(visible).map(window=>[key(window),window]));
    for(const window of this.users.liveWindows())if(visible(window)&&trust.current(window.configHome,window.cwd)==='required'){
      const value:CodexUserHookWindow={...window,cause:'trust_change',recovery:window.mode==='embedded'?'resume_window':'reload_backend_then_resume'};
      if(!windows.has(key(value)))windows.set(key(value),value);
    }
    const homes=ids?[...targets.map(value=>value.configHome),...[...windows.values()].filter(window=>ids.includes(window.peerId)).map(window=>window.configHome)]:undefined;
    if(homes&&!homes.length&&ids!.some(id=>this.store.getPeer(id)?.host==='claude'))homes.push(this.config.codexHome??codexHome());
    const configKeys=homes&&new Set(homes.map(trust.configKey));
    const groups=new Map<string,CodexUserHookWindow[]>();
    for(const window of windows.values()){
      if(configKeys&&!configKeys.has(trust.configKey(window.configHome)))continue;
      const group=groups.get(window.configHome)??[];group.push(window);groups.set(window.configHome,group);
    }
    if(!groups.size)return[];

    const displayHomes=[...targets.map(target=>target.configHome),this.config.codexHome??codexHome()];
    let endpointHomes:string[]|undefined,bindingHomes:string[]|undefined;
    return [...groups].map(([configHome,group])=>{
      const configKey=trust.configKey(configHome),matches=(home:string)=>trust.configKey(home)===configKey;
      const displayHome=displayHomes.find(matches)
        ??(endpointHomes??=this.store.endpoints().flatMap(endpoint=>endpoint.configHome&&this.store.getPeer(endpoint.peerId)?.host==='codex'?[endpoint.configHome]:[])).find(matches)
        ??(bindingHomes??=this.store.bindings.all().filter(binding=>binding.host==='codex').map(binding=>binding.configHome)).find(matches)
        ??configHome;
      const states=group.map(window=>trust.current(configHome,window.cwd));
      const state=states.some(state=>state==='required')?'required' as const:states.every(state=>state==='trusted')?'trusted' as const:'unknown' as const;
      const userWindows=group.map(window=>{
        const peer=this.store.getPeer(window.peerId),evidence=peer?.sessionId===window.sessionId?this.hooks.evidence(peer,false):undefined;
        const endpoint=evidence?.hookRuntime?this.store.endpoints(window.peerId).find(value=>{
          const native=value.daemon?value:value.native??value;
          return native.pid===window.pid&&native.procStart===window.procStart&&codexRuntimeEndpoint(value,evidence.hookRuntime!,'route');
        }):undefined;
        const certainty=endpoint&&evidence?.hookError&&hookApprovalRequired(evidence.hookError)?'confirmed' as const:'possible' as const;
        return{peer_id:window.peerId,name:window.name,session_id:window.sessionId,pid:window.pid,proc_start:window.procStart,cwd:window.cwd,mode:window.mode,certainty,recovery:window.recovery,resume_command:codexResumeCommand(window.sessionId,displayHome,process.platform,window.cwd)};
      });
      return{scope:'config' as const,code:'hooks_restart_required' as const,owner:'user' as const,tier:1 as const,config_home:displayHome,trust:state,user_windows:userWindows,message:staleUserWindowsMessage(displayHome,state,userWindows,human)};
    });
  }
  private requiredConfigTargets(targets:Target[],trust:HookTrustObservation){
    const seen=new Set<string>();
    return targets.filter(target=>{
      const key=trust.configKey(target.configHome);
      if(seen.has(key)||trust.current(target.configHome,target.peer.cwd)!=='required')return false;
      seen.add(key);return true;
    });
  }

  withConfigObservation<T>(work:(trust:HookTrustObservation)=>T):T{
    if(this.configObservation)return work(this.configObservation);
    return this.trust.observe(trust=>{
      this.configObservation=trust;
      try{return work(trust);}finally{this.configObservation=undefined;}
    });
  }
  configNoticeIssues(peerId:string){
    const peer=this.store.getPeer(peerId);
    if(peer?.host!=='codex'||!this.hooks.enabled(peerId))return[];
    const required=peer?this.withConfigObservation(trust=>this.requiredConfigTargets(this.configTargets(peer),trust).map(({configHome})=>
      ({code:'hooks_trust_required',message:configHookTrustMessage(configHome)}))):[];
    const {records,attempts}=this.managedConfigIssues(false);
    return [...required,...records,...attempts];
  }
  configIssues(ids?:readonly string[],human=false,memberScope=false){
    return this.withConfigObservation(trust=>this.readConfigIssues(trust,ids,human,memberScope));
  }
  private readConfigIssues(trust:HookTrustObservation,ids:readonly string[]|undefined,human:boolean,memberScope:boolean){
    const targets=this.targets(ids),groups=this.userConfigIssues(trust,targets,ids,human,memberScope);
    if(ids&&!ids.some(id=>this.store.getPeer(id)?.host==='codex'&&this.hooks.enabled(id)))return groups;
    let windowTargets=memberScope||!ids?targets:undefined;
    const issues=this.requiredConfigTargets(targets,trust).map(target=>{
      const key=trust.configKey(target.configHome),group=groups.find(value=>trust.configKey(value.config_home)===key);
      const users=group?[]:(windowTargets??=this.targets()).filter(value=>value.peer.owner==='user'&&['root','fork'].includes(value.peer.kind)&&trust.configKey(value.configHome)===key);
      const userWindows=group?.user_windows??[...new Map(users.map(({peer})=>[peer.id,{name:peer.name,...(peer.sessionId?{session_id:peer.sessionId,resume_command:codexResumeCommand(peer.sessionId,target.configHome)}:{})}])).values()];
      const manual=human&&!group?userWindowReloadText(userWindows):undefined;
      return{scope:'config' as const,code:'hooks_trust_required' as const,config_home:target.configHome,message:configHookTrustMessage(target.configHome,human)+(manual?' '+manual:''),...(userWindows.length?{user_windows:userWindows}:{})};
    });
    const userRecordIssues=[
      ...this.users.quarantinedFiles().map(file=>({reason:'user_records_quarantined' as const,file})),
      ...(this.userRecordsError?[{reason:'user_records_invalid' as const,file:this.users.ledgerPath,error:this.userRecordsError}]:[]),
      ...(!this.userRecordsError&&this.userRecordsBusy&&this.now()-this.userRecordsBusy.since>=5*60_000?[{reason:'user_records_busy' as const,file:this.users.ledgerPath,error:this.userRecordsBusy.error}]:[]),
    ].map(issue=>({scope:'config' as const,code:'hooks_refresh_unavailable' as const,owner:'user' as const,tier:1 as const,...issue,...this.unavailable(issue.reason,issue.file,human)}));
    const {records,attempts}=this.managedConfigIssues(human);
    return[...issues,...groups,...records,...userRecordIssues,...attempts];
  }
  private unavailable(reason:Parameters<typeof hookRefreshUnavailableMessage>[0],file:string,human:boolean,key?:string){
    const human_message=hookRefreshUnavailableMessage(reason,file,true,key),model_message=hookRefreshUnavailableMessage(reason,file,false,key);
    return{human_message,model_message,message:human?human_message:model_message};
  }
  private managedConfigIssues(human:boolean){
    const records=this.recordErrors.map(file=>({scope:'config' as const,code:'hooks_refresh_unavailable' as const,reason:'records_invalid' as const,file,...this.unavailable('records_invalid',file,human)}));
    const attempts=this.invalidAttemptsFile?[{scope:'config' as const,code:'hooks_refresh_unavailable' as const,reason:'attempts_invalid' as const,file:this.invalidAttemptsFile,...this.unavailable('attempts_invalid',this.invalidAttemptsFile,human,this.invalidAttemptsKey),...(this.invalidAttemptsKey?{archive_key:this.invalidAttemptsKey}:{}),...(this.archiveError?{error:this.archiveError}:{})}]:[];
    return{records,attempts};
  }
  private generation(runtime:ManagedRuntime){
    return JSON.stringify([runtime.id,runtime.pid,runtime.procStart,runtime.generationFormat,runtime.bootId]);
  }

  private async checkOfflineGenerations(runtimes:readonly ManagedRuntime[],current:()=>boolean):Promise<void>{
    this.checkOfflineMarks=false;
    if(!this.refreshByRuntime.size){this.exitedGenerations.clear();return;}
    const exited=new Set<string>();
    await Promise.all(runtimes.map(async value=>{
      if(!this.refreshByRuntime.has(value.id)||!value.pid||!value.procStart||value.nativeExited)return;
      const key=this.generation(value);
      if(this.exitedGenerations.has(key)){exited.add(key);return;}

      if(!value.peerId||this.store.getPeer(value.peerId)?.state!=='offline')return;
      if(await managedRuntimeNativeState(this.home,value)==='dead')exited.add(key);
    }));
    if(current())this.exitedGenerations=exited;
    else this.checkOfflineMarks=true;
  }
  private reloadRecords():ManagedRuntime[]{
    const errors:string[]=[],records=this.refreshReader.records(this.home,file=>errors.push(file));
    const runtimes=this.attempts.size||records.length?managedRuntimes(this.home).map(record=>record.value):[];
    let changed=false;
    for(const [key,attempt] of this.attempts){
      const peer=this.store.getPeer(attempt.peerId);

      if((!peer||!attempt.held&&peer.sessionId!==attempt.sessionId)&&(!attempt.requestId||!this.hooks.inFlight(attempt.requestId))){this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;continue;}
      if(this.activeRequest?.attempt===attempt)continue;
      if(attempt.held&&!attempt.markers&&peer?.sessionId===attempt.sessionId){


        attempt.markers=records.filter(record=>this.refreshMatches(record,peer,attempt.source,attempt.configHome)).map(record=>record.value.id);
        attempt.buildId=this.hooks.servingBuildId();changed=true;
      }
      const result=attempt.requestId?this.store.restartRequest(attempt.requestId):undefined;
      const restarted=(result?.response as {restarted?:boolean}|undefined)?.restarted;
      if(result?.type==='codex.restart.result'&&typeof restarted==='boolean'){this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;continue;}
      if(result?.error?.restartPhase==='before_stop'&&attempt.phase!=='stopping'){
        if(result.error.code==='handoff_retry'){

          if(attempt.maintenanceResumeFailures){
            this.attempts.set(key,{peerId:attempt.peerId,sessionId:attempt.sessionId,source:attempt.source,
              configHome:attempt.configHome,startedAt:attempt.startedAt,progress:'',held:false,buildId:attempt.buildId,markers:attempt.markers,
              maintenanceResumeFailures:attempt.maintenanceResumeFailures,maintenanceResumeFailureRequestId:attempt.maintenanceResumeFailureRequestId});
          }else this.attempts.delete(key);
          this.readinessRetries.delete(key);changed=true;continue;
        }

        const pendingBlocker=attempt.phase==='preflight'&&attempt.submitted&&!attempt.error&&attempt.progress&&result.error.restartBlocker;
        if(this.recordMaintenanceFailure(attempt,result.error)){attempt.error=result.error.message;attempt.code=result.error.code;changed=true;}
        if(attempt.held||pendingBlocker){
          const committed=attempt.phase==='committing';
          attempt.held=false;attempt.phase='preflight';attempt.blocked=true;attempt.error=result.error.message;attempt.code=result.error.code;
          attempt.blocker=attempt.workProgress===undefined?result.error.restartBlocker:restartBlocker(result.error);
          const nativeWork=parseCodexNativeWorkBlocker(result.error.nativeWorkBlocker);if(nativeWork)this.setWork(attempt,nativeWork);attempt.blocked=this.workBlocked(nativeWork);changed=true;
          this.invalidateLegacyBlocker(attempt);
          if(attempt.blocker){
            attempt.retryProgress=committed?attempt.workProgress:undefined;
            if(committed)this.deferReadiness(key,attempt);else this.readinessRetries.delete(key);
          }
        }
      }
      if(!attempt.held&&!this.inspections.has(attempt.peerId)&&!runtimes.some(runtime=>runtime.id===attempt.source.runtimeId)){this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;}
    }
    this.recordErrors=errors;
    const held=new Set([...this.attempts.values()].filter(a=>a.held).map(a=>a.source.runtimeId));
    const remaining=new Map<string,ManagedRuntime>();
    for(const runtime of runtimes){
      if(runtime.nativeExited)continue;
      if(this.exitedGenerations.size&&this.exitedGenerations.has(this.generation(runtime)))continue;
      remaining.set(runtime.id,runtime);
    }
    const byRuntime=new Map<string,CodexHookRefreshRecord[]>();
    for(const record of records){
      const needed=record.value.runtimes.some(mark=>{
        if(held.has(mark.id))return true;
        const peer=mark.peerId&&this.store.getPeer(mark.peerId);
        if(mark.peerId&&(!peer||mark.sessionId&&peer.sessionId!==mark.sessionId))return false;
        const runtime=remaining.get(mark.id);
        return runtime&&runtime.endpoint===mark.endpoint&&runtime.configHome&&
          (!mark.pid||mark.pid===runtime.pid&&mark.procStart===runtime.procStart)&&
          (!mark.peerId||mark.peerId===runtime.peerId)&&(!mark.sessionId||mark.sessionId===runtime.sessionId)&&
          (runtime.configHome===record.value.configHome||sameDirectory(runtime.configHome,record.value.configHome));
      });
      if(!needed){completeCodexHookRefresh(record);continue;}
      for(const mark of record.value.runtimes){
        if(!remaining.has(mark.id)&&!held.has(mark.id))continue;
        let list=byRuntime.get(mark.id);
        if(!list)byRuntime.set(mark.id,list=[]);
        list.push(record);
      }
    }
    this.refreshByRuntime=byRuntime;

    for(const [key,attempt] of this.attempts){
      if(attempt.held||this.activeRequest?.attempt===attempt||this.inspections.has(attempt.peerId))continue;
      const peer=this.store.getPeer(attempt.peerId),endpoint=peer&&this.hooks.endpoint(peer);
      if(!peer||!endpoint||!codexRuntimeEndpoint(endpoint,attempt.source,'route'))continue;
      const version=this.version(peer,endpoint,attempt.configHome);
      if(!attempt.markers||attempt.buildId!==version.buildId||version.markers.some(id=>!attempt.markers!.includes(id))){
        this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;
      }
    }
    if(changed)this.saveAttempts();
    this.updateDue(!errors.length);
    return runtimes;
  }

  private updateDue(recordsComplete:boolean):void{
    const live=new Set<string>();let changed=false,cleaned=false;
    let outdated:boolean|undefined;
    for(const id of new Set([...this.store.pairs().map(pair=>pair.codex),...this.store.activeGroupMembers()])){
      const peer=this.store.getPeer(id);
      if(peer?.host!=='codex'||peer.owner!=='nxbridge'||peer.kind==='subagent')continue;
      const key=JSON.stringify([peer.id,peer.sessionId]);
      const ok=this.store.faults.sync('codex_refresh_due:'+id,()=>{
        const endpoint=this.hooks.endpoint(peer),home=endpoint?.configHome??this.config.codexHome;
        if(!endpoint||!home)return;
        if(!this.stale(peer,endpoint,home,this.hooks.evidence(peer,false))){
          if(!recordsComplete)return;
          const route=JSON.stringify(codexRuntimeRoute(endpoint)),attempt=this.attempts.get(route);
          if(attempt&&!attempt.held&&!this.inspections.has(id)&&this.activeRequest?.attempt!==attempt){
            this.attempts.delete(route);this.readinessRetries.delete(route);cleaned=true;
          }
          return;
        }
        live.add(key);
        const previous=this.due.get(key);
        const scanning=this.hooks.wakeHistory?.(peer)==='scanning'&&
          this.refreshState(peer,endpoint,this.refreshAttempt(peer,endpoint),home,outdated??=this.serviceOutdated()).wait==='history_scan';

        if(scanning!==(previous?.phase==='scanning')){
          this.due.set(key,{at:Date.now(),phase:scanning?'scanning':'resumed'});changed=true;
        }else if(!previous?.phase){
          const at=this.markedSince(peer,endpoint,home);
          if(!previous||at!==undefined&&at<previous.at){this.due.set(key,{at:at??Date.now()});changed=true;}
        }
      });
      if(!ok)live.add(key);
    }
    if(recordsComplete)for(const key of this.due.keys())if(!live.has(key)){this.due.delete(key);changed=true;}
    if(cleaned)this.saveAttempts();
    if(changed)this.store.setSetting('codexRefreshSince',Array.from(this.due,([key,{at,phase}])=>phase?[key,at,phase]:[key,at]));
  }
  private saveAttempts(settled?:ReadonlyMap<string,Attempt>):void{
    const entries=[...this.attempts].filter(([key])=>!settled?.has(key));
    const quarantined=entries.some(([,attempt])=>attempt.quarantined);
    if(!quarantined){this.invalidAttemptsFile=undefined;this.invalidAttemptsKey=undefined;}
    const payload=()=>({version:1,entries,...(this.invalidAttemptsFile?{invalidFile:this.invalidAttemptsFile}:{}),...(this.invalidAttemptsKey?{invalidKey:this.invalidAttemptsKey}:{})});
    if(this.attemptsUnavailable){
      try{
        const diagnosticKey=attemptsKey+'.invalid:'+randomUUID();
        this.store.transaction(()=>{this.store.preserveSetting(attemptsKey,diagnosticKey);if(quarantined){this.invalidAttemptsFile=path.join(this.home,'nxbridge.db');this.invalidAttemptsKey=diagnosticKey;}this.store.setSetting(attemptsKey,payload());});
        this.attemptsUnavailable=false;this.archiveError=undefined;
      }catch(error){this.invalidAttemptsFile=path.join(this.home,'nxbridge.db');this.invalidAttemptsKey=undefined;this.archiveError=describeError(error);}
      return;
    }
    this.store.setSetting(attemptsKey,payload());
  }
  private boundRequestBroker(attempt:Attempt,request:ReturnType<Store['restartRequest']>):RequestBroker|undefined{
    if(request?.type!=='codex.restart.requested'||!request.hooksRefresh||request.peerId!==attempt.peerId||request.sessionId!==attempt.sessionId||!isDeepStrictEqual(request.expectedRuntime,attempt.source))return;
    return parseRequestBroker({pid:request.brokerPid,startedAt:request.brokerGeneration});
  }
  private observation(){
    const epoch=this.hooks.epoch?.();
    return()=>!this.hooks.paused()&&this.hooks.epoch?.()===epoch;
  }
  private async resolveInterruptedPrechecks(current:()=>boolean):Promise<void>{
    for(const [key,attempt]of this.attempts){
      if(!current())return;
      if(!attempt.held||!attempt.requestId||attempt.phase==='stopping'||attempt.quarantined||this.hooks.inFlight(attempt.requestId)||this.activeRequest?.attempt===attempt)continue;
      const request=this.store.restartRequest(attempt.requestId),peer=this.store.getPeer(attempt.peerId);
      if(!peer||peer.owner!=='nxbridge'||peer.sessionId!==attempt.sessionId)continue;
      const broker=request?this.boundRequestBroker(attempt,request):attempt.requestBroker;if(!broker)continue;
      try{

        if(!isDeepStrictEqual(attempt.requestBroker,broker)){attempt.requestBroker=broker;this.saveAttempts();}
        if(await ownedProcessState(broker)!=='dead'
          ||!await intactCodexRestartSource(this.home,peer.id,attempt.sessionId,attempt.source))continue;
        if(!current())return;
        if(!this.hooks.enabled(peer.id)||this.hooks.blocked?.(peer.id)||!codexRuntimeEndpoint(this.hooks.endpoint(peer),attempt.source,'route'))continue;
        const currentRequest=this.store.restartRequest(attempt.requestId);
        if(this.attempts.get(key)!==attempt||this.hooks.inFlight(attempt.requestId)||currentRequest&&!isDeepStrictEqual(this.boundRequestBroker(attempt,currentRequest),broker)
          ||this.store.getPeer(peer.id)?.sessionId!==attempt.sessionId||this.store.getPeer(peer.id)?.owner!=='nxbridge')continue;
        const error={code:'hooks_precheck_interrupted',message:'上次重启前的检查没做完就中断了，后台 Codex 没有被停止；会重新检查后再决定。',restartPhase:'before_stop' as const};
        this.store.event('codex.restart.result',{requestId:attempt.requestId,error});
        attempt.held=false;attempt.phase='preflight';attempt.blocked=true;attempt.error=error.message;attempt.code=error.code;this.saveAttempts();
      }catch(error){
        if(!current())return;
        const message=describeError(error);if(attempt.error!==message){
          attempt.error=message;
          attempt.code=error instanceof BridgeError&&error.code==='restart_profile_unverified'?error.code:'hooks_precheck_unverified';
          this.saveAttempts();
        }
      }
    }
  }

  deliveryFailed(requestId:string|undefined,before:RefreshRisk[]|undefined,code?:string,recheck=code==='history_read_unverified'):void{
    const active=this.activeRequest;
    if(!before||!active||active.id!==requestId||active.accepted||active.attempt.phase!=='committing'||!active.eligible())return;
    const attempt=active.attempt,peer=this.store.peer(attempt.peerId),endpoint=this.hooks.endpoint(peer);
    if(this.hooks.wakeHistory?.(peer)==='scanning')return;
    if(!endpoint)return;
    const evidence=this.evidence(peer,endpoint,attempt);
    if(!evidence||!isDeepStrictEqual(before,evidence.risks))return;
    attempt.failedProof=evidence.digest;
    attempt.recheckProof=recheck;
    attempt.code=code;
    this.store.event('codex.hooks.unconfirmed',{peerId:peer.id,requestId,...evidence.counts});
  }
  private evidence(peer:Peer,endpoint:Endpoint,attempt:Attempt){
    const risks=this.hooks.risk?.(peer,endpoint),member=this.store.cooperationFor(peer.id);
    if(!risks||!member)return;
    const trust=this.trust.snapshot(attempt.configHome,peer.cwd);
    if(trust.trust!=='trusted')return;
    const version=this.version(peer,endpoint,attempt.configHome);
    const digest=createHash('sha256').update(JSON.stringify([peer.id,peer.sessionId,codexRuntimeRoute(endpoint),endpoint.bindingEpoch,
      member,version.buildId,version.markers.sort(),trust.revision,risks])).digest('hex');
    const counts={messages:risks.reduce((n,r)=>n+r.copies.length,0),continuation:risks.some(r=>!!r.direct?.continuation),wake:risks.some(r=>r.wakes.length>0)};
    return{digest,risks,counts,member,revision:trust.revision};
  }
  private proofAttempt(attempt:Attempt|undefined){
    const active=this.activeRequest;

    return active&&active.attempt===attempt&&active.rechecking&&attempt.phase!=='stopping'&&active.current()?active.rechecking:attempt;
  }
  private offer(peer:Peer,endpoint:Endpoint,attempt:Attempt,show:boolean){
    if(!attempt.failedProof||attempt.held||!attempt.blocked||!attempt.requestId||attempt.peerId!==peer.id||attempt.sessionId!==peer.sessionId||
      !this.hooks.enabled(peer.id)||this.targetWait(peer,endpoint)||this.hooks.wakeHistory?.(peer)==='scanning'||
      !this.hooks.autoRefresh()||this.hooks.paused()||this.maintenanceExhausted(attempt)||!this.stale(peer,endpoint,attempt.configHome))return;
    const evidence=this.evidence(peer,endpoint,attempt);
    if(!evidence||attempt.failedProof!==evidence.digest)return;

    const token=createHash('sha256').update(JSON.stringify([this.instance,this.hooks.epoch?.(),attempt.proofRequestId??attempt.requestId,evidence.digest])).digest('hex').slice(0,24);
    if(show)this.shown.set(attempt,token);
    return{...evidence,token};
  }
  staleConsent(peerId:string):BridgeError{
    const row=this.runtimeIssues([peerId],true)[0];
    return new BridgeError('refresh_consent_changed',row?.unconfirmed?'情况已经变了，这次没有重启。'+row.message:'这条命令已经失效：现在没有需要你确认的操作。');
  }

  consent(peerId:string,token:string,requestId?:string){
    const peer=this.store.getPeer(peerId),endpoint=peer&&this.hooks.endpoint(peer);
    if(!peer||peer.host!=='codex'||peer.owner!=='nxbridge'||!endpoint||!this.automaticTarget(peer,endpoint))
      throw this.staleConsent(peerId);
    const key=JSON.stringify(codexRuntimeRoute(endpoint)),previous=this.proofAttempt(this.attempts.get(key));
    const evidence=previous&&this.offer(peer,endpoint,previous,false);
    if(!previous||!evidence||token!==evidence.token||this.shown.get(previous)!==token)throw this.staleConsent(peerId);
    this.guard(peer,endpoint);
    const target={peer_id:peer.id,session_id:peer.sessionId!,pair_id:evidence.member.id,expected_membership_id:evidence.member.membershipId??undefined,
      expected_runtime:previous.source,preserve_pause:true as const,hooks_refresh:true as const,accept_unconfirmed:token};
    if(!requestId)return target;
    if(this.activeRuntime)throw new BridgeError('restart_in_progress','正在更新后台插件，请等本次更新结束。');
    const current=this.observation(),observed=this.hooks.observeTarget?.(peer.id);
    const attempt:Attempt={...previous,held:false,blocked:false,phase:'preflight',submitted:false,requestId,requestBroker:undefined,failedProof:undefined,code:undefined,error:undefined,
      readiness:JSON.stringify([this.hooks.progress(peer,endpoint),evidence.revision]),...this.processScope(peer,endpoint,evidence.revision)};
    this.attempts.set(key,attempt);
    this.activeRuntime=endpoint.runtimeId;
    this.activeRequest={id:requestId,attempt,current,accepted:{member:evidence.member,risks:evidence.risks},eligible:()=>{
      if(!current()||observed&&!observed()||this.attempts.get(key)!==attempt||!this.hooks.enabled(peer.id))return false;
      const now=this.store.peer(peer.id),route=this.hooks.endpoint(now);
      return !!route&&!this.targetWait(now,route)&&this.evidence(now,route,attempt)?.digest===evidence.digest;
    }};
    return target;
  }
  finishConsent(requestId:string,failure?:unknown):void{
    const active=this.activeRequest;
    if(!active?.accepted||active.id!==requestId)return;
    this.activeRuntime=undefined;this.activeRequest=undefined;
    const {attempt}=active,key=JSON.stringify(attempt.source);
    if(!active.current()||this.attempts.get(key)!==attempt)return;

    if(attempt.phase!=='stopping'&&(attempt.phase!=='committing'||(failure as {restartPhase?:string})?.restartPhase==='before_stop')){
      attempt.held=false;attempt.phase='preflight';attempt.blocked=true;
      attempt.code=failure instanceof BridgeError?failure.code:'refresh_consent_changed';
      attempt.error=describeError(failure);attempt.progress='';delete attempt.retryProgress;
      attempt.blocker=restartBlocker(failure);
      if(attempt.blocker)this.readinessRetries.delete(key);
      const nativeWork=parseCodexNativeWorkBlocker((failure as {nativeWorkBlocker?:unknown})?.nativeWorkBlocker);
      if(nativeWork)this.setWork(attempt,nativeWork);
    }else attempt.pausedByFailure=this.store.getPeer(attempt.peerId)?.pauseReason==='restart_incomplete';
    this.saveAttempts();
  }
  private settleConsent(attempt:Attempt,peer:Peer):void{
    if(!attempt.accepted||!attempt.requestId||attempt.phase!=='stopping')return;
    const {member,risks}=attempt.accepted,current=this.store.membershipMatches(peer.id,member);
    if(current)this.hooks.retire?.(risks,attempt.requestId);
    this.store.event('codex.hooks.consent_settled',{requestId:attempt.requestId,peerId:peer.id,current});
  }

  checkRequest(requestId:string|undefined,target?:{peer_id?:string;session_id?:string;expected_runtime?:CodexRuntimeRoute;preserve_pause?:boolean}):void{
    const active=this.activeRequest;
    if(!active||!requestId||active.id!==requestId||this.hooks.paused()||!active.eligible()||
      target&&(target.peer_id!==active.attempt.peerId||target.session_id!==active.attempt.sessionId||!target.preserve_pause||!isDeepStrictEqual(target.expected_runtime,active.attempt.source)))
      throw Object.assign(new BridgeError('handoff_retry','自动重启的预约、目标或交接代次已经改变，未停止原会话。'),{restartPhase:'before_stop'});
  }
  requested(requestId:string):void{
    for(const attempt of this.attempts.values())if(attempt.requestId===requestId&&!attempt.submitted){attempt.submitted=true;attempt.requestBroker=this.boundRequestBroker(attempt,this.store.restartRequest(requestId));this.saveAttempts();return;}
  }
  waitingForWake(endpoint:Endpoint,key:string):boolean{
    const attempt=this.attempts.get(JSON.stringify(codexRuntimeRoute(endpoint)));
    return attempt?.code==='wake_turn_unverified'&&attempt.wakeKey===key;
  }
  committing(requestId:string):void{
    const attempt=[...this.attempts.values()].find(value=>value.requestId===requestId);if(!attempt)return;
    attempt.held=true;attempt.phase='committing';this.saveAttempts();
  }
  stopping(requestId:string):void{
    const attempt=[...this.attempts.values()].find(value=>value.requestId===requestId);if(!attempt)return;
    attempt.held=true;attempt.phase='stopping';
    if(this.activeRequest?.id===requestId&&this.activeRequest.accepted){
      attempt.accepted=this.activeRequest.accepted;
      this.store.event('codex.hooks.consent_accepted',{peerId:attempt.peerId,requestId});
    }
    this.saveAttempts();this.hooks.changed(this.store.peer(attempt.peerId));
  }
  private workIdentity(work:CodexNativeWorkBlocker):string{
    return JSON.stringify([work.kind,work.threadId,'processId'in work?work.processId:undefined,'itemId'in work?work.itemId:undefined]);
  }
  private workBlocked(work:CodexNativeWorkBlocker|undefined):boolean{return!work||work.kind!=='active'&&work.kind!=='queue';}
  private stableProgress(peer:Peer,endpoint:Endpoint,trustRevision:unknown):string{return JSON.stringify([this.hooks.workProgress?.(peer,endpoint),trustRevision]);}
  private processScope(peer:Peer,endpoint:Endpoint,trustRevision:unknown){
    const processTurns:ProcessTurns={};
    const workProgress=JSON.stringify([this.hooks.workProgress?.(peer,endpoint,processTurns),trustRevision]);
    return{workProgress,processTurns};
  }
  private sameProcessScope(attempt:Attempt,scope:ReturnType<CodexHooks['processScope']>):boolean{

    if(attempt.workProgress===undefined||!attempt.processTurns){
      Object.assign(attempt,scope);this.saveAttempts();return true;
    }
    if(attempt.workProgress!==scope.workProgress)return false;

    let learned=false;
    for(const [id,turn] of Object.entries(scope.processTurns)){
      const prior=attempt.processTurns[id];
      const different=(value?:string)=>value&&value!==prior?.started&&value!==prior?.observed;
      if(different(turn.started)||prior&&different(turn.observed))return false;
      if(!prior){attempt.processTurns[id]=turn;learned=true;}
    }
    if(learned)this.saveAttempts();
    return true;
  }
  private maintenanceExhausted(attempt?:Attempt):boolean{return(attempt?.maintenanceResumeFailures??0)>=3;}
  private recordMaintenanceFailure(attempt:Attempt,error:unknown):boolean{
    const result=error as {restartPhase?:unknown;restartMaintenanceResumeSubmitted?:unknown;code?:string;nativeWorkBlocker?:CodexNativeWorkBlocker;restartBlocker?:unknown}|null|undefined;
    if(result?.restartPhase!=='before_stop'||result.restartMaintenanceResumeSubmitted!==true||!attempt.requestId||attempt.maintenanceResumeFailureRequestId===attempt.requestId)return false;

    const work=result.nativeWorkBlocker;
    const waiting=attempt.failedProof&&result.code==='history_read_unverified'||(work?work.kind==='active'||work.kind==='queue'||'verdict'in work&&work.verdict==='verified_live':
      result.restartBlocker&&result.code==='runtime_workload_active'||['session_busy','subagent_active','delivery_unsettled','wake_turn_unverified','handoff_retry'].includes(result.code??''));
    if(waiting)return false;
    attempt.maintenanceResumeFailures=(attempt.maintenanceResumeFailures??0)+1;attempt.maintenanceResumeFailureRequestId=attempt.requestId;
    return true;
  }
  private failureIdentity(attempt:Attempt|undefined):string|undefined{
    return attempt?.error?JSON.stringify([attempt.code,attempt.nativeWork&&this.workIdentity(attempt.nativeWork),...(attempt.retryProgress===undefined?[attempt.blocker?.pid,attempt.blocker?.procStart]:[])]):undefined;
  }
  private setWork(attempt:Attempt,work:CodexNativeWorkBlocker,previous:Attempt|undefined=attempt):void{
    const since=previous?.nativeWork&&this.workIdentity(previous.nativeWork)===this.workIdentity(work)?previous.nativeWorkAt??Date.now():Date.now();
    attempt.nativeWork=work;
    attempt.nativeWorkAt=since;
  }
  private workBlocker(attempt:Attempt|undefined):HookRefreshWorkBlocker|undefined{
    const work=attempt?.nativeWork;if(!work||!attempt?.nativeWorkAt)return;
    const child=this.store.peers().find(peer=>peer.host==='codex'&&peer.sessionId===work.threadId&&peer.kind==='subagent');
    return{kind:work.kind,thread_id:work.threadId,first_observed_at:attempt.nativeWorkAt,verdict:'unverified',
      ...(child?{child_peer:child.id,child_name:work.childName??child.name}:work.childName?{child_name:work.childName}:{}),
      ...('processId'in work&&work.processId?{process_id:work.processId}:{}),...('itemId'in work&&work.itemId?{item_id:work.itemId}:{}),
      ...('commandName'in work&&work.commandName?{command_name:work.commandName}:{}),...('count'in work&&work.count?{count:{...work.count,scope:'thread' as const}}:{}),
    };
  }

  verified(peer:Peer,runtimeId:string,profileMatched=true,sourceId?:string):void{
    if(!profileMatched)return;
    const settled=new Map<string,Attempt>();
    for(const [key,attempt]of this.attempts){
      if(!attempt.held||attempt.peerId!==peer.id||attempt.sessionId!==peer.sessionId||!attempt.accepted&&attempt.requestId&&this.hooks.inFlight(attempt.requestId)||attempt.source.runtimeId===runtimeId&&!attempt.quarantined)continue;
      if(attempt.accepted&&(!sourceId||attempt.source.runtimeId!==sourceId))continue;
      const current=this.store.peer(peer.id);
      if(current.state==='paused'&&attempt.pausedBefore!==true){
        if(!attempt.pausedByFailure||attempt.pausedBefore!==false||current.pauseReason!=='restart_incomplete')continue;
        this.store.updatePeer(peer.id,{state:'ready',pauseReason:undefined});
      }
      this.settleConsent(attempt,peer);
      if(attempt.requestId)this.store.event('codex.hooks.verified',{requestId:attempt.requestId,peerId:peer.id,sessionId:peer.sessionId,runtimeId});
      settled.set(key,attempt);
    }
    if(!settled.size)return;

    this.saveAttempts(settled);
    this.store.afterCommit('codex_hooks_verified',()=>{
      for(const [key,attempt] of settled)if(this.attempts.get(key)===attempt){
        this.attempts.delete(key);this.readinessRetries.delete(key);
      }
      this.hooks.changed(this.store.peer(peer.id));
    });
  }

  completed(peer:Peer,requestId?:string):void{
    let changed=false;
    for(const [key,attempt] of this.attempts)if(attempt.peerId===peer.id&&attempt.sessionId===peer.sessionId){
      if(attempt.accepted&&attempt.requestId!==requestId)continue;
      this.settleConsent(attempt,peer);
      if(attempt.held&&attempt.requestId)this.store.event('codex.hooks.verified',{requestId:attempt.requestId,peerId:peer.id,sessionId:peer.sessionId});this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;}
    if(changed)this.saveAttempts();
  }
  guardEnvironment(peer:Peer,endpoint:Endpoint):string{
    if(this.hooks.paused()||this.hooks.blocked?.(peer.id))throw new BridgeError('handoff_retry','协调器正在交接，未自动停止原会话；接班完成后继续。');
    if(this.serviceOutdated()){
      const pending=this.hooks.pendingUpgrade?.();
      if(pending)throw new BridgeError('handoff_retry',pending.notice?.zh??hookRefreshIssueMessage({state:'service_upgrading'},true));
      throw new BridgeError('service_outdated','新版入口已安装，但协调器尚未接班，未自动停止原会话；请运行 nxbridge update。');
    }
    if(this.recordErrors.length||this.attemptsUnavailable)throw new BridgeError('hooks_refresh_unavailable','自动刷新记录无法读取，已保留诊断记录，未自动停止原会话。');
    if(codexHookInstallPending(this.home))throw new BridgeError('setup_pending','插件和运行入口还在安装，未自动停止原会话；安装完成后会继续。');
    const configHome=endpoint.configHome??this.config.codexHome;
    if(!configHome)throw new BridgeError('runtime_unverified','无法核验原会话的配置目录，未自动停止。');
    return configHome;
  }
  guard(peer:Peer,endpoint:Endpoint):void{
    const configHome=this.guardEnvironment(peer,endpoint);
    if(this.hooks.identityPending?.(peer))throw new BridgeError('session_changed','后台连接身份正在核验，未停止原会话。');
    if(!this.stale(peer,endpoint,configHome))throw new BridgeError('hooks_refresh_changed','原 Codex 代次已没有待刷新的插件或 hook 故障，未停止它。');
  }
  private refreshMatches(record:CodexHookRefreshRecord,peer:Peer,endpoint:CodexRuntimeRoute,configHome:string):boolean{
    return record.value.runtimes.some(runtime=>
      runtime.id===endpoint.runtimeId&&runtime.endpoint===endpoint.address&&(!runtime.peerId||runtime.peerId===peer.id)&&(!runtime.sessionId||runtime.sessionId===peer.sessionId)&&
      (!runtime.pid||runtime.pid===endpoint.pid&&runtime.procStart===endpoint.procStart))&&
      (record.value.configHome===configHome||sameDirectory(record.value.configHome,configHome));
  }
  private marked(peer:Peer,endpoint:Endpoint,configHome:string):boolean{
    return !!endpoint.runtimeId&&!!this.refreshByRuntime.get(endpoint.runtimeId)?.some(record=>this.refreshMatches(record,peer,endpoint,configHome));
  }
  private version(peer:Peer,endpoint:Endpoint,configHome:string){
    const markers=(this.refreshByRuntime.get(endpoint.runtimeId??'')??[]).filter(record=>this.refreshMatches(record,peer,endpoint,configHome)).map(record=>record.value.id);
    return{buildId:this.hooks.servingBuildId(),markers};
  }
  private markedSince(peer:Peer,endpoint:Endpoint,configHome:string):number|undefined{
    let oldest:number|undefined;
    if(!endpoint.runtimeId)return;
    for(const record of this.refreshByRuntime.get(endpoint.runtimeId)??[]){
      if(!this.refreshMatches(record,peer,endpoint,configHome))continue;
      const at=record.value.createdAt;

      if(at===undefined||!Number.isFinite(at))return;
      oldest=oldest===undefined?at:Math.min(oldest,at);
    }
    return oldest;
  }
  idleHintGeneration(peer:Peer,subscribed:(endpoint:Endpoint)=>boolean):string|undefined{
    if(peer.kind!=='root'||peer.state!=='busy'||this.deliveryHold(peer.id)||this.recordErrors.length||this.attemptsUnavailable)return;
    const target=this.automaticTarget(peer,this.hooks.endpoint(peer));
    if(!target||!subscribed(target.endpoint)||this.withConfigObservation(trust=>trust.current(target.configHome,peer.cwd))!=='trusted')return;
    const {runtimeId,pid,procStart}=target.endpoint;
    return JSON.stringify([runtimeId,pid,procStart]);
  }
  private refreshAttempt(peer:Peer,endpoint?:Endpoint){
    const prior=endpoint?this.attempts.get(JSON.stringify(codexRuntimeRoute(endpoint))):undefined;
    return [...this.attempts.values()].find(value=>value.peerId===peer.id&&value.sessionId===peer.sessionId&&value.held)
      ??(prior?.peerId===peer.id&&prior.sessionId===peer.sessionId?prior:undefined);
  }

  private refreshState(peer:Peer,endpoint:Endpoint|undefined,attempt:Attempt|undefined,configHome:string,outdated:boolean){
    const damaged=!!peer.sessionId&&codexRestartHold(this.home,peer.id,peer.sessionId)==='restart_profile_unverified';
    const restartIncomplete=peer.pauseReason==='restart_incomplete',exhausted=!damaged&&!restartIncomplete&&!attempt?.held&&this.maintenanceExhausted(attempt);
    const automatic=this.hooks.autoRefresh(),route=automaticRoute(endpoint),state:HookRefreshState=restartIncomplete||exhausted?'held':attempt?.held?(this.activeRuntime===attempt.source.runtimeId?(attempt.phase==='committing'?'waiting_idle':'restarting'):'held'):!automatic?'bootstrap_required':outdated?'service_outdated':route&&attempt?.blocked?'blocked':'waiting_idle';
    const wait=damaged?'profile' as const:state==='waiting_idle'||state==='blocked'?this.waitReason(peer,endpoint,attempt,configHome):undefined;
    return{damaged,restartIncomplete,exhausted,route,state,wait};
  }
  runtimeIssues(ids?:readonly string[],human=false,waitingFor?:()=>string|undefined){
    const peers=ids?[...new Set(ids)].flatMap(id=>{const peer=this.store.getPeer(id);return peer?[peer]:[];}):this.store.peers();
    const owned=peers.filter(peer=>peer.host==='codex'&&peer.owner==='nxbridge');
    if(!owned.length)return[];
    let outdated:boolean|undefined,upgrade:ReturnType<NonNullable<typeof this.hooks.pendingUpgrade>>;
    const row=(peer:Peer)=>{
      const endpoint=this.hooks.endpoint(peer),attempt=this.refreshAttempt(peer,endpoint),configHome=attempt?.configHome??endpoint?.configHome??this.config.codexHome;
      const scope=this.store.cooperationFor(peer.id);
      if(!attempt?.held&&!scope)return[];
      if(!configHome||!attempt?.held&&(!endpoint||!this.stale(peer,endpoint,configHome,this.hooks.evidence(peer,false))))return[];

      if(outdated===undefined){
        outdated=this.serviceOutdated();
        if(outdated)upgrade=this.hooks.pendingUpgrade?.();
      }

      const {damaged,restartIncomplete,exhausted,route,state,wait}=this.refreshState(peer,endpoint,attempt,configHome,outdated);
      if(!attempt?.held&&!restartIncomplete&&!exhausted&&this.withConfigObservation(trust=>trust.current(configHome,peer.cwd))==='required')return[];
      const base={scope:'runtime' as const,code:'hooks_refresh_pending',peerId:peer.id,owner:'nxbridge' as const,config_home:configHome};
      const workBlocker=this.workBlocker(attempt);
      const clock=this.due.get(JSON.stringify([peer.id,peer.sessionId]));
      const scanning=wait==='history_scan';
      const saved=this.store.setting<ManagedIncident>(managedRecoveryKey(peer.id)),incident=saved&&saved.sessionId===peer.sessionId&&
        currentRecoveryScope(saved,scope)&&!['ready','closed'].includes(saved.state)?saved:undefined;
      const failure=restartIncomplete?'restart_incomplete':incident?.preconditionCode??hostingRecord(this.store,peer)?.verificationError?.code??attempt?.code;
      const coldExhausted=state==='held'&&!route&&managedRuntimes(this.home).some(({value})=>value.peerId===peer.id&&value.sessionId===peer.sessionId&&value.state!=='failed'
        &&value.coldResumeUnconfirmed?.sessionId===peer.sessionId&&value.coldResumeUnconfirmed.pid===value.pid&&value.coldResumeUnconfirmed.procStart===value.procStart&&value.coldResumeUnconfirmed.attempts===2);
      const exitOnly=damaged||state==='held'&&!exhausted&&(coldExhausted||incident?.state==='unknown'||deterministicEntryFailure(failure)||retryableRestartConfigFailure(failure)||['owned_profile_unverified','restart_profile_unverified','restart_profile_changed','profile_verification_failed','original_home_changed','restart_config_probe_unsupported'].includes(failure??''));
      const exit=exitOnly?recoveryExitFor(this.store,peer.id):undefined;
      const command=exitOnly||!scope?undefined:state==='bootstrap_required'?'nxbridge bootstrap':state==='service_outdated'?'nxbridge update':state==='held'?(route?'nxbridge restart codex --member ':'nxbridge open codex --member ')+peer.id:state==='blocked'&&!workBlocker&&!attempt?.blocker&&manualRetryCodes.has(attempt?.code??'')?'nxbridge restart codex --member '+peer.id:undefined;
      const reason=damaged||restartIncomplete?undefined:attempt?.error;
      const errorCode=damaged?'restart_profile_unverified':restartIncomplete?'restart_incomplete':exhausted?'hooks_refresh_retry_limit':attempt?.code;
      const upgrading=state==='service_outdated'?upgrade:undefined;
      const name=upgrading?waitingFor?.():undefined;
      const since=upgrading?.createdAt??(scanning!==(clock?.phase==='scanning')?Date.now():clock?.at)??attempt?.startedAt??(endpoint?this.markedSince(peer,endpoint,configHome):undefined);
      const proof=this.proofAttempt(attempt);
      const offer=proof?.failedProof&&endpoint&&!upgrading&&(wait==='delivery'||wait==='wake'||wait==='checking'||!wait)&&
        since!==undefined&&Date.now()-since>=300_000?this.offer(peer,endpoint,proof,true):undefined;
      const fact={...(offer?{unconfirmed:{token:offer.token,...offer.counts},peerId:peer.id}:{}),state:upgrading?'service_upgrading' as const:scanning?'waiting_idle' as const:state,...(wait?{refresh_wait:wait,peerId:peer.id}:{}),...(name?{waiting_for:name}:{}),
        ...(upgrading?.notice?{upgrade_notice:upgrading.notice}:{}),
        ...(!upgrading&&!scanning?{...(command?{retry_command:command}:{}),...(exit?{exit_command:exit.command,exit_scope:exit.kind}:{}),
          ...(workBlocker?{work_blocker:workBlocker}:{}),...(attempt?.held&&attempt.requestId?{request_id:attempt.requestId}:{}),
          ...(attempt?.quarantined?{quarantined:true as const}:{}),
          ...(attempt?.blocker?{blocker:{pid:attempt.blocker.pid,...(attempt.blocker.image?{image:attempt.blocker.image}:{})}}:{}),
          ...(reason?{error:reason}:{}),...(errorCode?{error_code:errorCode}:{}),
          ...(exhausted?{human_message:hookRefreshRetryLimitMessage(command??'',true)}:{}),
          ...(attempt?.maintenanceResumeFailures?{maintenance_attempts:attempt.maintenanceResumeFailures}:{})}:{})};
      return[{...base,...fact,...(since!==undefined?{since}:{}),message:hookRefreshIssueMessage(fact,human)}];
    };
    return owned.flatMap(peer=>{

      try{return row(peer);}
      catch{
        const fact={state:'waiting_idle' as const,refresh_wait:'fault' as const,peerId:peer.id};
        return[{...fact,scope:'runtime' as const,code:'hooks_refresh_pending',owner:'nxbridge' as const,
          config_home:this.config.codexHome??codexHome(),since:this.due.get(JSON.stringify([peer.id,peer.sessionId]))?.at,
          message:hookRefreshIssueMessage(fact,human)}] as ReturnType<typeof row>;
      }
    });
  }
  deliveryHold(id:string):'restart_in_progress'|'restart_incomplete'|undefined{
    const peer=this.store.getPeer(id);if(!peer)return;
    return this.restartHold(peer);
  }
  private restartHold(peer:Peer,carrier?:Endpoint):'restart_in_progress'|'restart_incomplete'|undefined{
    const attempt=[...this.attempts.values()].find(value=>value.peerId===peer.id&&value.sessionId===peer.sessionId&&value.held);
    if(attempt&&verifiedCodexUserRoute(this.store,peer,carrier))return;
    if(attempt)return this.activeRuntime===attempt.source.runtimeId?'restart_in_progress':'restart_incomplete';
  }
  private waitReason(peer:Peer,endpoint:Endpoint|undefined,attempt:Attempt|undefined,home:string):RefreshWait|undefined{
    if(this.inspectionFailed.has(peer.id))return'fault';
    const gate=this.targetWait(peer,endpoint);
    if((!gate||gate==='busy')&&this.hooks.wakeHistory?.(peer)==='scanning')return'history_scan';
    if(gate)return gate;
    if(this.withConfigObservation(trust=>trust.current(home,peer.cwd))==='unknown'||attempt?.code==='hooks_unverified'){
      if(codexPluginDisabled(home))return'disabled';
      if(!existsSync(path.join(home,'plugins','cache','nxbridge-local','nxbridge')))return'cache_missing';
      const check=this.trust.unresolved(home,peer.cwd);
      return check==='pending'?'trust_pending':check==='timeout'?'trust_timeout':'unknown';
    }
    if(attempt?.nativeWork?.kind==='queue')return'queue';
    if(attempt?.nativeWork?.kind==='active')return'busy';
    if(attempt?.blocker||attempt?.nativeWork)return;
    if(attempt?.failedProof||attempt?.code==='delivery_unsettled'||attempt?.code==='wake_turn_unverified'){
      try{return this.hooks.deliveryWait?.(peer);}catch{return'fault';}
    }
    if(!attempt?.error)return'checking';
  }
  private targetWait(peer:Peer,endpoint:Endpoint|undefined):RefreshWait|undefined{
    if(this.hooks.identityPending?.(peer))return'connection';
    if(this.hooks.takingOver?.(peer.id)||endpoint?.processKind==='foreground'||endpoint?.nativeSession?.interactive||
      this.store.activeEndpoints(peer.id).some(value=>value.mode==='embedded'))return'window';
    if(this.hooks.blocked?.(peer.id))return'handoff';
    if(!automaticRoute(endpoint)||endpoint.pendingContext||this.store.bindings.current(peer.id)?.transitioning)return'connection';
    if(!codexOpenRestartEligible(peer))return peer.state==='busy'?'busy':peer.state==='paused'?'paused':peer.state==='needsHuman'?'human':'connection';
  }
  private automaticTarget(peer:Peer,endpoint:Endpoint|undefined){
    const configHome=endpoint?.configHome??this.config.codexHome,membership=this.store.cooperationFor(peer.id);
    if(peer.owner!=='nxbridge'||peer.host!=='codex'||!this.hooks.enabled(peer.id)||this.hooks.blocked?.(peer.id)||!membership||
      !automaticRoute(endpoint)||!configHome||
      this.store.activeEndpoints(peer.id).some(value=>value.mode==='embedded'))return;
    return{endpoint,configHome,membership};
  }


  formationRuleHold(peer:Peer,queued=false,carrier?:Endpoint,readOnly=false):{code:string;automatic?:true;restart?:true}{
    const hold=this.restartHold(peer,carrier);
    if(hold)return hold==='restart_in_progress'?{code:'waiting_rules',automatic:true,restart:true}:{code:'rules_restart_incomplete'};
    const refreshTarget=this.automaticTarget(peer,this.hooks.endpoint(peer)),carrierHome=carrier?.configHome??this.config.codexHome;
    const target=carrier&&carrierHome?{endpoint:carrier,configHome:carrierHome}:refreshTarget;
    if(!target)return{code:'rules_session_unverified'};
    if(this.serviceOutdated()||this.recordErrors.length||this.attemptsUnavailable||codexHookInstallPending(this.home))
      return{code:'rules_refresh_unavailable'};
    const trust=this.trust.snapshot(target.configHome,peer.cwd),route=JSON.stringify(codexRuntimeRoute(target.endpoint)),prior=this.attempts.get(route);
    if(trust.trust==='required')return{code:'rules_hook_trust_required'};
    if(queued){
      const key=JSON.stringify([path.resolve(target.configHome),path.resolve(peer.cwd)]);
      const initial=!this.refreshCompleted&&!this.observed.has(key)&&existsSync(path.join(target.configHome,'plugins','cache','nxbridge-local','nxbridge'));
      const checking=!!this.checking&&!!trust.revision&&trust.checkedAt===undefined;

      if(initial||checking){
        const now=this.now(),observedAt=this.refreshStartedAt??this.formationObservedAt;
        if(readOnly&&observedAt===undefined)return{code:'rules_session_unverified'};
        const startedAt=observedAt??(this.formationObservedAt=now);
        if(now-startedAt<30_000)return{code:'waiting_rules',automatic:true};
      }
    }
    if(trust.trust!=='trusted')return{code:'rules_session_unverified'};
    const evidence=this.hooks.evidence(peer,!readOnly),stale=this.stale(peer,target.endpoint,target.configHome,evidence);
    if(carrier===target.endpoint&&!stale&&!evidence.hookError)return{code:'waiting_rules',automatic:true};
    if(!refreshTarget||!stale||!codexRuntimeEndpoint(refreshTarget.endpoint,target.endpoint,'route'))return{code:'rules_session_unverified'};
    if(!this.hooks.autoRefresh())return{code:'rules_refresh_unavailable'};

    if(readOnly&&this.maintenanceExhausted(prior))return{code:'rules_refresh_unavailable'};
    const work=prior?.nativeWork;
    const nativeWork=work?.kind==='active'||work?.kind==='queue'||!!work&&'verdict'in work&&work.verdict==='verified_live';
    const retry=this.readinessRetries.get(route),checkingTimeout=prior?.code==='timeout'&&!!retry&&this.now()<retry.resetAt;
    if(prior?.blocked&&!prior.blocker&&!nativeWork&&!checkingTimeout)
      return{code:'rules_refresh_unavailable'};
    if(!codexOpenRestartEligible(peer)&&!(peer.state==='busy'&&(nativeWork||this.hooks.nativeActive?.(peer,target.endpoint))))
      return{code:'rules_session_unverified'};
    return{code:'waiting_rules',automatic:true,restart:true};
  }
  private stale(peer:Peer,endpoint:Endpoint,configHome:string,evidence=this.hooks.evidence(peer)):boolean{
    return this.marked(peer,endpoint,configHome)||peer.owner==='nxbridge'&&this.hooks.rulesSessionStartNeeded?.(peer,endpoint)===true||
      evidence.hookTrustIssue==='hooks_restart_required'&&!!evidence.hookRuntime&&codexRuntimeEndpoint(endpoint,evidence.hookRuntime,'route');
  }
  refresh():Promise<void>{
    if(this.checking)return this.checking;
    if(this.hooks.paused())return Promise.resolve();
    this.refreshStartedAt=this.now();
    const current=this.observation();
    const work=this.refreshInner(current).finally(()=>{
      if(current())this.refreshCompleted=true;
      else this.userRefresh=undefined;
      if(this.checking===work)this.checking=undefined;
    });
    return this.checking=work;
  }
  private async refreshInner(current:()=>boolean):Promise<void>{
    const runtimes=this.reloadRecords();
    if(this.checkOfflineMarks){
      await this.checkOfflineGenerations(runtimes,current);
      if(current()&&this.exitedGenerations.size)this.reloadRecords();
    }
    if(!current())return;
    await this.resolveInterruptedPrechecks(current);
    if(!current())return;
    const candidates=this.store.withObservation(()=>this.userCandidates()),before=JSON.stringify(this.users.windows()),signature=JSON.stringify(candidates);
    const userErrors:unknown[]=[];let userRefreshed=false;

    if(!this.userRefresh||this.userRefresh.candidates!==signature||this.now()-this.userRefresh.at>=30_000){
      this.userRefresh={at:this.now(),candidates:signature};
      try{await this.users.refresh(candidates,current);userRefreshed=true;}
      catch(error){userErrors.push(error);}
    }
    if(!current())return;
    const targets=this.store.withObservation(()=>this.targets()),checks=new Map<string,{configHome:string;cwd:string}>();

    const installed=new Map<string,boolean>();
    for(const {configHome,peer} of targets){
      const home=path.resolve(configHome);
      if(!installed.has(home))installed.set(home,existsSync(path.join(home,'plugins','cache','nxbridge-local','nxbridge')));
      if(installed.get(home))checks.set(JSON.stringify([home,path.resolve(peer.cwd)]),{configHome,cwd:peer.cwd});
    }
    for(const window of [...this.users.windows(),...this.users.liveWindows()])checks.set(JSON.stringify([path.resolve(window.configHome),path.resolve(window.cwd)]),{configHome:window.configHome,cwd:window.cwd});
    const changedHomes=new Set<string>();
    const observations=this.trust.observe(trust=>{

      return [...checks.entries()].map(([key,target])=>({key,target,work:trust.check(target.configHome,target.cwd,{refreshExpired:false})}));
    });

    let batch:TrustObservationBatch|undefined;
    await Promise.all(observations.map(async({key,target,work})=>{
      const before=this.observed.get(key),after=await work;
      if(!current())return;
      this.observed.set(key,after);
      if(!batch){batch=new Map();queueMicrotask(()=>{batch=undefined;});}
      try{this.users.observeTrust(target.configHome,target.cwd,after,candidates,batch);}
      catch(error){userErrors.push(error);}
      if(before!==after)changedHomes.add(target.configHome);
    }));
    if(!current())return;
    if(userRefreshed&&!userErrors.length){this.userRecordsError=undefined;this.userRecordsBusy=undefined;}
    for(const error of userErrors){
      if(isCodexUserHookStorageBusy(error))this.userRecordsBusy??={since:this.now(),error:describeError(error)};
      else this.userRecordsError=describeError(error);
    }
    this.withConfigObservation(trust=>{

      const affected=new Map<string,Peer>();
      if(changedHomes.size){
        const changed=new Set([...changedHomes].map(trust.configKey));
        for(const target of this.targets())if(changed.has(trust.configKey(target.configHome)))affected.set(target.peer.id,target.peer);
      }
      if(before!==JSON.stringify(this.users.windows()))for(const id of new Set([...candidates.map(window=>window.peerId),...this.users.windows().map(window=>window.peerId)])){
        const peer=this.store.getPeer(id);if(peer)affected.set(id,peer);
      }
      for(const peer of affected.values())this.hooks.changed(peer);
    });
    this.schedule(true);
  }

  nativeEdge(address:string):void{
    for(const [id,inspecting] of this.inspections)if(inspecting===address)this.pendingEdges.add(id);
    for(const [key,attempt] of this.attempts)if(!attempt.held&&attempt.source.address===address&&attempt.nativeWork)this.readinessRetries.delete(key);
    if(!this.refreshByRuntime.size&&!this.attempts.size)return;

    if(this.work)this.reschedule=true;else this.schedule();
  }
  schedule(recordsLoaded=false):void{
    if(this.work||this.hooks.paused()||!this.hooks.autoRefresh()||this.serviceOutdated())return;

    const current=this.observation();
    const work=Promise.resolve().then(()=>this.store.faults.run('codex_hooks_schedule',async()=>{
      await this.hooks.afterPump();if(!current())return;
      if(!recordsLoaded)this.reloadRecords();
      if(this.recordErrors.length||this.attemptsUnavailable||codexHookInstallPending(this.home))return;

      this.store.withObservation(()=>{
        const candidates=new Set([...this.store.pairs().map(pair=>pair.codex),...this.store.activeGroupMembers()]);
        for(const id of candidates){
          if(this.inspections.has(id))continue;
          this.inspections.set(id,'');
          const check=this.store.faults.run('codex_hooks_inspect:'+id,()=>this.inspect(id,current)).then(ok=>{
            if(ok)this.inspectionFailed.delete(id);else this.inspectionFailed.add(id);
            const address=this.inspections.get(id);
            this.inspections.delete(id);
            if(this.pendingEdges.delete(id)&&current()&&address)this.nativeEdge(address);
          });
          this.hooks.track(check);
        }
      });
    })).then(()=>{}).finally(()=>{
      if(this.work!==work)return;
      this.work=undefined;
      if(this.reschedule){this.reschedule=false;if(current())this.schedule();}
    });
    this.work=work;this.hooks.track(work);
  }
  private async inspect(id:string,current:()=>boolean):Promise<void>{
    const peer=this.store.getPeer(id);
    if(!peer||peer.owner!=='nxbridge'||peer.host!=='codex'||!['root','fork'].includes(peer.kind))return;
    const route=this.hooks.endpoint(peer);
    if(this.targetWait(peer,route))return;
    const target=this.automaticTarget(peer,route);
    if(!target)return;
    const {endpoint,configHome,membership}=target;
    this.inspections.set(id,endpoint.address);
    const observed=this.hooks.observeTarget?.(id);
    const eligible=()=>current()&&this.hooks.autoRefresh()&&(!observed||observed())&&this.hooks.enabled(peer.id)&&!this.hooks.blocked?.(peer.id)&&this.store.membershipMatches(peer.id,membership)&&
      this.store.getPeer(peer.id)?.sessionId===peer.sessionId&&this.store.getPeer(peer.id)?.owner==='nxbridge'&&
      codexRuntimeEndpoint(this.hooks.endpoint(peer),endpoint,'route')&&!this.targetWait(this.store.peer(id),this.hooks.endpoint(peer));
    if(!this.stale(peer,endpoint,configHome))return;
    if([...this.attempts.values()].some(attempt=>attempt.held&&attempt.peerId===peer.id&&attempt.sessionId===peer.sessionId))return;
    const key=JSON.stringify(codexRuntimeRoute(endpoint)),previous=this.attempts.get(key);

    if(previous?.held||this.maintenanceExhausted(previous))return;

    try{codexRestartSourceId(this.home,id,peer.sessionId!);}
    catch(error){
      if(!(error instanceof BridgeError)||error.code!=='restart_profile_unverified')throw error;
      if(previous?.progress!=='profile_unreadable'){
        this.attempts.set(key,{...previous,peerId:id,sessionId:peer.sessionId!,source:codexRuntimeRoute(endpoint),configHome,
          ...this.version(peer,endpoint,configHome),progress:'profile_unreadable',held:false,blocked:true,code:error.code,error:error.message,failedProof:undefined});
        this.saveAttempts();
      }
      return;
    }
    const failedRestart=!!(previous?.maintenanceResumeFailures&&previous.error&&!(previous.blocker&&previous.code==='runtime_workload_active'));
    if(failedRestart&&this.now()<(this.readinessRetries.get(key)?.due??0))return;
    const trust=this.trust.screenMaintenance(configHome,peer.cwd);if(trust.trust!=='trusted')return;
    const history=this.hooks.wakeHistory?.(peer);
    if(history==='scanning')return;
    const unchanged=previous?.failedProof&&!(previous.code==='wake_turn_unverified'&&history==='closed')&&
      previous.failedProof===this.evidence(peer,endpoint,previous)?.digest;

    if(unchanged&&(!(previous.recheckProof??previous.code==='history_read_unverified')||this.now()<(this.readinessRetries.get(key)?.resetAt??0)))return;
    const startedAt=previous?.startedAt??this.due.get(JSON.stringify([peer.id,peer.sessionId]))?.at??this.markedSince(peer,endpoint,configHome);
    const version=this.version(peer,endpoint,configHome);
    const trustRevision=trust.revision;
    const readinessProgress=JSON.stringify([this.hooks.progress(peer,endpoint),trustRevision]);
    const stableRetry=!!(previous?.nativeWork||previous?.retryProgress!==undefined);
    if(previous?.blocker&&!this.hooks.workProgress&&previous.readiness===undefined){previous.readiness=readinessProgress;this.saveAttempts();}
    const sameReadiness=previous?.readiness===readinessProgress;

    let workProgress:string|undefined;
    const ordinaryWork=()=>workProgress??=this.stableProgress(peer,endpoint,trustRevision);
    let sameScope=sameReadiness;
    if(previous?.blocker){
      if(this.hooks.workProgress)sameScope=this.sameProcessScope(previous,this.processScope(peer,endpoint,trustRevision));
    }else if(stableRetry)sameScope=previous?.workProgress===ordinaryWork();
    const wakeKey=this.hooks.wakeKey?.(peer,endpoint);

    if(!failedRestart&&!sameScope)this.readinessRetries.delete(key);
    const retry=this.readinessRetries.get(key),reevaluate=!!previous&&(!retry||this.now()>=retry.due);
    if(!reevaluate&&(stableRetry||!previous?.blocker&&sameReadiness))return;

    const retryProgress=()=>previous?.blocker&&previous.retryProgress!==undefined?(sameScope?ordinaryWork():undefined):previous?.retryProgress;
    let readiness:Awaited<ReturnType<Hooks['readiness']>>;
    try{
      if(previous?.blocker&&sameScope){
        if(await ownedProcessState({pid:previous.blocker.pid,startedAt:previous.blocker.procStart})!=='dead')return;
        if(!eligible()||this.attempts.get(key)!==previous)return;
      }
      readiness=await this.hooks.readiness(peer,endpoint);
    }
    catch(error){
      if(!eligible()||this.attempts.get(key)!==previous||(error as {code?:string})?.code==='handoff_retry')return;
      const message=describeError(error);
      if(!unchanged){
        this.attempts.set(key,{peerId:peer.id,sessionId:peer.sessionId!,source:codexRuntimeRoute(endpoint),configHome,...version,startedAt,progress:previous?.progress??'readiness_unknown',retryUsed:previous?.retryUsed,retryAfter:previous?.retryAfter,retryProgress:retryProgress(),maintenanceResumeFailures:previous?.maintenanceResumeFailures,maintenanceResumeFailureRequestId:previous?.maintenanceResumeFailureRequestId,readiness:readinessProgress,workProgress:ordinaryWork(),held:false,blocked:true,error:message,code:'hooks_readiness_unavailable'});
        this.saveAttempts();
      }
      this.deferReadiness(key,this.attempts.get(key),!!unchanged);
      if(previous?.error!==message)this.store.event('codex.hooks.readiness_held',{peerId:peer.id,error:message});
      return;
    }
    if(!eligible()||this.attempts.get(key)!==previous)return;
    if(!readiness.ready){
      const attempt:Attempt={peerId:peer.id,sessionId:peer.sessionId!,source:codexRuntimeRoute(endpoint),configHome,...version,startedAt,progress:'native_work_pending',readiness:readinessProgress,held:false,phase:'preflight',workProgress:ordinaryWork(),
        retryProgress:retryProgress(),retryUsed:previous?.retryUsed,retryAfter:previous?.retryAfter,maintenanceResumeFailures:previous?.maintenanceResumeFailures,maintenanceResumeFailureRequestId:previous?.maintenanceResumeFailureRequestId,blocked:!!readiness.blocker&&this.workBlocked(readiness.blocker),error:readiness.error,code:readiness.code};
      if(readiness.blocker){
        if(readiness.code==='wake_turn_unverified')attempt.wakeKey=wakeKey;
        if(previous?.nativeWork&&this.workIdentity(previous.nativeWork)!==this.workIdentity(readiness.blocker))this.readinessRetries.delete(key);
        this.setWork(attempt,readiness.blocker,previous);
      }
      this.attempts.set(key,attempt);this.saveAttempts();this.deferReadiness(key);
      return;
    }
    const disk=this.trust.snapshot(configHome,peer.cwd);if(disk.trust!=='trusted'||disk.revision!==trustRevision)return;
    const observedProgress=this.hooks.progress(peer,endpoint);
    const progress=JSON.stringify([observedProgress,readiness.progress,disk.revision]);

    const identical=previous?.retryProgress!==undefined?
      (previous.blocker?sameScope:previous.retryProgress===this.stableProgress(peer,endpoint,disk.revision)):
      !previous?.blocker&&previous?.progress===progress;
    const cleared=previous?.nativeWork?.kind==='queue'||previous?.nativeWork?.kind==='active';
    const retryExpired=cleared||(retry?this.now()>=retry.resetAt:!!previous?.retryUsed&&Date.now()>=(previous.retryAfter??0));

    if(previous&&identical&&(!reevaluate||previous.retryUsed&&!retryExpired)){
      if(reevaluate)this.deferReadiness(key,previous);
      return;
    }
    const start=async()=>{
      if(this.activeRuntime||!eligible()||this.attempts.get(key)!==previous||!codexOpenRestartEligible(this.store.peer(id))||
        [...this.attempts.values()].some(a=>a.held&&a.requestId&&this.hooks.inFlight(a.requestId)))return;
      const latest=this.trust.snapshot(configHome,peer.cwd);
      if(latest.trust!=='trusted'||latest.revision!==disk.revision)return;
      if(retryExpired)this.readinessRetries.delete(key);

      const attempt:Attempt={peerId:peer.id,sessionId:peer.sessionId!,source:codexRuntimeRoute(endpoint),configHome,...version,startedAt,progress,readiness:JSON.stringify([observedProgress,disk.revision]),
        ...this.processScope(this.store.peer(id),endpoint,disk.revision),retryUsed:identical&&!retryExpired,maintenanceResumeFailures:previous?.maintenanceResumeFailures,maintenanceResumeFailureRequestId:previous?.maintenanceResumeFailureRequestId,held:false,phase:'preflight',submitted:false,pausedBefore:peer.state==='paused'};
      this.activeRuntime=endpoint.runtimeId;
      try{
        attempt.wakeKey=wakeKey;
        const result=await this.hooks.restart(peer,endpoint,requestId=>{
          if(!eligible()||this.attempts.get(key)!==previous)throw new BridgeError('handoff_retry','自动重启的目标或交接代次已经改变。');
          this.activeRequest={id:requestId,attempt,current,rechecking:unchanged?previous:undefined,eligible:()=>{
            if(!eligible()||this.attempts.get(key)!==attempt)return false;
            const approval=this.trust.snapshot(configHome,peer.cwd);
            return approval.trust==='trusted'&&approval.revision===disk.revision;
          }};
          attempt.requestId=requestId;this.attempts.set(key,attempt);this.saveAttempts();
        },membership);
        if(!current())return;
        if(result.restarted!==true){
          if(this.attempts.get(key)!==(attempt.requestId?attempt:previous))return;
          if(result.restarted===false)this.attempts.delete(key);
          else{attempt.held=true;attempt.error=result.text;this.attempts.set(key,attempt);}
          this.readinessRetries.delete(key);this.saveAttempts();return;
        }
        this.readinessRetries.delete(key);
        attempt.held=false;this.saveAttempts();

        this.reloadRecords();this.store.event('codex.hooks.refreshed',{peerId:peer.id,runtimeId:endpoint.runtimeId});
      }catch(error){
        if(!current()||(error as {code?:string})?.code==='handoff_retry'&&attempt.phase!=='stopping'){

          if(this.attempts.get(key)===attempt&&(!attempt.held||current()&&attempt.phase==='committing'&&
            (error as {restartPhase?:string})?.restartPhase==='before_stop')){
            if(previous)this.attempts.set(key,previous);else this.attempts.delete(key);
            if(current())this.saveAttempts();
          }
          return;
        }
        if(this.attempts.get(key)!==(attempt.requestId?attempt:previous))return;
        if(!attempt.requestId){

          if(unchanged){
            this.deferReadiness(key,previous,true);
            this.store.event('codex.hooks.refresh_held',{peerId:peer.id,runtimeId:endpoint.runtimeId,phase:'before_stop',code:(error as {code?:string})?.code,error:describeError(error)});
            return;
          }
          this.attempts.set(key,attempt);
        }
        if(unchanged&&attempt.failedProof===previous?.failedProof&&previous){
          attempt.proofRequestId=previous.proofRequestId??previous.requestId;
          const token=this.shown.get(previous);
          if(token)this.shown.set(attempt,token);
        }
        this.recordMaintenanceFailure(attempt,error);
        attempt.held=attempt.phase==='stopping'||(error as {restartPhase?:string}).restartPhase!=='before_stop';attempt.error=describeError(error);
        attempt.code=(error as {code?:string}).code;
        attempt.pausedByFailure=attempt.code==='restart_incomplete'&&attempt.pausedBefore===false&&this.store.peer(peer.id).pauseReason==='restart_incomplete';
        attempt.blocker=restartBlocker(error);
        const nativeWork=(error as {nativeWorkBlocker?:CodexNativeWorkBlocker}).nativeWorkBlocker;
        if(nativeWork)this.setWork(attempt,nativeWork);
        attempt.blocked=!attempt.held&&this.workBlocked(nativeWork);
        if(!attempt.held){
          const committed=attempt.phase==='committing'||attempt.phase==='stopping';
          attempt.phase='preflight';
          if(!attempt.blocker)attempt.workProgress=this.stableProgress(peer,endpoint,this.trust.snapshot(configHome,peer.cwd).revision);
          attempt.retryProgress=committed?attempt.workProgress:undefined;
          if(this.failureIdentity(previous)!==this.failureIdentity(attempt)){attempt.retryUsed=false;if(!previous?.maintenanceResumeFailures)this.readinessRetries.delete(key);}
        }
        if(!attempt.held&&(!attempt.blocker||attempt.retryProgress!==undefined))this.deferReadiness(key);else this.readinessRetries.delete(key);
        this.saveAttempts();
        this.store.event('codex.hooks.refresh_held',{peerId:peer.id,runtimeId:endpoint.runtimeId,phase:attempt.held?'unknown_or_after_stop':'before_stop',code:attempt.code,error:attempt.error});
        if(attempt.held)return;
      }finally{this.activeRuntime=undefined;this.activeRequest=undefined;if(current())this.hooks.changed(peer);}
    };
    const restart=this.restartTail.then(start);
    this.restartTail=restart.catch(()=>{});
    return restart;
  }
  private deferReadiness(key:string,attempt=this.attempts.get(key),renew=false):void{
    const previous=renew?undefined:this.readinessRetries.get(key),delay=Math.min(60000,(previous?.delay??2500)*2);
    const now=this.now(),resetAt=previous?.resetAt??now+(!renew&&attempt?.retryAfter?Math.max(0,attempt.retryAfter-Date.now()):10*60_000);
    if(attempt?.retryUsed)attempt.retryAfter=Date.now()+Math.max(0,resetAt-now);
    this.readinessRetries.set(key,{delay,due:now+delay,resetAt});
  }
}
