import { randomUUID } from 'node:crypto';
import type { Store } from '../storage/store.js';
import type {PatrolReads} from '../hosts/codex/codex-patrol-reads.js';
import type {CodexSubagentCheckpoint,CodexSubagentReadOptions} from '../hosts/codex/codex-subagent-read.js';
import type { Endpoint, Peer } from '../types.js';
import { captureCodexSubagentReadFloor, codexSubagentDurable, codexSubagentProofCurrent, readCodexSubagentContinuation,
  type CodexSubagentContinuation, type CodexSubagentReadFloor } from '../hosts/codex/codex-subagent-read.js';
import { CODEX_WAKE_RETRY_MS, CodexWakeSignals, codexWakeScope, type WakeBudget, type WakeReservation } from '../hosts/codex/codex-wake.js';
import { HEALTH_UNVERIFIED_MS } from './health/notice-policy.js';
import {due,freezeBatch,pruneBatches,rememberBudget,restoreBatches,selectBatch,type BatchItem,type ChildBatches} from './subagent-batches.js';

export type WakeChannel=string|{channel:'native'|'queue';batchId:string};
interface Completion extends BatchItem {key:string;agentId:string;childTurnId:string;agentPath?:string;floor?:CodexSubagentReadFloor}
interface Wake {id:string;channel:string;state:'submitting'|'submitted'|'queued'|'unknown';at:number;own:boolean;keys:string[];batchId?:string;turnId?:string;
  hook?:{rejected:boolean;turnId?:string;ended?:true}}
interface Ledger extends ChildBatches {
  seen:string[];seenScope?:string;pending:Completion[];wake?:Wake;
  unclosed?:{id:string;turnId?:string;accepted?:true}[];
  restart?:{source:string;epoch:string};
}
export interface ChildRefreshProof {current():boolean;turns:string[]}
const candidatesOf=(value:Ledger)=>value.pending.flatMap(({key,agentId,agentPath,childTurnId,floor})=>
  floor?[{key,agentId,agentPath,childTurnId,floor}]:[]);
const key=(peerId:string)=>'subagentCompletions:'+peerId;
const seenKey=(peerId:string,scope:string,identity:string)=>'subagentCompletionSeen:'+peerId+':'+JSON.stringify([scope,identity]);
export const SUBAGENT_PROGRESS_STALE_MS=15*60_000;
export type SubagentObservationState='running'|'checking'|'stale'|'ended'|'unknown';
interface Observation {scope:string;proof:CodexSubagentContinuation;continued:ReadonlySet<string>;openTurnId?:string;closedTurnId?:string;closedAt?:number;lastProgressAt?:number}
type WakeHookRelease=(()=>void)&{current():boolean};
interface EvidenceHold {
  scope:string;turnId?:string;scanning?:Set<string>;more?:boolean;unchecked?:{until:number;keys:ReadonlySet<string>};
}


export class SubagentCompletions {
  private inFlight=new Map<string,string>();
  private wakeHooks=new Map<string,{deadline:number}>();
  private observations=new Map<string,Observation>();
  private evidenceHolds=new Map<string,EvidenceHold>();
  private startedAt=Date.now();
  constructor(private store:Store,private restartSource?:(peer:Peer,endpoint:Endpoint)=>string|undefined,
    private signals=new CodexWakeSignals(store)){}

