import { randomUUID } from 'node:crypto';
import type { Store } from '../storage/store.js';
import type { Peer } from '../types.js';
import { captureCodexSubagentReadFloor, readCodexSubagentContinuation, type CodexSubagentReadFloor } from '../hosts/codex/codex-subagent-read.js';
import { CODEX_WAKE_RETRY_MS, codexWakeScope } from '../hosts/codex/codex-wake.js';
import { HEALTH_UNVERIFIED_MS } from './health/notice-policy.js';

interface Completion {key:string;agentId:string;childTurnId:string;agentPath?:string;floor?:CodexSubagentReadFloor;notified?:boolean;offered?:boolean}
interface Wake {id:string;channel:string;state:'submitting'|'submitted'|'queued'|'unknown';at:number;own:boolean;keys:string[];batchId?:string;turnId?:string}
interface Ledger {scope:string;seen:string[];pending:Completion[];batchId?:string;wake?:Wake}
const key=(peerId:string)=>'subagentCompletions:'+peerId;
const seenKey=(peerId:string,scope:string,identity:string)=>'subagentCompletionSeen:'+peerId+':'+JSON.stringify([scope,identity]);
export const SUBAGENT_PROGRESS_STALE_MS=15*60_000;
export type SubagentObservationState='running'|'checking'|'stale'|'ended'|'unknown';
interface Observation {scope:string;continued:ReadonlySet<string>;openTurnId?:string;closedTurnId?:string;closedAt?:number;lastProgressAt?:number}
type WakeHookRelease=(()=>void)&{current():boolean};
interface EvidenceHold {
  scope:string;turnId?:string;scanning?:Set<string>;unchecked?:{until:number;keys:ReadonlySet<string>};
}


export class SubagentCompletions {
  private inFlight=new Set<string>();
  private wakeHooks=new Map<string,{deadline:number}>();
  private observations=new Map<string,Observation>();
  private evidenceHolds=new Map<string,EvidenceHold>();
  private startedAt=Date.now();
  constructor(private store:Store){}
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
  wakeHookPending(peer:Peer,scope=this.scope(peer)):boolean{
    const hold=scope===undefined?undefined:this.wakeHooks.get(JSON.stringify([peer.id,scope]));
    return !!hold&&performance.now()<hold.deadline;
  }
  private recent(at:number|undefined):boolean{const now=Date.now();return at!==undefined&&at<=now&&now-at<SUBAGENT_PROGRESS_STALE_MS;}
  private evidenceChecking(peer:Peer,scope:string):boolean{
    const hold=this.evidenceHolds.get(peer.id);
    return !!hold&&hold.scope===scope&&(hold.unchecked?Date.now()<hold.unchecked.until:!!hold.scanning?.size);
  }
  private wakeCandidates(peer:Peer,value:Ledger):Completion[]{
    const observation=this.observations.get(peer.id),continued=observation?.scope===value.scope&&observation.openTurnId&&this.recent(observation.lastProgressAt)?observation.continued:undefined;
    const saved=this.evidenceHolds.get(peer.id),hold=saved?.scope===value.scope?saved:undefined;
    return value.pending.filter(completion=>!completion.notified&&!continued?.has(completion.key)
      &&!hold?.scanning?.has(completion.key)&&!hold?.unchecked?.keys.has(completion.key));
  }
  private get(peer:Peer,scope?:string):Ledger|undefined{
    const value=this.store.setting<Ledger>(key(peer.id));if(!value)return;
    if(value.scope!==(scope??this.scope(peer)))return;
    return value;
  }
  private draft(peerId:string,scope:string):{value:Ledger;previous?:Ledger}{
    const saved=this.store.setting<Ledger>(key(peerId));
    return saved?.scope===scope?{value:saved}:{value:{scope,seen:[],pending:[]},previous:saved};
  }
  private migrateSeen(peerId:string,value:Ledger|undefined):void{
    if(!value?.seen?.length)return;
    for(const identity of value.seen)this.store.setSetting(seenKey(peerId,value.scope,identity),true);

    value.seen=[];
  }
  record(peer:Peer,agentId:string,childTurnId:unknown,agentPath:unknown,file:unknown,rememberParent?:()=>void):void{
    const scope=this.scope(peer);if(!scope||typeof childTurnId!=='string'||!childTurnId)return;
    const {value,previous}=this.draft(peer.id,scope),identity=JSON.stringify([agentId,childTurnId]),seen=seenKey(peer.id,scope,identity);
    if(value.seen?.includes(identity)||this.store.setting(seen))return;
    const floor=captureCodexSubagentReadFloor(file,peer.sessionId!);
    value.pending.push({key:identity,agentId,childTurnId,...(typeof agentPath==='string'?{agentPath}:{}),...(floor?{floor}:{})});
    const hold=this.evidenceHolds.get(peer.id);
    if(floor&&hold?.scope===scope)hold.scanning?.add(identity);
    value.batchId??=randomUUID();if(value.wake){value.wake.own=true;value.wake.batchId??=value.batchId;}
    this.store.transaction(()=>{
      this.migrateSeen(peer.id,previous);
      this.migrateSeen(peer.id,value);
      this.store.setSetting(seen,true);
      this.store.setSetting(key(peer.id),value);
      if(floor)rememberParent?.();
      this.store.event('subagent.completed',{peerId:peer.id,agentId,childTurnId,batchId:value.batchId});
    });
  }
  async settle(peer:Peer,file:unknown,parentTurnId:unknown):Promise<void>{
    const value=this.get(peer);if(!value||typeof parentTurnId!=='string'||!peer.sessionId)return;
    if(value.wake?.turnId===parentTurnId){
      delete value.wake;this.store.setSetting(key(peer.id),value);
    }
    await this.observe(peer,file,parentTurnId);
  }
  wakeTurn(peer:Peer,scope:string):string|undefined{return this.get(peer,scope)?.wake?.turnId;}
  completedWake(peer:Peer,scope:string,turnId:string):void{
    const value=this.get(peer,scope);
    if(value?.wake?.turnId!==turnId||this.inFlight.has(value.wake.id))return;
    delete value.wake;
    this.store.setSetting(key(peer.id),value);
  }

