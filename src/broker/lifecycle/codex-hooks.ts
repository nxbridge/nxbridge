import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {existsSync} from 'node:fs';
import type {Store} from '../../storage/store.js';
import type {BridgeConfig,Endpoint,Peer} from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {sameDirectory} from '../../shared/files.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {managedRuntimes} from '../../hosts/managed-runtimes.js';
import {codexHookRefreshRecords,completeCodexHookRefresh,codexHookInstallPending,type CodexHookRefreshRecord} from '../../hosts/codex/codex-hook-refresh.js';
import {codexRuntimeEndpoint,codexRuntimeRoute,type CodexRuntimeRoute} from '../../hosts/codex/codex-lineage.js';
import {codexOpenRestartEligible} from '../../hosts/codex/codex-open.js';
import {configHookTrustMessage,codexResumeCommand,hookRefreshMessage,hookRefreshRetryLimitMessage,hookRefreshUnavailableMessage,staleUserWindowsMessage,userWindowReloadText,type HookRefreshState,type HookRefreshWorkBlocker} from '../../hosts/codex/codex-hook-text.js';
import {parseCodexNativeWorkBlocker,type CodexNativeWorkBlocker} from '../../shared/codex-native-work.js';
import {hookApprovalRequired,type CodexHookTrust,type HookTrustObservation} from '../../hosts/codex/codex-hook-trust.js';
import {CodexUserHookGenerations,codexUserHookCandidates,isCodexUserHookStorageBusy,type CodexUserHookWindow} from '../../hosts/codex/codex-user-hook-generations.js';
import type {IntegrationEvidence} from '../pairing/pair-anomalies.js';
import {ownedProcessState} from '../../process/process-stop.js';
import {codexHome} from '../../shared/local-paths.js';
import {activeRuntime} from '../../install/runtime-install.js';
import {intactCodexRestartSource} from '../../hosts/codex/codex-restart-profile.js';
import {deterministicEntryFailure,retryableRestartConfigFailure} from '../../hosts/launch-failure.js';
import {managedRecoveryKey,recoveryExitFor,type ManagedIncident} from '../recovery/managed-recovery.js';
import {hostingRecord} from '../recovery/session-hosting.js';

interface Hooks {
  paused():boolean;enabled(id:string):boolean;afterPump():Promise<void>|undefined;
  autoRefresh():boolean;
  servingBuildId():string|undefined;
  inFlight(requestId:string):boolean;
  endpoint(peer:Peer):Endpoint|undefined;evidence(peer:Peer,record?:boolean):IntegrationEvidence;
  rulesSessionStartNeeded?(peer:Peer,endpoint:Endpoint):boolean;
  nativeActive?(peer:Peer,endpoint:Endpoint):boolean;
  progress(peer:Peer,endpoint:Endpoint):unknown;
  workProgress?(peer:Peer,endpoint:Endpoint):unknown;
  readiness(peer:Peer,endpoint:Endpoint):Promise<{ready:boolean;progress?:unknown;blocker?:CodexNativeWorkBlocker;error?:string;code?:string}>;
  restart(peer:Peer,endpoint:Endpoint,onRequest:(requestId:string)=>void,membership:CooperationMembership):Promise<{restarted?:boolean;text?:string}>;
  changed(peer:Peer):void;track(work:Promise<void>):void;
}
interface Target {peer:Peer;endpoint:Endpoint;configHome:string}
interface RequestBroker {pid:number;startedAt:string}
interface Attempt {peerId:string;sessionId:string;source:CodexRuntimeRoute;configHome:string;progress:string;startedAt?:number;held:boolean;phase?:'preflight'|'committing'|'stopping';requestId?:string;requestBroker?:RequestBroker;submitted?:boolean;maintenanceResumeFailures?:number;maintenanceResumeFailureRequestId?:string;readiness?:string;retryUsed?:boolean;retryProgress?:string;blocked?:boolean;error?:string;code?:string;pausedBefore?:boolean;pausedByFailure?:boolean;quarantined?:boolean;blocker?:{pid:number;procStart:string;image?:string};nativeWork?:CodexNativeWorkBlocker;nativeWorkAt?:number;workProgress?:string}
const parseRequestBroker=(value:unknown):RequestBroker|undefined=>{
  const broker=value as Partial<RequestBroker>|null|undefined,pid=broker?.pid,startedAt=broker?.startedAt;
  if(typeof pid!=='number'||!Number.isSafeInteger(pid)||pid<=0||typeof startedAt!=='string'||!startedAt)return;
  return{pid,startedAt};
};
const attemptsKey='codexHookRestarts';

