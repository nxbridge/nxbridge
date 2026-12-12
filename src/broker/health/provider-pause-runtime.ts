import {createHash} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import type {RpcClient,RpcMessage} from '../../ipc/rpc.js';
import type {TurnHealth} from './turn-health.js';
import {readSessionProfile,sessionFile,type SessionProfile} from '../../hosts/codex/codex-session-profile.js';
import {ProviderPauses,providerPauseWaiting,providerPauseView,resetPause,type ProviderPause} from './provider-pause.js';
import {claudeMeasureHealthy,claudeMeasureReset,claudeTextReset,codexHealthy,codexRates,codexReset,codexSpendStopped,mergeCodexRates,
  readClaudeReset,type CodexRates} from '../../hosts/provider-reset-signals.js';

interface AccountProof {route:string;key:string;address:string;plan?:string;since?:number;unverified?:true;heldBeforeRefresh?:string[]}
interface RateObservation {at:number;merged:CodexRates;native?:string}
type NativeAccountRoute=Pick<Endpoint,'runtimeId'|'pid'|'procStart'>;
const nativeAccountRoute=(route:NativeAccountRoute|undefined):string|undefined=>
  route?.runtimeId||route?.pid&&route.procStart?JSON.stringify([route.runtimeId??null,route.pid,route.procStart]):undefined;
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const endpointScope=(peer:Peer,endpoint:Endpoint)=>fingerprint([peer.sessionId,endpoint.address,endpoint.epoch,endpoint.bindingEpoch,
  endpoint.runtimeId,endpoint.pid,endpoint.procStart]);
const authMode=(value:unknown)=>value==='chatgpt'||value==='chatgptAuthTokens'?'chatgpt':undefined;
const validAccountId=(value:unknown):value is string=>typeof value==='string'&&value.trim().length>0&&value.length<=256;
const rateBucket=(rate:CodexRates)=>rate.limitId??'codex';
const accountProofKey=(id:string)=>'providerPauseProof:'+id;
const recentRateAge=120000;


export class ProviderPauseRuntime {
  readonly ledger:ProviderPauses;
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly accountRefreshes=new Map<string,{peer:Peer;endpoint:Endpoint}>();
  private readonly recentRate=new Map<string,Map<string,RateObservation>>();
  private readonly recentClaude=new Map<string,string>();
  private readonly accountForPeer=new Map<string,AccountProof>();
  private readonly authRevision=new Map<string,number>();
  private readonly completions=new Map<string,{id:string;at:number}>();
  private readonly verifications=new Set<string>();
  private timer?:NodeJS.Timeout;
  private stopped=false;
  private lastPrune=0;

  constructor(private store:Store,private connect:(address:string)=>Promise<RpcClient>,private wake:()=>void,private now=Date.now){
    this.ledger=new ProviderPauses(store);
    this.ledger.migrateAgy();
    for(const key of this.store.settingKeys('providerPauseProof')){
      const proof=this.store.setting<AccountProof>(key);
      if(proof)this.accountForPeer.set(key.slice('providerPauseProof:'.length),proof);
    }
  }

  stop():void{this.stopped=true;clearTimeout(this.timer);}
  get pending():boolean{return this.jobs.size>0;}
  codexAccountPeers(address:string):string[]{
    return [...this.accountForPeer].filter(([,proof])=>proof.address===address).map(([id])=>id);
  }
  private endpoint(id:string):Endpoint|undefined{
    try{return this.store.endpoint(id);}catch(error){
      if((error as {code?:string}).code!=='ambiguous_endpoint')throw error;
    }
  }
  private launchScope(peer:Peer,endpoint:Endpoint):string{
    const observed=peer.host==='codex'?this.store.setting<{scope?:string}>('providerRetries:'+endpoint.address):undefined;
    return fingerprint([peer.sessionId,endpoint.configHome??null,endpoint.launchProfileId??null,observed?.scope??null]);
  }
  private current(peer:Peer,endpoint:Endpoint):boolean{
    if(this.stopped)return false;
    const active=this.endpoint(peer.id),actual=this.store.getPeer(peer.id);
    return !!actual&&!!active?.active&&endpointScope(actual,active)===endpointScope(peer,endpoint)&&!!this.store.cooperationFor(peer.id);
  }