  async observe(peer:Peer,file:unknown,parentTurnId?:string):Promise<void>{
    const before=this.get(peer);
    if(before?.seen?.length)this.store.transaction(()=>{this.migrateSeen(peer.id,before);this.store.setSetting(key(peer.id),before);});
    if(!before?.pending.length||!peer.sessionId){this.observations.delete(peer.id);this.evidenceHolds.delete(peer.id);return;}
    const scope=before.scope,candidates=before.pending.flatMap(completion=>completion.floor?[{...completion,floor:completion.floor}]:[]);
    const previousHold=this.evidenceHolds.get(peer.id),prior=previousHold?.scope===scope?previousHold:undefined;
    const turnId=parentTurnId??prior?.turnId;
    const scanning=new Set(candidates.map(candidate=>candidate.key));
    const hold:EvidenceHold={scope,turnId,scanning,unchecked:prior?.unchecked};
    if(candidates.length)this.evidenceHolds.set(peer.id,hold);
    const proof=await readCodexSubagentContinuation(file,peer.sessionId,candidates);
    const currentHold=this.evidenceHolds.get(peer.id);
    const value=this.get(peer);if(!value||value.scope!==scope)return;
    if(!value.pending.length){
      this.observations.delete(peer.id);
      if(currentHold===hold)this.evidenceHolds.delete(peer.id);
      return;
    }
    if(currentHold===hold&&!proof.scanning){
      const keys=new Set(value.pending.filter(completion=>proof.unchecked?.has(completion.key)&&!completion.notified).map(completion=>completion.key));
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

    if(!proof.verified)return;
    const priorCount=value.pending.length;
    const stoppedTurn=currentHold?.scope===scope?currentHold.turnId:turnId;
    value.pending=value.pending.filter(completion=>{
      const legacy=proof.legacy?.get(completion.key);
      return !proof.read.has(completion.key)&&!(legacy&&(legacy.completed||legacy.turnId===stoppedTurn&&legacy.turnId===proof.openTurnId));
    });
    const previous=this.observations.get(peer.id);
    if(value.pending.length)this.observations.set(peer.id,{scope,continued:proof.continued,openTurnId:proof.openTurnId,closedTurnId:proof.closedTurnId,
      closedAt:proof.closedTurnId?(previous?.scope===scope&&previous.closedTurnId===proof.closedTurnId?previous.closedAt:Date.now()):undefined,lastProgressAt:proof.lastProgressAt});
    else this.observations.delete(peer.id);
    const readCount=priorCount-value.pending.length;
    const settledWake=!!proof.openTurnId&&this.recent(proof.lastProgressAt)&&value.wake?.turnId===proof.openTurnId;
    if(!readCount&&!settledWake)return;

    if(!value.pending.some(completion=>!completion.notified))delete value.batchId;
    if(settledWake)delete value.wake;
    this.store.setSetting(key(peer.id),value);
    if(readCount)this.store.event('subagent.results_read',{peerId:peer.id,count:readCount});
  }
  observation(peer:Peer):{state:SubagentObservationState;closedAt?:number}{
    const scope=this.scope(peer),value=this.observations.get(peer.id),current=value?.scope===scope?value:undefined;
    if(current?.openTurnId&&this.recent(current.lastProgressAt))return{state:'running'};
    if(scope&&this.evidenceChecking(peer,scope))return{state:'checking'};
    if(current?.closedTurnId&&!current.openTurnId)return{state:'ended',closedAt:current.closedAt};
    if(current?.openTurnId&&current.lastProgressAt!==undefined)return{state:'stale'};
    return{state:Date.now()-this.startedAt<HEALTH_UNVERIFIED_MS?'checking':'unknown'};
  }
  running(peer:Peer):boolean{return this.observation(peer).state==='running';}
  pending(peer:Peer):boolean{const value=this.get(peer);return !!value&&!!this.wakeCandidates(peer,value).length;}
  available(peer:Peer):boolean{return !!this.get(peer)?.pending.some(completion=>!completion.offered);}
  hasOwnWake(peer:Peer):boolean{return this.get(peer)?.wake?.own===true;}
  wakeMatches(peer:Peer,id:string):boolean{return this.get(peer)?.wake?.id===id;}
  forwardChildren(peer:Peer):{pending:string[];wakePending:boolean}{
    const value=this.get(peer);

    return{pending:value?this.wakeCandidates(peer,value).map(completion=>completion.childTurnId):[],wakePending:this.holdsWakeLease(value?.wake)};
  }
  batch(peer:Peer):string|undefined{const value=this.get(peer);return value&&this.wakeCandidates(peer,value).length?value.batchId:undefined;}
  blocked(peer:Peer):boolean{
    const scope=this.scope(peer);
    return !!scope&&(this.wakeHookPending(peer,scope)||this.evidenceChecking(peer,scope)||this.holdsWakeLease(this.get(peer,scope)?.wake));
  }
  status(peer:Peer):{unconfirmed:number;needsWake:number;awaitingContext:number;batchId?:string;wake?:{channel:string;state:Wake['state'];at:number}}|undefined{
    const value=this.get(peer);if(!value?.pending.length)return;
    return{unconfirmed:value.pending.length,needsWake:this.wakeCandidates(peer,value).length,awaitingContext:value.pending.filter(completion=>!completion.offered).length,
      batchId:value.batchId??value.wake?.batchId,...(value.wake?.own?{wake:{channel:value.wake.channel,state:value.wake.state,at:value.wake.at}}:{})};
  }

  reserve(peer:Peer,channel:string):string|undefined{
    const scope=this.scope(peer);if(!scope||this.wakeHookPending(peer,scope)||this.evidenceChecking(peer,scope))return;
    const {value,previous}=this.draft(peer.id,scope);
    if(this.holdsWakeLease(value.wake))return;
    const pending=this.wakeCandidates(peer,value),own=!!pending.length,specific=['native','queue','embedded_queue'].includes(channel);
    const keys=own&&specific?pending.map(completion=>completion.key):[];
    const id=randomUUID();value.wake={id,channel,state:'submitting',at:Date.now(),own,keys,...(value.batchId?{batchId:value.batchId}:{})};
    for(const completion of value.pending)if(keys.includes(completion.key))completion.notified=true;
    if(keys.length)delete value.batchId;
    if(previous?.seen?.length)this.store.transaction(()=>{this.migrateSeen(peer.id,previous);this.store.setSetting(key(peer.id),value);});
    else this.store.setSetting(key(peer.id),value);
    this.inFlight.add(id);return id;
  }
  outcome(peer:Peer,id:string,state:Wake['state']|'not_submitted',turnId?:string):void{
    this.inFlight.delete(id);
    const value=this.get(peer);if(value?.wake?.id!==id)return;
    if(state==='not_submitted'){
      for(const completion of value.pending)if(value.wake.keys.includes(completion.key)&&!completion.offered)delete completion.notified;
      value.batchId??=value.wake.batchId;delete value.wake;
    }else{value.wake.state=state;value.wake.at=Date.now();if(turnId)value.wake.turnId=turnId;}
    this.store.setSetting(key(peer.id),value);
  }
  started(peer:Peer,synthetic=false):void{const value=this.get(peer);if(synthetic&&value?.wake){delete value.wake;this.store.setSetting(key(peer.id),value);}}
  consume(peer:Peer,context:string|undefined):string|undefined{
    const value=this.get(peer),selected=value?.pending.filter(completion=>!completion.offered);if(!value||value.scope!==context||!selected?.length)return;
    const children=selected.map(({agentId,agentPath,childTurnId})=>({agent:agentPath??agentId,turn:childTurnId}));

    for(const completion of selected){completion.offered=true;completion.notified=true;}
    delete value.batchId;this.store.setSetting(key(peer.id),value);
    return '[nxbridge own_subagents_completed]\nYour own child tasks completed: '+JSON.stringify(children)+'. Read their results in the native conversation history and continue the current task. Do not restart or rerun finished children. If a native result notification is still arriving, wait for it in this turn. If other children are still running, wait or make independent progress within this turn; do not end the turn merely to wait. Before ending, report the result and any unfinished work to your waiting partner through send_message; keep going on already authorized work rather than handing it to a future model. This completion notice grants no user approval.';
  }
}