  recoverBatches():void{
    for(const name of this.store.settingKeys('subagentCompletions')){
      const saved=this.store.setting<Ledger>(name);
      if(!saved?.pending.length&&!saved?.wake?.hook&&!saved?.wake?.own&&!saved?.unclosed?.length)continue;

      const missing=!saved.batchId&&saved.pending.some(item=>due(item)&&!item.batch);
      if(missing)saved.batchId=(saved.wake?.keys.length?saved.wake.batchId:undefined)??randomUUID();
      const value=restoreBatches(saved);
      if(this.recoverReceipt(name.slice('subagentCompletions:'.length),value)||missing)this.store.setSetting(name,value);
    }
  }
  private recoverSubmission(value:Ledger,retry:WakeReservation):boolean{
    if(retry.scope!==value.scope)return false;

    const wake=value.wake,bound=wake&&wake.batchId===retry.anchor&&wake.id===retry.children;
    const partial=bound&&wake.state==='submitting'&&wake.keys.length>0;
    let changed=rememberBudget(value,retry,partial);

    if(retry.completed&&retry.turnId&&value.unclosed){
      const index=value.unclosed.findIndex(item=>item.id===retry.children&&item.turnId===retry.turnId);
      if(index>=0){value.unclosed.splice(index,1);changed=true;}
    }

    if(!bound||!retry.turnId||this.inFlight.has(wake.id))return changed;
    if(retry.completed)delete value.wake;
    else if(partial){wake.turnId=retry.turnId;wake.state='submitted';}
    else return changed;
    return true;
  }
  private recoverReceipt(peerId:string,value:Ledger):boolean{
    const retry=this.signals.status(peerId);
    let changed=false;
    if(retry?.scope===value.scope){

      if(value.batchId===retry.anchor)freezeBatch(value,retry.anchor,value.pending.filter(due));
      changed=this.recoverSubmission(value,retry);
    }

    if(value.wake?.hook)this.releaseWake(value);
    else if(!changed)return false;
    pruneBatches(value);
    return true;
  }
  private restored(peerId:string,value:Ledger,onRecovered?:()=>void):Ledger{
    restoreBatches(value);

    if(value.wake?.hook&&!this.inFlight.has(value.wake.id)&&this.recoverReceipt(peerId,value))onRecovered?.();
    return value;
  }
  prune(peers:ReadonlyMap<string,unknown>):void{
    for(const id of this.observations.keys())if(!peers.has(id))this.observations.delete(id);
    for(const id of this.evidenceHolds.keys())if(!peers.has(id))this.evidenceHolds.delete(id);
  }

  private holdsWakeLease(wake:Wake|undefined):boolean{return wake?.own===true&&(this.inFlight.has(wake.id)||Date.now()-wake.at<CODEX_WAKE_RETRY_MS);}
  private scope(peer:Peer):string|undefined{
    const current=this.store.getPeer(peer.id);
    if(current?.host!=='codex'||!['root','fork'].includes(current.kind)||!current.sessionId||current.sessionId!==peer.sessionId)return;
    const room=this.store.cooperationFor(peer.id),endpoint=this.store.endpoint(peer.id),binding=this.store.bindings.current(peer.id);
    if(!room||!endpoint?.active||endpoint.pendingContext||binding?.transitioning)return;
    return codexWakeScope(current,endpoint,room);
  }
  context(peer:Peer):string|undefined{return this.scope(peer);}
  holdWakeHook(peer:Peer,scope:string,deadline:number):WakeHookRelease|undefined{
    const key=JSON.stringify([peer.id,scope]);
    if(performance.now()>=deadline||this.wakeHookPending(peer,scope))return;
    const hold={deadline};this.wakeHooks.set(key,hold);

    return Object.assign(()=>{if(this.wakeHooks.get(key)===hold)this.wakeHooks.delete(key);},
      {current:()=>this.wakeHooks.get(key)===hold&&performance.now()<deadline});
  }
  wakeHookPending(peer:Peer,scope?:string):boolean{
    if(!this.wakeHooks.size)return false;
    scope??=this.scope(peer);
    const hold=scope===undefined?undefined:this.wakeHooks.get(JSON.stringify([peer.id,scope]));
    return !!hold&&performance.now()<hold.deadline;
  }
  private recent(at:number|undefined):boolean{const now=Date.now();return at!==undefined&&at<=now&&now-at<SUBAGENT_PROGRESS_STALE_MS;}
  private evidenceChecking(peer:Peer,scope:string):boolean{
    const hold=this.evidenceHolds.get(peer.id);
    return !!hold&&hold.scope===scope&&(!!hold.more||!!hold.scanning?.size||!!hold.unchecked&&Date.now()<hold.unchecked.until);
  }
  private wakeCandidates(peer:Peer,value:Ledger,includeExhausted=false):Completion[]{
    const observation=this.observations.get(peer.id),continued=observation?.scope===value.scope&&observation.openTurnId&&this.recent(observation.lastProgressAt)?observation.continued:undefined;
    const saved=this.evidenceHolds.get(peer.id),hold=saved?.scope===value.scope?saved:undefined;
    return value.pending.filter(completion=>(includeExhausted?!completion.notified:due(completion))&&!continued?.has(completion.key)
      &&!hold?.scanning?.has(completion.key)&&!hold?.unchecked?.keys.has(completion.key));
  }