  private lastProof(peer:Peer,endpoint?:Endpoint):AccountProof|undefined{
    const proof=this.accountForPeer.get(peer.id)??this.store.setting<AccountProof>(accountProofKey(peer.id));
    if(!proof)return;
    const route=endpoint??this.endpoint(peer.id);
    if(route?.active&&route.mode==='app-server'&&proof.route===endpointScope(peer,route))return proof;
  }
  private proof(peer:Peer,endpoint?:Endpoint):AccountProof|undefined{
    const value=this.lastProof(peer,endpoint);
    if(!value?.unverified)return value;
  }

  effective(peer:Peer):ProviderPause|undefined{
    const pause=this.ledger.member(peer.id),endpoint=pause?.launchKey&&peer.host!=='agy'?this.endpoint(peer.id):undefined;
    if(providerPauseWaiting(pause,this.now())&&(!pause?.launchKey||!endpoint||peer.host==='agy'||pause.launchKey===this.launchScope(peer,endpoint))&&
      !this.outsideBucket(peer,pause!))return pause;
    if(peer.host!=='codex')return;
    const proof=this.lastProof(peer);
    if(!proof)return;
    return this.sharedPauses(peer,proof).sort((a,b)=>(b.resumeAt??Infinity)-(a.resumeAt??Infinity))[0];
  }

  private liveAccountPauses(proof:AccountProof):ProviderPause[]{
    const now=this.now();
    return this.ledger.accounts(proof.key).filter(pause=>providerPauseWaiting(pause,now));
  }
  private sharedPauseApplies(peer:Peer,proof:AccountProof,pause:ProviderPause):boolean{
    return this.appliesWhileRefreshing(proof,pause)&&!this.outsideBucket(peer,pause);
  }
  private sharedPauses(peer:Peer,proof:AccountProof):ProviderPause[]{
    const bypass=this.store.setting<string[]>('providerPauseBypass:'+peer.id);
    return this.liveAccountPauses(proof).filter(pause=>!bypass?.includes(this.heldFact(pause))&&this.sharedPauseApplies(peer,proof,pause));
  }

  private sharedFact(pause:ProviderPause):string{return JSON.stringify([pause.accountKey,pause.reset?.bucketKey,pause.reset?.resetsAt,pause.kind]);}
  private heldFact(pause:ProviderPause):string{return JSON.stringify([this.sharedFact(pause),pause.observedAt,pause.resumeAt]);}
  private appliesWhileRefreshing(proof:AccountProof,pause:ProviderPause):boolean{
    return !proof.unverified||proof.heldBeforeRefresh?.includes(this.heldFact(pause))===true;
  }
  private outsideBucket(peer:Peer,pause:ProviderPause):boolean{
    const bucket=pause.reset?.bucketKey,model=peer.model?.toLowerCase();
    if(peer.host==='claude'&&bucket==='seven_day_opus')return !!model&&/\bclaude[- ]sonnet\b|^sonnet$/.test(model);
    if(peer.host==='claude'&&bucket==='seven_day_sonnet')return !!model&&/\bclaude[- ]opus\b|^opus$/.test(model);
    if(peer.host==='codex'&&bucket){
      const endpoint=this.endpoint(peer.id),modelObserved=endpoint?.modelObservation,proof=endpoint&&this.proof(peer,endpoint);
      if(!modelObserved?.model||modelObserved.sessionId!==peer.sessionId||!proof||!model||
        modelObserved.model.toLowerCase()!==model||model===bucket.toLowerCase()||(modelObserved.observedAt??0)<=pause.observedAt)return false;
      return this.store.settingKeys('codexAccountRateLimits:'+proof.key).some(key=>{
        const rate=this.store.setting<RateObservation>(key);
        return rate&&rate.at>pause.observedAt&&rate.merged.normalModelSlug?.toLowerCase()===model&&
          rateBucket(rate.merged)!==pause.reset?.windows?.[0]?.key.split(':')[0];
      });
    }
    return false;
  }