const manualRetryCodes=new Set(['runtime_workload_active','runtime_workload_unverified','hooks_readiness_unavailable']);
const automaticRoute=(endpoint:Endpoint|undefined):endpoint is Endpoint&{runtimeId:string;pid:number;procStart:string}=>!!endpoint?.active&&endpoint.mode==='app-server'&&!endpoint.daemon&&!!endpoint.runtimeId&&!!endpoint.pid&&!!endpoint.procStart&&endpoint.processKind!=='foreground'&&!endpoint.nativeSession?.interactive;
const validAttempt=(value:unknown):value is Attempt=>{
  const attempt=value as Attempt|undefined;
  return!!attempt&&typeof attempt.peerId==='string'&&typeof attempt.sessionId==='string'&&typeof attempt.held==='boolean'&&typeof attempt.progress==='string'&&typeof attempt.configHome==='string'&&attempt.source?.mode==='app-server'&&typeof attempt.source.address==='string'&&typeof attempt.source.epoch==='string';
};


export class CodexHooks {
  private records:CodexHookRefreshRecord[]=[];
  private attempts:Map<string,Attempt>;
  private observed=new Map<string,string>();
  private checking?:Promise<void>;
  private refreshStartedAt?:number;
  private refreshCompleted=false;
  private formationObservedAt?:number;
  private work?:Promise<void>;
  private activeRuntime?:string;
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
    if(removed)this.saveAttempts();
  }
  get pending():boolean{return!!(this.work||this.checking);}
  private serviceOutdated():boolean{return activeRuntime(this.home)?.buildId!==this.hooks.servingBuildId();}
  private configTargets(peer:Peer):Target[]{
    if(peer.host!=='codex'||!this.hooks.enabled(peer.id))return[];
    return this.store.activeEndpoints(peer.id).flatMap(endpoint=>{
      const configHome=endpoint.configHome??this.config.codexHome;return configHome?[{peer,endpoint,configHome}]:[];
    });
  }
  private targets(ids?:readonly string[]):Target[]{
    return this.store.peers().filter(peer=>!ids||ids.includes(peer.id)).flatMap(peer=>this.configTargets(peer));
  }
  private userCandidates(){return codexUserHookCandidates(this.store.peers(),this.store.endpoints(),this.store.bindings.all());}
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
    const displayHomes=[...targets.map(target=>target.configHome),this.config.codexHome??codexHome(),...this.store.endpoints().filter(endpoint=>this.store.getPeer(endpoint.peerId)?.host==='codex').flatMap(endpoint=>endpoint.configHome?[endpoint.configHome]:[]),...this.store.bindings.all().filter(binding=>binding.host==='codex').map(binding=>binding.configHome)];
    return [...groups].map(([configHome,group])=>{
      const configKey=trust.configKey(configHome),displayHome=displayHomes.find(home=>trust.configKey(home)===configKey)??configHome;
      const states=group.map(window=>trust.current(configHome,window.cwd));
      const state=states.some(state=>state==='required')?'required' as const:states.every(state=>state==='trusted')?'trusted' as const:'unknown' as const;
      const userWindows=group.map(window=>{
        const peer=this.store.getPeer(window.peerId),evidence=peer?.sessionId===window.sessionId?this.hooks.evidence(peer):undefined;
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
    const issues=this.requiredConfigTargets(targets,trust).map(target=>{
      const key=trust.configKey(target.configHome),group=groups.find(value=>trust.configKey(value.config_home)===key);
      const users=group?[]:this.targets(memberScope?ids:undefined).filter(value=>value.peer.owner==='user'&&['root','fork'].includes(value.peer.kind)&&trust.configKey(value.configHome)===key);
      const userWindows=group?.user_windows??[...new Map(users.map(({peer})=>[peer.id,{name:peer.name,...(peer.sessionId?{session_id:peer.sessionId,resume_command:codexResumeCommand(peer.sessionId,target.configHome)}:{})}])).values()];
      const manual=human&&!group?userWindowReloadText(userWindows):undefined;
      return{scope:'config' as const,code:'hooks_trust_required' as const,config_home:target.configHome,message:configHookTrustMessage(target.configHome,human)+(manual?' '+manual:''),...(userWindows.length?{user_windows:userWindows}:{})};
    });
    const userRecordIssues=[
      ...this.users.quarantinedFiles().map(file=>({reason:'user_records_quarantined' as const,file})),
      ...(this.userRecordsError?[{reason:'user_records_invalid' as const,file:this.users.ledgerPath,error:this.userRecordsError}]:[]),
      ...(!this.userRecordsError&&this.userRecordsBusy&&this.now()-this.userRecordsBusy.since>=5*60_000?[{reason:'user_records_busy' as const,file:this.users.ledgerPath,error:this.userRecordsBusy.error}]:[]),
    ].map(issue=>({scope:'config' as const,code:'hooks_refresh_unavailable' as const,owner:'user' as const,tier:1 as const,...issue,message:hookRefreshUnavailableMessage(issue.reason,issue.file,human)}));
    const {records,attempts}=this.managedConfigIssues(human);
    return[...issues,...groups,...records,...userRecordIssues,...attempts];
  }
  private managedConfigIssues(human:boolean){
    const records=this.recordErrors.map(file=>({scope:'config' as const,code:'hooks_refresh_unavailable' as const,reason:'records_invalid' as const,file,message:hookRefreshUnavailableMessage('records_invalid',file,human)}));
    const attempts=this.invalidAttemptsFile?[{scope:'config' as const,code:'hooks_refresh_unavailable' as const,reason:'attempts_invalid' as const,file:this.invalidAttemptsFile,message:hookRefreshUnavailableMessage('attempts_invalid',this.invalidAttemptsFile,human,this.invalidAttemptsKey),...(this.invalidAttemptsKey?{archive_key:this.invalidAttemptsKey}:{}),...(this.archiveError?{error:this.archiveError}:{})}]:[];
    return{records,attempts};
  }
  private reloadRecords():void{
    const runtimes=managedRuntimes(this.home).map(record=>record.value);
    let changed=false;
    for(const [key,attempt] of this.attempts){
      const peer=this.store.getPeer(attempt.peerId);
      if((!peer||peer.sessionId!==attempt.sessionId)&&(!attempt.requestId||!this.hooks.inFlight(attempt.requestId))){this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;continue;}
      const result=attempt.requestId?this.store.restartRequest(attempt.requestId):undefined;
      const restarted=(result?.response as {restarted?:boolean}|undefined)?.restarted;
      if(result?.type==='codex.restart.result'&&typeof restarted==='boolean'){this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;continue;}
      if(result?.error?.restartPhase==='before_stop'){
        if(this.recordMaintenanceFailure(attempt,result.error)){attempt.error=result.error.message;attempt.code=result.error.code;changed=true;}
        if(attempt.held){
          attempt.held=false;attempt.phase='preflight';attempt.blocked=true;attempt.error=result.error.message;attempt.code=result.error.code;attempt.blocker=result.error.restartBlocker;
          const nativeWork=parseCodexNativeWorkBlocker(result.error.nativeWorkBlocker);if(nativeWork)this.setWork(attempt,nativeWork);attempt.blocked=this.workBlocked(nativeWork);changed=true;
        }
      }
      if(!attempt.held&&!runtimes.some(runtime=>runtime.id===attempt.source.runtimeId)){this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;}
    }
    if(changed)this.saveAttempts();
    this.recordErrors=[];
    this.records=codexHookRefreshRecords(this.home,file=>{this.recordErrors.push(file);}).filter(record=>{
      if(record.value.runtimes.some(mark=>[...this.attempts.values()].some(attempt=>attempt.held&&attempt.source.runtimeId===mark.id)||(!mark.peerId||!!this.store.getPeer(mark.peerId)&&(!mark.sessionId||this.store.peer(mark.peerId).sessionId===mark.sessionId))&&runtimes.some(runtime=>runtime.id===mark.id&&runtime.endpoint===mark.endpoint&&runtime.configHome&&sameDirectory(runtime.configHome,record.value.configHome))))return true;
      completeCodexHookRefresh(record);return false;
    });
  }
  private saveAttempts():void{
    const quarantined=[...this.attempts.values()].some(attempt=>attempt.quarantined);
    if(!quarantined){this.invalidAttemptsFile=undefined;this.invalidAttemptsKey=undefined;}
    const payload=()=>({version:1,entries:[...this.attempts],...(this.invalidAttemptsFile?{invalidFile:this.invalidAttemptsFile}:{}),...(this.invalidAttemptsKey?{invalidKey:this.invalidAttemptsKey}:{})});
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
  private async resolveInterruptedPrechecks():Promise<void>{
    for(const [key,attempt]of this.attempts){
      if(!attempt.held||!attempt.requestId||attempt.phase==='stopping'||attempt.quarantined||this.hooks.inFlight(attempt.requestId))continue;
      const request=this.store.restartRequest(attempt.requestId),peer=this.store.getPeer(attempt.peerId);
      if(!peer||peer.owner!=='nxbridge'||peer.sessionId!==attempt.sessionId)continue;
      const broker=request?this.boundRequestBroker(attempt,request):attempt.requestBroker;if(!broker)continue;
      try{

        if(!isDeepStrictEqual(attempt.requestBroker,broker)){attempt.requestBroker=broker;this.saveAttempts();}
        if(await ownedProcessState(broker)!=='dead'
          ||!await intactCodexRestartSource(this.home,peer.id,attempt.sessionId,attempt.source))continue;
        const currentRequest=this.store.restartRequest(attempt.requestId);
        if(this.attempts.get(key)!==attempt||this.hooks.inFlight(attempt.requestId)||currentRequest&&!isDeepStrictEqual(this.boundRequestBroker(attempt,currentRequest),broker)
          ||this.store.getPeer(peer.id)?.sessionId!==attempt.sessionId||this.store.getPeer(peer.id)?.owner!=='nxbridge')continue;
        const error={code:'hooks_precheck_interrupted',message:'上次重启前的检查没做完就中断了，后台 Codex 没有被停止；会重新检查后再决定。',restartPhase:'before_stop' as const};
        this.store.event('codex.restart.result',{requestId:attempt.requestId,error});
        attempt.held=false;attempt.phase='preflight';attempt.blocked=true;attempt.error=error.message;attempt.code=error.code;this.saveAttempts();
      }catch(error){
        const message=describeError(error);if(attempt.error!==message){attempt.error=message;attempt.code='hooks_precheck_unverified';this.saveAttempts();}
      }
    }
  }
  requested(requestId:string):void{
    for(const attempt of this.attempts.values())if(attempt.requestId===requestId&&!attempt.submitted){attempt.submitted=true;attempt.requestBroker=this.boundRequestBroker(attempt,this.store.restartRequest(requestId));this.saveAttempts();return;}
  }
  committing(requestId:string):void{
    const attempt=[...this.attempts.values()].find(value=>value.requestId===requestId);if(!attempt)return;
    attempt.held=true;attempt.phase='committing';this.saveAttempts();
  }
  stopping(requestId:string):void{
    const attempt=[...this.attempts.values()].find(value=>value.requestId===requestId);if(!attempt)return;
    attempt.held=true;attempt.phase='stopping';this.saveAttempts();this.hooks.changed(this.store.peer(attempt.peerId));
  }
  private workIdentity(work:CodexNativeWorkBlocker):string{
    return JSON.stringify([work.kind,work.threadId,'processId'in work?work.processId:undefined,'itemId'in work?work.itemId:undefined]);
  }
  private workBlocked(work:CodexNativeWorkBlocker|undefined):boolean{return!work||work.kind!=='active'&&work.kind!=='queue';}
  private stableProgress(peer:Peer,endpoint:Endpoint,trustRevision:unknown):string{return JSON.stringify([this.hooks.workProgress?.(peer,endpoint),trustRevision]);}
  private maintenanceExhausted(attempt?:Attempt):boolean{return(attempt?.maintenanceResumeFailures??0)>=3;}
  private recordMaintenanceFailure(attempt:Attempt,error:unknown):boolean{
    const result=error as {restartPhase?:unknown;restartMaintenanceResumeSubmitted?:unknown;code?:string;nativeWorkBlocker?:CodexNativeWorkBlocker;restartBlocker?:unknown}|null|undefined;
    if(result?.restartPhase!=='before_stop'||result.restartMaintenanceResumeSubmitted!==true||!attempt.requestId||attempt.maintenanceResumeFailureRequestId===attempt.requestId)return false;

    const work=result.nativeWorkBlocker;
    const waiting=work?work.kind==='active'||work.kind==='queue'||'verdict'in work&&work.verdict==='verified_live':
      result.restartBlocker&&result.code==='runtime_workload_active'||['session_busy','subagent_active','delivery_unsettled','handoff_retry'].includes(result.code??'');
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

  verified(peer:Peer,runtimeId:string,profileMatched=true):void{
    if(!profileMatched)return;
    let changed=false;
    for(const [key,attempt]of this.attempts){
      if(!attempt.held||attempt.peerId!==peer.id||attempt.sessionId!==peer.sessionId||attempt.requestId&&this.hooks.inFlight(attempt.requestId)||attempt.source.runtimeId===runtimeId&&!attempt.quarantined)continue;
      const current=this.store.peer(peer.id);
      if(current.state==='paused'&&attempt.pausedBefore!==true){
        if(!attempt.pausedByFailure||attempt.pausedBefore!==false||current.pauseReason!=='restart_incomplete')continue;
        this.store.updatePeer(peer.id,{state:'ready',pauseReason:undefined});
      }
      if(attempt.requestId)this.store.event('codex.hooks.verified',{requestId:attempt.requestId,peerId:peer.id,sessionId:peer.sessionId,runtimeId});
      this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;
    }
    if(changed){this.saveAttempts();this.hooks.changed(this.store.peer(peer.id));}
  }

  completed(peer:Peer):void{
    let changed=false;
    for(const [key,attempt] of this.attempts)if(attempt.peerId===peer.id&&attempt.sessionId===peer.sessionId){if(attempt.held&&attempt.requestId)this.store.event('codex.hooks.verified',{requestId:attempt.requestId,peerId:peer.id,sessionId:peer.sessionId});this.attempts.delete(key);this.readinessRetries.delete(key);changed=true;}
    if(changed)this.saveAttempts();
  }
  guard(peer:Peer,endpoint:Endpoint):void{
    if(this.hooks.paused())throw new BridgeError('handoff_retry','协调器正在交接，未自动停止原会话；接班完成后继续。');
    if(this.serviceOutdated())throw new BridgeError('service_outdated','新版入口已安装，但协调器尚未接班，未自动停止原会话；请运行 nxbridge update。');
    if(this.recordErrors.length||this.attemptsUnavailable)throw new BridgeError('hooks_refresh_unavailable','自动刷新记录无法读取，已保留诊断记录，未自动停止原会话。');
    if(codexHookInstallPending(this.home))throw new BridgeError('setup_pending','插件和运行入口还在安装，未自动停止原会话；安装完成后会继续。');
    const configHome=endpoint.configHome??this.config.codexHome;
    if(!configHome)throw new BridgeError('runtime_unverified','无法核验原会话的配置目录，未自动停止。');
    if(!this.stale(peer,endpoint,configHome))throw new BridgeError('hooks_refresh_changed','原 Codex 代次已没有待刷新的插件或 hook 故障，未停止它。');
  }
  private refreshMatches(record:CodexHookRefreshRecord,peer:Peer,endpoint:Endpoint,configHome:string):boolean{
    return record.value.runtimes.some(runtime=>
      runtime.id===endpoint.runtimeId&&runtime.endpoint===endpoint.address&&(!runtime.peerId||runtime.peerId===peer.id)&&(!runtime.sessionId||runtime.sessionId===peer.sessionId)&&
      (!runtime.pid||runtime.pid===endpoint.pid&&runtime.procStart===endpoint.procStart))&&sameDirectory(record.value.configHome,configHome);
  }
  private marked(peer:Peer,endpoint:Endpoint,configHome:string):boolean{
    return this.records.some(record=>this.refreshMatches(record,peer,endpoint,configHome));
  }
  private markedSince(peer:Peer,endpoint:Endpoint,configHome:string):number|undefined{
    let oldest:number|undefined;
    for(const record of this.records){
      if(!this.refreshMatches(record,peer,endpoint,configHome))continue;
      const at=record.value.createdAt;

      if(at===undefined||!Number.isFinite(at))return;
      oldest=oldest===undefined?at:Math.min(oldest,at);
    }
    return oldest;
  }
  runtimeIssues(ids?:readonly string[],human=false){
    const peers=ids?[...new Set(ids)].flatMap(id=>{const peer=this.store.getPeer(id);return peer?[peer]:[];}):this.store.peers();
    const owned=peers.filter(peer=>peer.host==='codex'&&peer.owner==='nxbridge');
    if(!owned.length)return[];
    const outdated=this.serviceOutdated();
    return owned.flatMap(peer=>{
      const endpoint=this.hooks.endpoint(peer),attempt=[...this.attempts.values()].find(value=>value.peerId===peer.id&&value.sessionId===peer.sessionId&&value.held)??(endpoint?this.attempts.get(JSON.stringify(codexRuntimeRoute(endpoint))):undefined),configHome=attempt?.configHome??endpoint?.configHome??this.config.codexHome;
      const scope=this.store.cooperationFor(peer.id);
      if(!attempt?.held&&!scope)return[];
      if(!configHome||!attempt?.held&&(!endpoint||!this.stale(peer,endpoint,configHome)))return[];
      const restartIncomplete=peer.pauseReason==='restart_incomplete',exhausted=!restartIncomplete&&!attempt?.held&&this.maintenanceExhausted(attempt);
      const automatic=this.hooks.autoRefresh(),route=automaticRoute(endpoint),state:HookRefreshState=restartIncomplete||exhausted?'held':attempt?.held?(this.activeRuntime===attempt.source.runtimeId?(attempt.phase==='committing'?'waiting_idle':'restarting'):'held'):!automatic?'bootstrap_required':outdated?'service_outdated':route&&attempt?.blocked?'blocked':'waiting_idle';
      const workBlocker=this.workBlocker(attempt);
      const saved=this.store.setting<ManagedIncident>(managedRecoveryKey(peer.id)),incident=saved?.sessionId===peer.sessionId&&saved.pairId===scope?.id&&
        (saved.membershipId===undefined||saved.membershipId===scope?.membershipId)&&!['ready','closed'].includes(saved.state)?saved:undefined;
      const failure=restartIncomplete?'restart_incomplete':incident?.preconditionCode??hostingRecord(this.store,peer)?.verificationError?.code??attempt?.code;
      const coldExhausted=state==='held'&&!route&&managedRuntimes(this.home).some(({value})=>value.peerId===peer.id&&value.sessionId===peer.sessionId&&value.state!=='failed'
        &&value.coldResumeUnconfirmed?.sessionId===peer.sessionId&&value.coldResumeUnconfirmed.pid===value.pid&&value.coldResumeUnconfirmed.procStart===value.procStart&&value.coldResumeUnconfirmed.attempts===2);
      const exitOnly=state==='held'&&!exhausted&&(coldExhausted||incident?.state==='unknown'||deterministicEntryFailure(failure)||retryableRestartConfigFailure(failure)||['owned_profile_unverified','restart_profile_unverified','restart_profile_changed','profile_verification_failed','original_home_changed','restart_config_probe_unsupported'].includes(failure??''));
      const exit=exitOnly?recoveryExitFor(this.store,peer.id):undefined;
      const command=exitOnly||!scope?undefined:state==='bootstrap_required'?'nxbridge bootstrap':state==='service_outdated'?'nxbridge update':state==='held'?(route?'nxbridge restart codex --member ':'nxbridge open codex --member ')+peer.id:state==='blocked'&&!workBlocker&&manualRetryCodes.has(attempt?.code??'')?'nxbridge restart codex --member '+peer.id:undefined;
      const reason=restartIncomplete?undefined:attempt?.error;
      const message=exhausted?hookRefreshRetryLimitMessage(command??'',human):hookRefreshMessage(state,exit??command??'',human,attempt?.blocker,reason,workBlocker);
      const errorCode=restartIncomplete?'restart_incomplete':exhausted?'hooks_refresh_retry_limit':attempt?.code;
      const since=attempt?attempt.startedAt:endpoint?this.markedSince(peer,endpoint,configHome):undefined;
      return[{scope:'runtime' as const,code:'hooks_refresh_pending',peerId:peer.id,owner:'nxbridge' as const,config_home:configHome,state,...(since!==undefined?{since}:{}),...(command?{retry_command:command}:{}),...(exit?{exit_command:exit.command,exit_scope:exit.kind}:{}),message,...(workBlocker?{work_blocker:workBlocker}:{}),...(attempt?.held&&attempt.requestId?{request_id:attempt.requestId}:{}),...(attempt?.quarantined?{quarantined:true as const}:{}),...(attempt?.blocker?{blocker:{pid:attempt.blocker.pid,...(attempt.blocker.image?{image:attempt.blocker.image}:{})}}:{}),...(reason?{error:reason}:{}),...(errorCode?{error_code:errorCode}:{}),...(exhausted?{human_message:hookRefreshRetryLimitMessage(command??'',true)}:{}),...(attempt?.maintenanceResumeFailures?{maintenance_attempts:attempt.maintenanceResumeFailures}:{})}];
    });
  }
  deliveryHold(id:string):'restart_in_progress'|'restart_incomplete'|undefined{
    const peer=this.store.getPeer(id);if(!peer)return;
    const attempt=[...this.attempts.values()].find(value=>value.peerId===id&&value.sessionId===peer.sessionId&&value.held);
    if(attempt)return this.activeRuntime===attempt.source.runtimeId?'restart_in_progress':'restart_incomplete';
  }
  private automaticTarget(peer:Peer,endpoint:Endpoint|undefined){
    const configHome=endpoint?.configHome??this.config.codexHome,membership=this.store.cooperationFor(peer.id);
    if(peer.owner!=='nxbridge'||peer.host!=='codex'||!this.hooks.enabled(peer.id)||!membership||
      !automaticRoute(endpoint)||!configHome||
      this.store.activeEndpoints(peer.id).some(value=>value.mode==='embedded'))return;
    return{endpoint,configHome,membership};
  }


  formationRuleHold(peer:Peer,queued=false,carrier?:Endpoint,readOnly=false):{code:string;automatic?:true;restart?:true}{
    const attempt=[...this.attempts.values()].find(value=>value.peerId===peer.id&&value.sessionId===peer.sessionId&&value.held);
    if(attempt)return this.activeRuntime===attempt.source.runtimeId?{code:'waiting_rules',automatic:true,restart:true}:{code:'rules_restart_incomplete'};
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
    const work=this.refreshInner().finally(()=>{this.refreshCompleted=true;if(this.checking===work)this.checking=undefined;});
    return this.checking=work;
  }
  private async refreshInner():Promise<void>{
    if(this.hooks.paused())return;
    this.reloadRecords();
    await this.resolveInterruptedPrechecks();
    const candidates=this.userCandidates(),before=JSON.stringify(this.users.windows()),signature=JSON.stringify(candidates);
    const userErrors:unknown[]=[];let userRefreshed=false;

    if(!this.userRefresh||this.userRefresh.candidates!==signature||this.now()-this.userRefresh.at>=30_000){
      this.userRefresh={at:this.now(),candidates:signature};
      try{await this.users.refresh(candidates);userRefreshed=true;}
      catch(error){userErrors.push(error);}
    }
    if(this.hooks.paused())return;
    const targets=this.targets(),checks=new Map<string,{configHome:string;cwd:string}>();

    for(const target of targets)if(existsSync(path.join(target.configHome,'plugins','cache','nxbridge-local','nxbridge')))
      checks.set(JSON.stringify([path.resolve(target.configHome),path.resolve(target.peer.cwd)]),{configHome:target.configHome,cwd:target.peer.cwd});
    for(const window of [...this.users.windows(),...this.users.liveWindows()])checks.set(JSON.stringify([path.resolve(window.configHome),path.resolve(window.cwd)]),{configHome:window.configHome,cwd:window.cwd});
    const changedHomes=new Set<string>();
    const observations=this.trust.observe(trust=>{
      const activeHomes=new Set([
        ...this.records.map(record=>trust.configKey(record.value.configHome)),
        ...targets.filter(value=>!!this.hooks.evidence(value.peer).hookError).map(value=>trust.configKey(value.configHome)),
      ]);
      return [...checks.entries()].map(([key,target])=>({key,target,work:trust.check(target.configHome,target.cwd,{refreshExpired:activeHomes.has(trust.configKey(target.configHome))})}));
    });
    await Promise.all(observations.map(async({key,target,work})=>{
      const before=this.observed.get(key),after=await work;
      if(this.hooks.paused())return;
      this.observed.set(key,after);
      try{this.users.observeTrust(target.configHome,target.cwd,after,candidates);}
      catch(error){userErrors.push(error);}
      if(before!==after)changedHomes.add(target.configHome);
    }));
    if(this.hooks.paused())return;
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
    this.schedule();
  }
  schedule():void{
    if(this.work||this.hooks.paused()||!this.hooks.autoRefresh()||this.serviceOutdated())return;

    const work=Promise.resolve().then(async()=>{
      await this.hooks.afterPump();if(this.hooks.paused())return;
      this.reloadRecords();
      if(this.recordErrors.length||this.attemptsUnavailable||codexHookInstallPending(this.home)||[...this.attempts.values()].some(attempt=>attempt.held&&attempt.requestId&&this.hooks.inFlight(attempt.requestId)))return;
      const candidates=this.store.peers().filter(peer=>peer.owner==='nxbridge'&&peer.host==='codex'&&['root','fork'].includes(peer.kind)&&!!this.store.cooperationFor(peer.id));
      for(const candidate of candidates){
        if(this.hooks.paused())return;
        const peer=this.store.getPeer(candidate.id),target=peer&&codexOpenRestartEligible(peer)&&this.automaticTarget(peer,this.hooks.endpoint(peer));
        if(!peer||!target)continue;
        const {endpoint,configHome,membership}=target;
        if(!this.stale(peer,endpoint,configHome))continue;
        if([...this.attempts.values()].some(attempt=>attempt.held&&attempt.peerId===peer.id&&attempt.sessionId===peer.sessionId))continue;
        const trust=this.trust.snapshot(configHome,peer.cwd);if(trust.trust!=='trusted')continue;
        const key=JSON.stringify(codexRuntimeRoute(endpoint)),previous=this.attempts.get(key);
        const startedAt=previous?previous.startedAt:this.markedSince(peer,endpoint,configHome);
        if(this.maintenanceExhausted(previous))continue;
        const trustRevision=trust.revision;
        const readinessProgress=JSON.stringify([this.hooks.progress(peer,endpoint),trustRevision]);
        const workProgress=this.stableProgress(peer,endpoint,trustRevision),stableRetry=!!(previous?.nativeWork||previous?.retryProgress!==undefined);
        const sameReadiness=previous?.readiness===readinessProgress;
        const sameWork=previous?.workProgress===workProgress;
        const failedRestart=!!(previous?.maintenanceResumeFailures&&previous.error);

        if(!failedRestart&&(stableRetry?!sameWork:!sameReadiness))this.readinessRetries.delete(key);
        const retry=this.readinessRetries.get(key),reevaluate=!!previous&&(stableRetry||sameReadiness)&&(!retry||this.now()>=retry.due);
        if(failedRestart&&retry&&this.now()<retry.due)continue;
        if(stableRetry&&!reevaluate)continue;
        let readiness:Awaited<ReturnType<Hooks['readiness']>>;
        let blockerEnded=false;
        try{
          if(previous?.blocker&&(stableRetry?sameWork:sameReadiness)){if(await ownedProcessState({pid:previous.blocker.pid,startedAt:previous.blocker.procStart})!=='dead')continue;blockerEnded=true;}
          if(sameReadiness&&!blockerEnded&&!reevaluate)continue;
          readiness=await this.hooks.readiness(peer,endpoint);
        }
        catch(error){
          const message=describeError(error);
          this.attempts.set(key,{peerId:peer.id,sessionId:peer.sessionId!,source:codexRuntimeRoute(endpoint),configHome,startedAt,progress:previous?.progress??'readiness_unknown',retryUsed:previous?.retryUsed,retryProgress:previous?.retryProgress,maintenanceResumeFailures:previous?.maintenanceResumeFailures,maintenanceResumeFailureRequestId:previous?.maintenanceResumeFailureRequestId,readiness:readinessProgress,workProgress,held:false,blocked:true,error:message,code:'hooks_readiness_unavailable'});this.saveAttempts();this.deferReadiness(key);
          if(previous?.error!==message)this.store.event('codex.hooks.readiness_held',{peerId:peer.id,error:message});
          continue;
        }
        if(this.hooks.paused())return;
        if(!this.store.membershipMatches(peer.id,membership))continue;
        if(!readiness.ready){
          const attempt:Attempt={peerId:peer.id,sessionId:peer.sessionId!,source:codexRuntimeRoute(endpoint),configHome,startedAt,progress:'native_work_pending',readiness:readinessProgress,held:false,phase:'preflight',workProgress,
            retryProgress:previous?.retryProgress,retryUsed:previous?.retryUsed,maintenanceResumeFailures:previous?.maintenanceResumeFailures,maintenanceResumeFailureRequestId:previous?.maintenanceResumeFailureRequestId,blocked:!!readiness.blocker&&this.workBlocked(readiness.blocker),error:readiness.error,code:readiness.code};
          if(readiness.blocker){
            if(previous?.nativeWork&&this.workIdentity(previous.nativeWork)!==this.workIdentity(readiness.blocker))this.readinessRetries.delete(key);
            this.setWork(attempt,readiness.blocker,previous);
          }
          this.attempts.set(key,attempt);this.saveAttempts();this.deferReadiness(key);
          continue;
        }
        const disk=this.trust.snapshot(configHome,peer.cwd);if(disk.trust!=='trusted')continue;
        const progress=JSON.stringify([this.hooks.progress(peer,endpoint),readiness.progress,disk.revision]);
        const identical=previous?.retryProgress!==undefined?previous.retryProgress===this.stableProgress(peer,endpoint,disk.revision):previous?.progress===progress&&!blockerEnded;
        const retryExpired=!!retry&&this.now()>=retry.resetAt;

        if(previous&&(previous.held||identical&&(!reevaluate||previous.retryUsed&&!retryExpired))){if(reevaluate)this.deferReadiness(key);continue;}
        if(retryExpired)this.readinessRetries.delete(key);
        const attempt:Attempt={peerId:peer.id,sessionId:peer.sessionId!,source:codexRuntimeRoute(endpoint),configHome,startedAt,progress,readiness:readinessProgress,retryUsed:identical&&!retryExpired,maintenanceResumeFailures:previous?.maintenanceResumeFailures,maintenanceResumeFailureRequestId:previous?.maintenanceResumeFailureRequestId,held:false,phase:'preflight',submitted:false,pausedBefore:peer.state==='paused'};this.attempts.set(key,attempt);
        this.activeRuntime=endpoint.runtimeId;
        try{
          const result=await this.hooks.restart(peer,endpoint,requestId=>{attempt.requestId=requestId;this.saveAttempts();},membership);
          if(result.restarted===false){this.attempts.delete(key);this.readinessRetries.delete(key);this.saveAttempts();continue;}
          if(result.restarted!==true){attempt.held=true;attempt.error=result.text;this.readinessRetries.delete(key);this.saveAttempts();break;}
          this.readinessRetries.delete(key);
          attempt.held=false;this.saveAttempts();

          this.reloadRecords();this.store.event('codex.hooks.refreshed',{peerId:peer.id,runtimeId:endpoint.runtimeId});
        }catch(error){
          if(!this.attempts.has(key))continue;
          this.recordMaintenanceFailure(attempt,error);
          attempt.held=(error as {restartPhase?:string}).restartPhase!=='before_stop';attempt.error=describeError(error);
          attempt.code=(error as {code?:string}).code;
          attempt.pausedByFailure=attempt.code==='restart_incomplete'&&attempt.pausedBefore===false&&this.store.peer(peer.id).pauseReason==='restart_incomplete';
          attempt.blocker=(error as {restartBlocker?:{pid:number;procStart:string;image?:string}}).restartBlocker;
          const nativeWork=(error as {nativeWorkBlocker?:CodexNativeWorkBlocker}).nativeWorkBlocker;
          if(nativeWork)this.setWork(attempt,nativeWork);
          attempt.blocked=!attempt.held&&this.workBlocked(nativeWork);
          if(!attempt.held){
            const committed=attempt.phase==='committing'||attempt.phase==='stopping';
            attempt.phase='preflight';attempt.workProgress=this.stableProgress(peer,endpoint,this.trust.snapshot(configHome,peer.cwd).revision);attempt.retryProgress=committed?attempt.workProgress:undefined;
            if(this.failureIdentity(previous)!==this.failureIdentity(attempt)){attempt.retryUsed=false;if(!previous?.maintenanceResumeFailures)this.readinessRetries.delete(key);}
          }
          if(!attempt.held&&(!attempt.blocker||attempt.retryProgress!==undefined))this.deferReadiness(key);else this.readinessRetries.delete(key);
          this.saveAttempts();
          this.store.event('codex.hooks.refresh_held',{peerId:peer.id,runtimeId:endpoint.runtimeId,phase:attempt.held?'unknown_or_after_stop':'before_stop',error:attempt.error});
          if(attempt.held)break;
        }finally{this.activeRuntime=undefined;this.hooks.changed(peer);}
      }
    }).finally(()=>{if(this.work===work)this.work=undefined;});
    this.work=work;this.hooks.track(work);
  }
  private deferReadiness(key:string):void{
    const previous=this.readinessRetries.get(key),delay=Math.min(60000,(previous?.delay??2500)*2);
    this.readinessRetries.set(key,{delay,due:this.now()+delay,resetAt:previous?.resetAt??this.now()+10*60_000});
  }
}