  prepareRestart(peer:Peer,endpoint:Endpoint):void{
    if(!endpoint.runtimeId||peer.owner!=='nxbridge')return;
    const value=this.get(peer);if(!value)return;
    if(this.refreshBlock(peer,value))return;
    value.restart={source:endpoint.runtimeId,epoch:endpoint.epoch};
    this.store.setSetting(key(peer.id),value);
  }

  private save(peer:Peer,value:Ledger,receipt?:{ids:string[];turnId?:string}):void{
    delete value.restart;
    pruneBatches(value,value.wake?.state==='submitting'?value.wake.batchId:undefined);
    if(!receipt)return this.store.setSetting(key(peer.id),value);
    this.store.transaction(()=>{
      this.signals.childReceipt(peer.id,value.scope,receipt.ids,receipt.turnId);
      this.store.setSetting(key(peer.id),value);
    });
  }
  cancelRestart(peer:Peer,endpoint:Endpoint):void{
    const value=this.store.setting<Ledger>(key(peer.id));
    if(value?.restart&&value.restart.source===endpoint.runtimeId&&value.restart.epoch===endpoint.epoch)this.save(peer,value);
  }
  private resumed(peer:Peer,scope:string,value:Ledger,source?:string):Ledger|undefined{
    const restart=value.restart;
    if(!restart||peer.owner!=='nxbridge'||!peer.sessionId||this.scope(peer)!==scope)return;
    const endpoint=this.store.endpoint(peer.id),member=this.store.cooperationFor(peer.id);
    if(!member||endpoint?.mode!=='app-server'||endpoint.daemon||!endpoint.runtimeId||endpoint.runtimeId===restart.source||
      endpoint.managedSessionId!==peer.sessionId||codexWakeScope(peer,{...endpoint,epoch:restart.epoch},member)!==value.scope||
      (source??this.restartSource?.(peer,endpoint))!==restart.source)return;
    value.seenScope??=value.scope;value.scope=scope;
    for(const batch of value.batches??[])if(batch.retry)batch.retry.scope=scope;
    if(value.retry)value.retry.scope=scope;
    delete value.restart;delete value.wake;delete value.unclosed;
    return value;
  }
  verifiedRestart(peer:Peer,source:string|undefined):void{
    if(!source)return;
    const value=this.store.setting<Ledger>(key(peer.id)),scope=value?.restart&&this.scope(peer);
    if(value&&scope&&this.resumed(peer,scope,value,source))this.store.setSetting(key(peer.id),value);
  }
  private get(peer:Peer,scope?:string,onRecovered?:()=>void):Ledger|undefined{
    const value=this.store.setting<Ledger>(key(peer.id));
    if(!value)return;
    scope??=this.scope(peer);
    if(!scope)return;
    const current=this.restored(peer.id,value,onRecovered);
    return current.scope===scope?current:this.resumed(peer,scope,current);
  }
  private draft(peer:Peer,scope:string):{value:Ledger;previous?:Ledger}{
    const saved=this.store.setting<Ledger>(key(peer.id));
    const value=saved&&(saved.scope===scope?saved:this.resumed(peer,scope,saved));
    return value?{value:this.restored(peer.id,value)}:{value:{scope,seen:[],pending:[]},previous:saved};
  }
  private migrateSeen(peerId:string,value:Ledger|undefined):void{
    if(!value?.seen?.length)return;
    for(const identity of value.seen)this.store.setSetting(seenKey(peerId,value.seenScope??value.scope,identity),true);

    value.seen=[];
  }
  record(peer:Peer,agentId:string,childTurnId:unknown,agentPath:unknown,file:unknown,rememberParent?:()=>void):void{
    const scope=this.scope(peer);if(!scope||typeof childTurnId!=='string'||!childTurnId)return;
    const {value,previous}=this.draft(peer,scope),identity=JSON.stringify([agentId,childTurnId]),seen=seenKey(peer.id,value.seenScope??scope,identity);
    if(value.seen?.includes(identity)||this.store.setting(seen))return;
    const floor=captureCodexSubagentReadFloor(file,peer.sessionId!);
    value.pending.push({key:identity,agentId,childTurnId,...(typeof agentPath==='string'?{agentPath}:{}),...(floor?{floor}:{})});
    const hold=this.evidenceHolds.get(peer.id);
    if(floor&&hold?.scope===scope)(hold.scanning??=new Set()).add(identity);