  waiting(peer:Peer):boolean{return this.verifications.has(peer.id)||!!this.effective(peer);}
  verifying(peer:Peer):boolean{return this.verifications.has(peer.id);}
  failureCovered(peer:Peer,turnId:string):boolean{
    const endpoint=this.endpoint(peer.id);
    if(endpoint&&this.ledger.failure(peer.id,endpointScope(peer,endpoint),turnId)?.covered)return true;
    if(this.ledger.member(peer.id)?.failureTurnId===turnId)return true;
    const proof=peer.host==='codex'&&this.proof(peer);
    return !!proof&&this.ledger.accounts(proof.key).some(pause=>pause.failureTurnId===turnId);
  }
  staleDeliveryPaused(peer:Peer,now:number,grace:number):boolean{
    if(this.waiting(peer))return true;
    const own=this.ledger.member(peer.id),proof=peer.host==='codex'&&this.lastProof(peer);
    const ended=(pause:ProviderPause|undefined)=>{
      const at=pause?.releasedAt??pause?.resumeAt;
      return at!==undefined&&at<=now&&now-at<grace;
    };
    return ended(own)||!!proof&&this.ledger.accounts(proof.key).some(pause=>this.appliesWhileRefreshing(proof,pause)&&ended(pause));
  }
  project(peer:Peer){
    const pause=this.effective(peer);
    return pause?providerPauseView(pause,this.store.incomingDeliveryCounts(peer.id).accepted):undefined;
  }

  rearm(peer:Peer):void{
    this.ledger.releaseMember(peer.id,this.now());
    this.completions.set(peer.id,{id:'',at:this.now()});
    const proof=peer.host==='codex'&&this.lastProof(peer);
    if(proof){
      const key='providerPauseBypass:'+peer.id,previous=this.store.setting<string[]>(key);

      const bypass=this.liveAccountPauses(proof).flatMap(pause=>{
        const fact=this.heldFact(pause);
        return previous?.includes(fact)||this.sharedPauseApplies(peer,proof,pause)?[fact]:[];
      });
      this.store.setSetting(key,bypass);
    }
    this.changed();
  }


  private arm(peer:Peer,endpoint:Endpoint,health:{turnId:string;at:number},reset:NonNullable<ProviderPause['reset']>,proof?:AccountProof):void{
    if(!this.current(peer,endpoint)||(this.completions.get(peer.id)?.at??-Infinity)>=health.at)return;
    const launchKey=this.launchScope(peer,endpoint),member=this.ledger.member(peer.id),account=proof&&this.ledger.account(proof.key,reset.bucketKey);
    const previous=account??(member?.launchKey===launchKey?member:undefined);
    const pause=resetPause(reset,health.at,launchKey,health.turnId,previous);
    if(!pause)return;
    Object.assign(pause,{model:peer.model,launchKey,...(reset.windowLabel==='spend_limit'?{kind:'spend_cap'}:{})});
    this.store.transaction(()=>{
      if(proof){
        this.ledger.setAccount(proof.key,{...pause,scope:'account',accountKey:proof.key});
        this.ledger.releaseMember(peer.id,this.now());
      }else this.ledger.setMember(peer.id,pause);
      if(providerPauseWaiting(pause,this.now()))this.ledger.recordFailure(peer.id,endpointScope(peer,endpoint),health.turnId,true);
    });
    if(proof)this.verifyOtherMembers(peer,proof);
    this.changed();
  }