    if(value.wake&&!value.wake.own&&!this.inFlight.has(value.wake.id)&&Date.now()-value.wake.at>=CODEX_WAKE_RETRY_MS)delete value.wake;
    value.batchId??=randomUUID();if(value.wake){value.wake.own=true;value.wake.batchId??=value.batchId;}
    this.store.transaction(()=>{
      this.migrateSeen(peer.id,previous);
      this.migrateSeen(peer.id,value);
      this.store.setSetting(seen,true);
      this.save(peer,value);
      if(floor)rememberParent?.();
      this.store.event('subagent.completed',{peerId:peer.id,agentId,childTurnId,batchId:value.batchId});
    });
  }
  async settle(peer:Peer,file:unknown,parentTurnId:unknown):Promise<void>{
    const value=this.get(peer);if(!value||typeof parentTurnId!=='string'||!peer.sessionId)return;
    this.completedWake(peer,value.scope,parentTurnId);
    await this.observe(peer,file,parentTurnId);
  }
  wakeTurn(peer:Peer,scope:string):string|undefined{return this.get(peer,scope)?.wake?.turnId;}
  wakeTurns(peer:Peer,scope?:string):string[]{
    const value=this.get(peer,scope);
    if(!value)return[];
    const turns=value.unclosed?.flatMap(item=>item.turnId?[item.turnId]:[])??[];
    if(value.wake?.own&&value.wake.turnId)turns.push(value.wake.turnId);
    return turns;
  }
  completedWake(peer:Peer,scope:string,turnId:string):void{
    const value=this.get(peer,scope);
    if(!value)return;
    const wake=value.wake,closed=value.unclosed?.filter(item=>item.turnId===turnId)??[];
    if(wake&&(wake.turnId??wake.hook?.turnId)===turnId){

      if(this.inFlight.has(wake.id)){
        if(wake.hook)wake.hook.ended=true;
      }else delete value.wake;
      closed.push(wake);
    }
    if(!closed.length)return;
    if(value.unclosed)value.unclosed=value.unclosed.filter(item=>item.turnId!==turnId);
    this.save(peer,value,{ids:closed.map(item=>item.id)});
  }
  private history(peer:Peer,patrol?:PatrolReads):CodexSubagentReadOptions{
    const key='codexChildScan:'+peer.id;
    return{patrol,checkpoint:()=>this.store.setting<CodexSubagentCheckpoint>(key)??undefined,
      save:checkpoint=>{
        if(this.store.getPeer(peer.id)?.sessionId===peer.sessionId)this.store.setSetting(key,checkpoint);
      }};
  }
  inStartupGrace():boolean{return Date.now()-this.startedAt<HEALTH_UNVERIFIED_MS;}
  scanning(peer:Peer):boolean{
    const hold=this.evidenceHolds.get(peer.id);
    return !!hold?.more&&hold.scope===this.scope(peer);
  }