  private terminal(peer:Peer,endpoint:Endpoint,health:TurnHealth,startedAt?:number):void{
    if(health.state!=='ready'||!['answer','completed','success','native-rollout'].includes(health.completion??''))return;
    const now=this.now(),at=health.lastEventAt;
    const completed=this.completions.get(peer.id);
    if(peer.host==='codex'&&completed?.id===health.turnId)return;
    if(!completed||at>completed.at)this.completions.set(peer.id,{id:health.turnId,at});
    const pause=this.ledger.member(peer.id);
    let released=false;
    if(pause&&!pause.released&&at>pause.observedAt){
      this.ledger.releaseMember(peer.id,now);released=true;
    }
    const proof=peer.host==='codex'&&this.proof(peer,endpoint);
    if(proof&&(startedAt??at)>=(proof.since??0)){

      const model=endpoint.modelObservation;
      const activeModel=startedAt!==undefined&&model&&model.sessionId===peer.sessionId&&model.observedAt!==undefined&&
        model.observedAt>=startedAt&&model.observedAt<=at?model.model?.toLowerCase():undefined;
      for(const pause of this.ledger.accounts(proof.key)){
        const bucket=pause.reset?.bucketKey;
        if(!providerPauseWaiting(pause,now)||at<=pause.observedAt||health.turnId===pause.failureTurnId||
          bucket&&activeModel!==bucket.toLowerCase())continue;
        this.ledger.releaseAccount(proof.key,bucket,now);released=true;
      }
    }
    if(released)this.changed();
  }

  observeClaude(peer:Peer,endpoint:Endpoint|undefined,health:TurnHealth|undefined):void{
    if(!endpoint||!health||!this.current(peer,endpoint))return;
    if(health.state==='ready'){this.terminal(peer,endpoint,health);return;}
    if(health.state!=='failed'||this.now()-health.lastEventAt>recentRateAge||this.jobs.has(peer.id))return;
    if(health.providerResetDisqualified||!health.providerReset&&typeof endpoint.nativeSession?.transcriptPath!=='string'&&
      !health.claudeRateLimits&&!claudeTextReset(health.error,health.lastEventAt))return;
    const fact=JSON.stringify([endpointScope(peer,endpoint),health.turnId,health.lastEventAt]);
    if(this.recentClaude.get(peer.id)===fact)return;
    this.recentClaude.set(peer.id,fact);
    this.run(peer.id,async()=>{
      const file=endpoint.nativeSession?.transcriptPath,at=health.lastEventAt;
      const transcript=typeof file==='string'&&peer.sessionId?await readClaudeReset(file,peer.sessionId,at):undefined;
      if(transcript?.disqualified||health.providerResetDisqualified)return;
      const text=health.error;
      const measure=(health.providerFailureKind==='rate_limit'||health.providerFailureKind==='billing_error')&&
        health.claudeRateLimits&&Math.abs(health.claudeRateLimits.at-at)<=30000?claudeMeasureReset(health.claudeRateLimits.windows,at):undefined;
      const reset=transcript?.reset??health.providerReset??measure??claudeTextReset(text,at);
      if(reset)this.arm(peer,endpoint,{turnId:health.turnId,at},reset);
    },true);
  }

  observeClaudeMeasure(peer:Peer,endpoint:Endpoint,health:TurnHealth):void{
    const proof=health.claudeRateLimits,pause=this.ledger.member(peer.id);
    if(this.current(peer,endpoint)&&proof&&pause?.reset?.windows&&proof.at>pause.observedAt&&
      pause.launchKey===this.launchScope(peer,endpoint)&&claudeMeasureHealthy(proof.windows,pause.reset.windows)){
      this.ledger.releaseMember(peer.id,this.now());this.changed();
    }
  }

  private rememberRate(address:string,raw:CodexRates,at:number,native:string):void{
    const byBucket=this.recentRate.get(address)??new Map<string,RateObservation>();
    this.recentRate.set(address,byBucket);
    const key=rateBucket(raw),prior=byBucket.get(key);
    if(byBucket.size>=32&&!byBucket.has(key))byBucket.delete(byBucket.keys().next().value!);
    byBucket.set(key,{at,native,merged:mergeCodexRates(prior?.native===native&&at-prior.at<=recentRateAge?prior.merged:undefined,raw)});
  }

  observeCodexAccount(address:string,message:RpcMessage,peers:readonly {peer:Peer;endpoint:Endpoint}[],runtime?:NativeAccountRoute):void{
    if(this.stopped)return;
    const at=this.now(),params=message.params??{};
    const origin=nativeAccountRoute(runtime);
    const routed=origin?peers.filter(({endpoint})=>nativeAccountRoute(endpoint)===origin):peers;
    if(message.method==='account/rateLimits/updated'){
      const raw=codexRates(params.rateLimits),routes=new Set(routed.map(({endpoint})=>nativeAccountRoute(endpoint)));
      const native=origin??(routes.size===1?[...routes][0]:undefined);
      if(native)this.rememberRate(address,raw,at,native);
      for(const {peer,endpoint} of routed){
        const proof=this.proof(peer,endpoint);
        if(proof)this.provenRates(proof,raw,at);
      }
      return;
    }
    if(message.method!=='account/updated')return;
    this.recentRate.delete(address);
    this.authRevision.set(address,(this.authRevision.get(address)??0)+1);
    for(const {peer,endpoint} of routed){
      const prior=this.lastProof(peer,endpoint);
      const mode=authMode(params.authMode)??(params.authMode===undefined&&prior?'chatgpt':undefined);
      if(!mode){
        this.accountRefreshes.delete(peer.id);
        this.accountForPeer.delete(peer.id);
        this.store.deleteSetting(accountProofKey(peer.id));
        continue;
      }
      if(validAccountId(params.accountId)&&prior){
        const key=fingerprint([mode,params.accountId]);
        this.setProof(peer,endpoint,key,params.planType);
        if(key===prior.key&&params.planType===prior.plan)continue;
      }else if(prior){

        const heldBeforeRefresh=this.sharedPauses(peer,prior).map(pause=>this.heldFact(pause));
        this.saveProof(peer.id,{...prior,unverified:true,heldBeforeRefresh});
      }
      if(prior||this.jobs.has(peer.id)){
        this.accountRefreshes.set(peer.id,{peer,endpoint});
        this.refreshAccount(peer.id);
      }
    }
  }

  private setProof(peer:Peer,endpoint:Endpoint,key:string,plan:unknown):AccountProof{
    const prior=this.lastProof(peer,endpoint),since=prior?.key===key?prior.since??this.now():this.now();
    const proof={route:endpointScope(peer,endpoint),key,address:endpoint.address,since,...(typeof plan==='string'?{plan}:{})};
    this.saveProof(peer.id,proof);
    return proof;
  }
  private saveProof(id:string,proof:AccountProof):void{
    this.accountForPeer.set(id,proof);
    this.store.setSetting(accountProofKey(id),proof);
  }
  private refreshAccount(id:string):void{
    const request=this.accountRefreshes.get(id);
    if(!request||this.jobs.has(id)||this.stopped)return;
    this.accountRefreshes.delete(id);
    this.run(id,async()=>{
      await this.readCodexAccount(request.peer,request.endpoint,true);
      this.changed();
    });
  }

  private verifyOtherMembers(subject:Peer,shared:AccountProof):void{

    const live=this.store.peers().filter(peer=>peer.id!==subject.id&&peer.host==='codex'&&peer.enabled!==false&&peer.sessionId&&
      this.store.cooperationFor(peer.id)&&!this.proof(peer));
    for(const peer of live.slice(0,12)){
      const endpoint=this.endpoint(peer.id);
      if(endpoint?.active&&endpoint.mode==='app-server')this.run(peer.id,async()=>{
        const native=await this.readCodexAccount(peer,endpoint,false);
        if(native.proof?.key===shared.key)this.changed();
      });
    }
  }

  private provenRates(proof:AccountProof,raw:CodexRates,at:number):void{
    const key='codexAccountRateLimits:'+proof.key+':'+rateBucket(raw);
    const prior=this.store.setting<RateObservation>(key);
    this.store.setSetting(key,{at,merged:mergeCodexRates(prior?.merged,raw)});
    for(const pause of this.ledger.accounts(proof.key))
      if(providerPauseWaiting(pause,at)&&pause.reset&&at>pause.observedAt&&codexHealthy(raw,pause.reset,at)){
        this.ledger.releaseAccount(proof.key,pause.reset.bucketKey,at);this.changed();
      }
  }