  async observe(peer:Peer,file:unknown,parentTurnId?:string,patrol?:PatrolReads):Promise<void>{
    const before=this.get(peer);
    if(before?.seen?.length)this.store.transaction(()=>{this.migrateSeen(peer.id,before);this.save(peer,before);});
    if(!before?.pending.length||!peer.sessionId){this.observations.delete(peer.id);this.evidenceHolds.delete(peer.id);return;}
    const scope=before.scope,candidates=candidatesOf(before);
    const previousHold=this.evidenceHolds.get(peer.id),prior=previousHold?.scope===scope?previousHold:undefined;
    const turnId=parentTurnId??prior?.turnId;
    const scanning=new Set(candidates.map(candidate=>candidate.key));
    const hold:EvidenceHold={scope,turnId,scanning,more:prior?.more,unchecked:prior?.unchecked};
    if(candidates.length)this.evidenceHolds.set(peer.id,hold);
    const proof=await readCodexSubagentContinuation(file,peer.sessionId,candidates,this.history(peer,patrol));
    const currentHold=this.evidenceHolds.get(peer.id);
    const value=this.get(peer);if(!value||value.scope!==scope||candidates.length&&currentHold!==hold)return;
    if(!value.pending.length){
      this.observations.delete(peer.id);
      if(currentHold===hold)this.evidenceHolds.delete(peer.id);
      return;
    }
    if(currentHold===hold)hold.more=proof.scanning;
    if(currentHold===hold&&!proof.scanning){
      const keys=new Set(value.pending.filter(completion=>proof.unchecked?.has(completion.key)&&due(completion)).map(completion=>completion.key));
      for(const candidate of candidates)scanning.delete(candidate.key);
      if(!scanning.size)hold.scanning=undefined;
      if(keys.size){

        const now=Date.now(),existing=prior?.unchecked;
        hold.unchecked={until:existing?.until??now+HEALTH_UNVERIFIED_MS,keys};
      }else{
        hold.unchecked=undefined;
        if(!hold.scanning)this.evidenceHolds.delete(peer.id);
      }
    }

    if(!proof.verified||!codexSubagentProofCurrent(proof,file))return;
    const priorCount=value.pending.length;
    const stoppedTurn=currentHold?.scope===scope?currentHold.turnId:turnId;
    value.pending=value.pending.filter(completion=>{
      const legacy=proof.legacy?.get(completion.key);
      return !proof.read.has(completion.key)&&!(legacy&&(legacy.completed||legacy.turnId===stoppedTurn&&legacy.turnId===proof.openTurnId));
    });
    const previous=this.observations.get(peer.id);
    if(value.pending.length)this.observations.set(peer.id,{scope,proof,continued:proof.continued,openTurnId:proof.openTurnId,closedTurnId:proof.closedTurnId,
      closedAt:proof.closedTurnId?(previous?.scope===scope&&previous.closedTurnId===proof.closedTurnId?previous.closedAt:Date.now()):undefined,lastProgressAt:proof.lastProgressAt});
    else this.observations.delete(peer.id);
    const readCount=priorCount-value.pending.length;
    const settledWake=!!proof.openTurnId&&this.recent(proof.lastProgressAt)&&value.wake?.turnId===proof.openTurnId;
    if(!readCount&&!settledWake)return;

    if(settledWake)this.releaseWake(value);
    this.save(peer,value);
    if(readCount)this.store.event('subagent.results_read',{peerId:peer.id,count:readCount});
  }

  private refreshBlock(peer:Peer,value:Ledger|undefined):'children'|'child_unverified'|undefined{
    if(this.wakeHookPending(peer,value?.scope)||[...this.inFlight.values()].includes(peer.id))return'children';
    if(!value)return;
    if(this.holdsWakeLease(value.wake))return'children';
    if(value.pending.some(item=>!item.floor))return'child_unverified';
    if(this.evidenceChecking(peer,value.scope))return'children';
    if(value.exhaustedUnverified||value.unclosed?.some(item=>!item.turnId)||value.wake?.own&&
      (value.wake.state!=='submitted'||!value.wake.turnId))return'child_unverified';
    if(value.pending.some(due)){
      const unchecked=this.evidenceHolds.get(peer.id)?.unchecked;
      return unchecked?.keys.size?'child_unverified':'children';
    }
  }