  private async readCodexAccount(peer:Peer,endpoint:Endpoint,allowRead:boolean,profile?:SessionProfile):Promise<{official:boolean;proof?:AccountProof;rates?:CodexRates}>{
    const failed={official:false},revision=this.authRevision.get(endpoint.address);
    if(!this.current(peer,endpoint)||endpoint.mode!=='app-server')return failed;
    const rpc=await this.connect(endpoint.address);
    if(!this.current(peer,endpoint))return failed;
    const [config,result]=await Promise.all([
      rpc.request('config/read',{cwd:peer.cwd},{timeout:2000}),
      rpc.request('account/read',{refreshToken:false},{timeout:2000}),
    ]);
    if(!this.current(peer,endpoint)||this.authRevision.get(endpoint.address)!==revision)return failed;
    const settings=config?.config,provider=settings?.model_provider??'openai',sessionProvider=profile?.settings.modelProvider??profile?.meta.model_provider;
    if(!settings||provider!=='openai'||sessionProvider&&sessionProvider!=='openai'||settings.openai_base_url||
      settings.model_providers?.openai?.base_url||result?.account?.type!=='chatgpt')return failed;
    const account=result.account,plan=account.planType;
    let identity=account.accountId??result.accountId;
    let rates;
    if(allowRead||!validAccountId(identity)){
      const observed=await rpc.request('account/rateLimits/read',{}, {timeout:2500}).catch(()=>undefined);
      if(!this.current(peer,endpoint)||this.authRevision.get(endpoint.address)!==revision)return failed;
      if(observed){
        if(validAccountId(identity)&&validAccountId(observed.accountId)&&observed.accountId!==identity)return failed;
        identity=observed.accountId??identity;
        rates=codexRates(observed.rateLimits);
        if(validAccountId(identity)){
          const proof=this.setProof(peer,endpoint,fingerprint(['chatgpt',identity]),plan),at=this.now();

          if(allowRead)this.provenRates(proof,rates,at);
          if(allowRead&&observed.ordinaryUsageAllowed===true&&observed.accountId===identity)for(const pause of this.ledger.accounts(proof.key))
            if(providerPauseWaiting(pause,at)&&at>pause.observedAt){
              this.ledger.releaseAccount(proof.key,pause.reset?.bucketKey,at);this.changed();
            }
          return{official:true,proof,rates};
        }
      }
    }
    return{official:true,...(validAccountId(identity)?{proof:this.setProof(peer,endpoint,fingerprint(['chatgpt',identity]),plan)}:{})};
  }