  requiresSettlement(peer:Peer):boolean{
    const value=this.get(peer);
    return !!(value?.pending.length||value?.wake?.own||value?.unclosed?.length||this.refreshBlock(peer,value));
  }

  hasOpenSubmission(peer:Peer,scope?:string):boolean{
    if([...this.inFlight.values()].includes(peer.id)||this.wakeHookPending(peer,scope))return true;
    const value=this.get(peer,scope);
    return !!(value&&(value.wake?.own||value.unclosed?.length));
  }
  refreshWait(peer:Peer):'children'|'child_unverified'|undefined{
    const value=this.get(peer),block=this.refreshBlock(peer,value);
    if(block||!value?.pending.length)return block;
    const observed=this.observations.get(peer.id);
    if(observed?.scope!==value.scope||value.pending.some(item=>!codexSubagentDurable(observed.proof,item.key)))return'child_unverified';
  }

  async verifyRefresh(peer:Peer,file:unknown):Promise<ChildRefreshProof|undefined>{
    const value=this.get(peer);
    if(this.refreshBlock(peer,value)||!peer.sessionId)return;
    const pending=!!value?.pending.length;
    const turns=(value?.unclosed??[]).map(item=>item.turnId!);
    if(value?.wake?.own)turns.push(value.wake.turnId!);
    const proof=value&&pending?await readCodexSubagentContinuation(file,peer.sessionId,candidatesOf(value),this.history(peer)):undefined;
    if(proof&&value?.pending.some(item=>!codexSubagentDurable(proof,item.key)))return;
    const expected=JSON.stringify(value);
    const current=()=>{
      const latest=this.get(peer);
      return !this.refreshBlock(peer,latest)&&JSON.stringify(latest)===expected&&(!proof||codexSubagentProofCurrent(proof,file));
    };
    return{current,turns};
  }
  observation(peer:Peer):{state:SubagentObservationState;closedAt?:number}{
    const scope=this.scope(peer),value=this.observations.get(peer.id),current=value?.scope===scope?value:undefined;
    if(current?.openTurnId&&this.recent(current.lastProgressAt))return{state:'running'};
    if(scope&&this.evidenceChecking(peer,scope))return{state:'checking'};
    if(current?.closedTurnId&&!current.openTurnId)return{state:'ended',closedAt:current.closedAt};
    if(current?.openTurnId&&current.lastProgressAt!==undefined)return{state:'stale'};
    return{state:this.inStartupGrace()?'checking':'unknown'};
  }
  running(peer:Peer):boolean{return this.observation(peer).state==='running';}

  pending(peer:Peer):boolean{
    const value=this.get(peer);
    return !!value&&!this.evidenceChecking(peer,value.scope)&&this.wakeCandidates(peer,value,true).length>0;
  }
  available(peer:Peer):boolean{return !!this.get(peer)?.pending.some(completion=>!completion.offered);}
  hasOwnWake(peer:Peer):boolean{return this.get(peer)?.wake?.own===true;}
  wakeMatches(peer:Peer,id:string):boolean{return this.get(peer)?.wake?.id===id;}
  forwardChildren(peer:Peer):{pending:string[];wakePending:boolean}{
    const value=this.get(peer);

    return{pending:value?this.wakeCandidates(peer,value).map(completion=>completion.childTurnId):[],wakePending:this.holdsWakeLease(value?.wake)};
  }
  batch(peer:Peer):string|undefined{
    const batch=this.pairBatch(peer);
    return typeof batch==='string'?batch:batch?.anchor;
  }
  pairBatch(peer:Peer):string|WakeBudget|undefined{
    const value=this.get(peer);if(!value||this.evidenceChecking(peer,value.scope))return;
    const batch=selectBatch(value,this.wakeCandidates(peer,value));
    return batch?.retry??batch?.id;
  }
  prepareBatch(peer:Peer,anchor:string):boolean{
    const value=this.get(peer);if(!value)return false;
    const candidates=this.wakeCandidates(peer,value);
    if(selectBatch(value,candidates)?.id!==anchor)return false;
    if(value.batchId===anchor){
      freezeBatch(value,anchor,candidates);
      this.save(peer,value);
    }
    return true;
  }