  observeCodex(peer:Peer,endpoint:Endpoint,turn:any):void{
    if(!this.current(peer,endpoint)||typeof turn?.id!=='string')return;
    const at=typeof turn.completedAt==='number'?turn.completedAt*1000:this.now();
    if(turn.status==='completed'){
      if(turn.error||!Number.isFinite(at)||at>this.now())return;
      const startedAt=Number.isSafeInteger(turn.startedAt)&&turn.startedAt>0?turn.startedAt*1000:undefined;
      if(startedAt!==undefined&&startedAt>at)return;
      this.terminal(peer,endpoint,{turnId:turn.id,lastEventAt:at,state:'ready',completion:'completed',lastProgressAt:at,tools:[]},startedAt);
      return;
    }
    if(turn.status!=='failed'||turn.error?.codexErrorInfo!=='usageLimitExceeded'||this.now()-at>recentRateAge)return;
    const route=endpointScope(peer,endpoint);
    if(this.jobs.has(peer.id)||this.ledger.failure(peer.id,route,turn.id))return;
    const proof=this.proof(peer,endpoint);
    if(this.ledger.member(peer.id)?.failureTurnId===turn.id||proof&&this.ledger.accounts(proof.key).some(pause=>pause.failureTurnId===turn.id))return;

    this.ledger.recordFailure(peer.id,route,turn.id);
    const nativeScope=nativeAccountRoute(endpoint);
    const notifications=[...this.recentRate.get(endpoint.address)?.values()??[]]
      .filter(rate=>nativeScope&&rate.native===nativeScope&&Math.abs(rate.at-at)<=recentRateAge);
    const revision=this.authRevision.get(endpoint.address);
    this.run(peer.id,async()=>{
      const file=endpoint.nativeSession?.transcriptPath??(endpoint.configHome&&sessionFile(endpoint.configHome,peer.sessionId!));
      const profile=await readSessionProfile(file,peer.sessionId!,{deadline:performance.now()+2000}).catch(()=>undefined);
      const native=await this.readCodexAccount(peer,endpoint,false,profile);
      if(!native.official||this.authRevision.get(endpoint.address)!==revision)return;
      const rollout=profile?.verified&&profile.complete&&profile.rateLimits&&Math.abs(profile.rateLimits.at-at)<=recentRateAge?profile.rateLimits.value:undefined;
      const modelRefusal=typeof turn.error.message==='string'&&/^You've hit your usage limit for\s/i.test(turn.error.message);
      const sources=[...notifications.map(rate=>rate.merged),...(rollout?[rollout]:[]),...(native.rates?[native.rates]:[])]
        .filter(rate=>rate.normalModelSlug?rate.normalModelSlug.toLowerCase()===peer.model?.toLowerCase():!modelRefusal&&rateBucket(rate)==='codex');
      if(sources.some(codexSpendStopped))return;
      const exact=sources.flatMap(rates=>{
        const reset=codexReset(turn.error,rates,at);
        return reset?.precision==='exact'?[{reset,scopeProven:reset.bucketKey?!!rates.limitId:rates.limitId==='codex'}]:[];
      }).sort((a,b)=>b.reset.resetsAt-a.reset.resetsAt)[0];
      const reset=exact?.reset??codexReset(turn.error,undefined,at);
      if(reset)this.arm(peer,endpoint,{turnId:turn.id,at},reset,exact?.scopeProven?native.proof:undefined);
    },true);
  }

  private run(id:string,work:()=>Promise<void>,verify=false):void{
    if(this.stopped||this.jobs.has(id))return;
    if(verify)this.verifications.add(id);
    const job=Promise.resolve().then(work).catch(()=>{}).finally(()=>{
      this.jobs.delete(id);
      this.refreshAccount(id);
      if(verify){this.verifications.delete(id);if(!this.stopped)this.wake();}
    });
    this.jobs.set(id,job);
  }

  changed():void{if(!this.stopped){this.tick();this.wake();}}
  tick():void{
    if(this.stopped)return;
    const now=this.now();
    let next=Infinity;
    for(const family of ['providerPause','providerPauseAccount'])for(const key of this.store.settingKeys(family)){
      const pause=this.store.setting<ProviderPause>(key);
      if(pause&&!pause.released&&pause.resumeAt!==undefined&&pause.resumeAt>now)next=Math.min(next,pause.resumeAt);
    }
    clearTimeout(this.timer);
    if(Number.isFinite(next)){
      this.timer=setTimeout(()=>{this.tick();this.wake();},Math.min(next-now,3600000));this.timer.unref();
    }
    if(now-this.lastPrune>3600000){
      this.lastPrune=now;
      const members=new Set(this.store.peers().filter(peer=>this.store.cooperationFor(peer.id)).map(peer=>peer.id)),accounts=new Set<string>();
      for(const id of members){
        const peer=this.store.getPeer(id),proof=peer&&this.proof(peer);
        if(proof)accounts.add(proof.key);
      }
      for(const map of [this.accountForPeer,this.recentClaude,this.completions])for(const key of map.keys())if(!members.has(key))map.delete(key);
      this.ledger.prune(accounts,now);
    }
  }
}