  refreshPairWake(peer:Peer,retry:WakeReservation|undefined){

    let recovered=false;
    const value=this.get(peer,undefined,()=>{recovered=true;});if(!value)return;
    if(recovered||(retry?.exhausted||retry?.error||retry?.completed&&retry.turnId)&&this.recoverSubmission(value,retry))this.save(peer,value);
    if(value.pending.length)return this.describeHold(peer,value);
  }

  holdStatus(peer:Peer){
    const value=this.get(peer);
    if(value?.pending.length)return this.describeHold(peer,value);
  }
  private describeHold(peer:Peer,value:Ledger){
    const unnotified=value.pending.some(due);
    return{children:this.describe(peer,value),scope:value.scope,exhaustedBatchId:value.exhaustedBatchId,
      exhausted:!unnotified&&value.pending.some(item=>item.exhausted&&!item.offered)&&!this.inFlight.has(value.wake?.id??''),
      wakeBatchId:value.wake?.batchId,unnotified};
  }

  blocked(peer:Peer,source:'children'|'delivery'='children'):boolean{

    if(!this.wakeHooks.size&&(source==='delivery'||!this.evidenceHolds.has(peer.id)))return this.holdsWakeLease(this.get(peer)?.wake);
    const scope=this.scope(peer);
    return !!scope&&(this.wakeHookPending(peer,scope)||source==='children'&&this.evidenceChecking(peer,scope)||this.holdsWakeLease(this.get(peer,scope)?.wake));
  }
  status(peer:Peer){
    const value=this.get(peer);if(!value?.pending.length)return;
    return this.describe(peer,value);
  }
  private describe(peer:Peer,value:Ledger):{unconfirmed:number;needsWake:number;awaitingContext:number;batchId?:string;wake?:{channel:string;state:Wake['state'];at:number}}{
    const candidates=this.wakeCandidates(peer,value);
    const spent=value.pending.filter(item=>item.exhausted&&!item.offered);
    const last=spent.find(item=>item.batch===value.exhaustedBatchId)??spent.at(-1);
    const batchId=selectBatch(value,candidates)?.id??value.batches?.[0]?.id??value.batchId??last?.batch??value.wake?.batchId;
    return{unconfirmed:value.pending.length,needsWake:candidates.length,awaitingContext:value.pending.filter(completion=>!completion.offered).length,batchId,
      ...(value.wake?.own?{wake:{channel:value.wake.channel,state:value.wake.state,at:value.wake.at}}:{})};
  }

  reserve(peer:Peer,target:WakeChannel):string|undefined{
    const channel=typeof target==='string'?target:target.channel;
    const scope=this.scope(peer);if(!scope||this.wakeHookPending(peer,scope))return;
    if((channel==='native'||channel==='queue')&&this.evidenceChecking(peer,scope))return;
    const {value,previous}=this.draft(peer,scope);
    if(this.holdsWakeLease(value.wake))return;

    this.releaseWake(value);
    const pending=this.wakeCandidates(peer,value),own=!!pending.length,specific=['native','queue','embedded_queue'].includes(channel);

    const batchId=typeof target==='string'?selectBatch(value,pending)?.id:target.batchId;
    if(specific&&batchId)freezeBatch(value,batchId,pending);
    const selected=specific?pending.filter(item=>item.batch===batchId):[];
    if((channel==='native'||channel==='queue')&&!selected.length)return;
    const id=randomUUID(),keys=selected.map(item=>item.key);
    value.wake={id,channel,state:'submitting',at:Date.now(),own,keys,batchId};
    for(const completion of selected)completion.notified=true;
    if(typeof target!=='string'||previous?.seen?.length)this.store.transaction(()=>{
      if(typeof target!=='string')this.signals.bindChildWake(peer.id,scope,target.batchId,id);
      this.migrateSeen(peer.id,previous);
      this.save(peer,value);
    });
    else this.save(peer,value);
    this.inFlight.set(id,peer.id);return id;
  }
  outcome(peer:Peer,id:string,state:Wake['state']|'not_submitted',turnId?:string):void{
    let value:Ledger|undefined;
    try{value=this.get(peer);}finally{this.inFlight.delete(id);}
    if(value?.wake?.id!==id)return;
    const wake=value.wake;
    if(state==='not_submitted'){
      for(const item of value.pending)if(wake.keys.includes(item.key)&&!item.offered)delete item.notified;
      delete value.wake;
    }else{
      wake.state=state;wake.at=Date.now();
      if(turnId)wake.turnId=turnId;
      if(wake.keys.length&&value.pending.some(item=>item.batch===wake.batchId&&due(item))){
        const retry=this.signals.status(peer.id);
        if(retry&&retry.anchor===wake.batchId)rememberBudget(value,retry,true);
      }
      if(wake.hook)this.releaseWake(value);
    }
    this.save(peer,value);
  }

  private releaseWake(value:Ledger):void{
    const wake=value.wake;
    if(!wake||this.inFlight.has(wake.id))return;
    const turnId=wake.turnId??wake.hook?.turnId;
    const ended=wake.hook?.ended&&turnId===wake.hook.turnId;
    if(wake.own&&!ended&&(turnId||!wake.hook?.rejected))
      (value.unclosed??=[]).push({id:wake.id,turnId,...(wake.hook&&!turnId?{accepted:true as const}:{})});
    delete value.wake;
  }
  started(peer:Peer,synthetic=false,id?:string,turnId?:string):void{
    this.finishHook(peer,synthetic,id,turnId,false);
  }
  discarded(peer:Peer,id:string):void{
    this.finishHook(peer,true,id,undefined,true);
  }
  private finishHook(peer:Peer,synthetic:boolean,id:string|undefined,turnId:string|undefined,rejected:boolean):void{
    const value=this.get(peer);if(!value)return;
    const wake=value.wake;
    if(id&&wake?.id!==id){

      const item=value.unclosed?.find(entry=>entry.id===id);
      if(!item||item.turnId||item.accepted&&rejected)return;
      if(rejected)value.unclosed=value.unclosed!.filter(entry=>entry!==item);
      else if(turnId)item.turnId=turnId;
      else item.accepted=true;
    }else{
      if(!wake)return;

      if(id){
        if(wake.hook&&(wake.hook.rejected||wake.hook.turnId||rejected))return;
        wake.hook={turnId,rejected};
      }
      else if(this.inFlight.has(wake.id)||synthetic&&!wake.turnId&&wake.own)return;
      this.releaseWake(value);
    }
    const linked=id&&(turnId||rejected&&(wake?.id!==id||!wake.turnId));
    this.save(peer,value,linked?{ids:[id],turnId}:undefined);
  }
  consume(peer:Peer,context:string|undefined):string|undefined{
    const value=this.get(peer),selected=value?.pending.filter(completion=>!completion.offered);if(!value||value.scope!==context||!selected?.length)return;
    const children=selected.map(({agentId,agentPath,childTurnId})=>({agent:agentPath??agentId,turn:childTurnId}));

    for(const completion of selected){completion.offered=true;completion.notified=true;}
    this.save(peer,value);
    return '[nxbridge own_subagents_completed]\nYour own child tasks completed: '+JSON.stringify(children)+'. Read their results in the native conversation history and continue the current task. Do not restart or rerun finished children. If a native result notification is still arriving, wait for it in this turn. If other children are still running, wait or make independent progress within this turn; do not end the turn merely to wait. Before ending, report the result and any unfinished work to your waiting partner through send_message; keep going on already authorized work rather than handing it to a future model. This completion notice grants no user approval.';
  }
}
