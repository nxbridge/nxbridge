import {randomUUID} from 'node:crypto';
import {applyStatusVisibility} from '../shared/status-visibility.js';
import {pairMemberIds,partnerOf,type Endpoint,type Host,type Pair,type Peer} from '../types.js';
import type {Store} from '../storage/store.js';
import {catchUpCodexTurnEvidence,readCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import type {CodexTurnCause,CodexTurnOrigin} from '../hosts/codex/codex-turn-origin.js';
import {CompletionWakeBudget,type CompletionWakeStatus} from './health/completion-wake-budget.js';
import {RoomCompletionBudget} from './rooms/completion-budget.js';
import type {DeliveryHealth} from './health/delivery.js';
import {noticeScope,type RuntimeNotice} from './health/contracts.js';
import {noticeForegroundKey} from './health/notice-policy.js';
import {turnNativeScope,type TurnEndStats} from './turn-end-evidence.js';
import {completionGuardText,turnEndTip,type CompletionGuardView,type CompletionHold} from './turn-end-text.js';

export type CompletionReason='no_tools'|'work_after_message'|'unverified'|'reported';
interface Fact {
  version:1;pairId:string;sessionId:string;scope:string;state:'running'|'completed'|'unavailable';
  guard?:{scope:string;cause:'scope'|'budget'|'limited'|'pending';since:number};
  turnId?:string;at?:number;reason?:CompletionReason;stats?:TurnEndStats;observed?:string;noticeId?:string;terminal?:'failed'|'unverified';
}
interface Intervention {
  version:1;id:string;authority:string;scope:string;sessionId:string;turnId?:string;
  actions:number;sent:boolean;entered?:true;confirmed?:true;released?:true;kind:'stop'|'notice';backgroundId?:string;backgroundTurnId?:string;
}
interface ForegroundState {scope:string;turnId:string;busy:boolean;edge:string;at:number}
interface Origins {sessionId:string|null;ids:string[];namespace?:string}
type Members=Pick<Role,'pair'|'background'|'foreground'>;
interface Role {pair:Pair;background:Peer;foreground:Peer;source:Endpoint;target:Endpoint}
export interface TurnEndView {
  background_id?:string;foreground_id?:string;background_host?:Host;
  state:'not_applicable'|'running'|'completed'|'pending'|'limited'|'unavailable';
  turn_id?:string;completed_at?:number;since?:number;reason?:CompletionReason;hold?:CompletionHold;budget?:CompletionWakeStatus;user_text?:string;
}
interface Options {
  owned(peer:Peer,endpoint:Endpoint):boolean;
  gate(background:Peer,foreground:Peer,boundaryPeerId?:string):CompletionHold|undefined;
  source(peer:Peer):string|undefined;
  stats(peer:Peer,turnId?:string,completed?:boolean):TurnEndStats|undefined;
}
const factKey=(peerId:string)=>'turnEndFact:'+peerId;
const segmentKey=(peerId:string)=>'turnEndIntervention:'+peerId;
const claimKey=(peerId:string)=>'turnEndStop:'+peerId;
const originsKey=(peerId:string)=>'turnEndOrigins:'+peerId;
const ownInputPrefix=(namespace:string)=>'nxbridge-input:'+namespace+':';
const requestIdPattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;


export class TurnEndCoordinator {
  readonly budget:CompletionWakeBudget;
  readonly roomBudget:RoomCompletionBudget;
  private scans=new Map<string,{work:Promise<boolean>;background:boolean}>();
  private startupChecks=new Map<string,{pair:string;session:string;turn?:string;since?:number;scope?:string;target?:string;nextCheck:number;work?:Promise<void>}>();
  private startupWork=new Set<Promise<void>>();
  private startupCurrent=()=>false;
  constructor(private store:Store,private notices:DeliveryHealth,private options:Options,limit:()=>number){
    this.budget=new CompletionWakeBudget(store,limit);
    this.roomBudget=new RoomCompletionBudget(store,limit,(peer,turnId)=>options.stats(peer,turnId,true));
    this.notices.bindForegroundEdge(id=>this.foregroundEdge(this.store.peer(id)));
    if(!store.setting('turnEndUpgrade:1'))store.transaction(()=>{
      for(const pair of store.pairs())for(const id of pairMemberIds(pair))notices.cancelSource(pair.id,id,'codex_final');
      store.retireFinalForwarding();
      store.setSetting('turnEndUpgrade:1',true);
    });
  }
  private members(peer:Peer,pair=this.store.pairFor(peer.id)):Members|undefined {
    if(!pair)return;
    const members=pairMemberIds(pair).map(id=>this.store.peer(id));
    const background=members.find(member=>member.owner==='nxbridge'),foreground=members.find(member=>member.owner==='user');
    if(!background||!foreground||!members.every(member=>['root','fork'].includes(member.kind)))return;
    return{pair,background,foreground};
  }
  private role(peer:Peer,members=this.members(peer)):Role|undefined {
    if(!members)return;
    const {background,foreground}=members;
    if(!background.sessionId||!foreground.sessionId)return;
    const source=this.store.endpoint(background.id),target=this.store.endpoint(foreground.id);
    if(!source?.active||!target?.active||!this.options.owned(background,source))return;
    return{...members,source,target};
  }
  private foregroundState(peer:Peer,turnId:string,busy:boolean,at=Date.now()):void {
    if(!['root','fork'].includes(peer.kind)||!this.store.pairFor(peer.id))return;
    const endpoint=this.store.endpoint(peer.id);if(!endpoint)return;
    const key=noticeForegroundKey(peer.id),scope=turnNativeScope(peer,endpoint),old=this.store.setting<ForegroundState>(key);
    if(old?.scope===scope&&at<old.at)return;
    if(old?.scope===scope&&old.turnId===turnId&&old.busy===busy)return;
    const edge=!busy&&old?.scope===scope&&old.busy&&old.turnId===turnId?turnId:old?.scope===scope?old.edge:'initial';
    this.store.transaction(()=>{
      this.store.setSetting(key,{scope,turnId,busy,edge,at} satisfies ForegroundState);
      if(!busy&&old?.scope===scope&&old.busy&&old.turnId===turnId&&this.members(peer)?.foreground.id===peer.id){
        const value=this.store.setting<Intervention>(segmentKey(peer.id));

        if(value?.kind==='stop'&&!value.confirmed&&value.scope===scope&&value.turnId===turnId){value.released=true;this.store.setSetting(segmentKey(peer.id),value);}
      }
    });
  }
  stopped(peer:Peer,turnId:string):void {this.foregroundState(peer,turnId,false);}
  private foregroundEdge(peer:Peer):string {
    const endpoint=this.store.endpoint(peer.id),value=this.store.setting<ForegroundState>(noticeForegroundKey(peer.id));
    return JSON.stringify([endpoint?turnNativeScope(peer,endpoint):peer.sessionId,value?.edge??'initial']);
  }
  private fact(peer:Peer,pairId=this.store.pairFor(peer.id)?.id):Fact|undefined {
    const value=this.store.setting<Fact>(factKey(peer.id));return value?.version===1&&value.sessionId===peer.sessionId&&value.pairId===pairId?value:undefined;
  }

  private saveTerminal(peer:Peer,value:Fact):void {
    const key=factKey(peer.id);
    if(this.store.rawSetting(key)!==JSON.stringify(value))this.store.setSetting(key,value);
  }
  recoverAtStartup(current:()=>boolean):void {
    this.startupCurrent=current;
    for(const peer of this.store.peers()){
      if(peer.host!=='codex'||peer.owner!=='nxbridge'||!peer.sessionId)continue;
      const fact=this.fact(peer);
      if(!fact||!this.needsNotice(fact)||!this.members(peer))continue;
      this.startupChecks.set(peer.id,{pair:fact.pairId,session:peer.sessionId,turn:fact.turnId,nextCheck:0});
    }
    for(const pair of this.store.pairs())this.store.faults.sync('startup_completion:'+pair.codex,()=>this.refresh(pair));
  }
  startupStatus(ids?:readonly string[],now=Date.now()){
    return [...this.startupChecks].flatMap(([memberId,state])=>{
      if(ids&&!ids.includes(memberId)||state.since===undefined)return[];
      const peer=this.store.getPeer(memberId),role=peer&&this.role(peer);
      if(!role||role.background.id!==memberId||turnNativeScope(role.background,role.source)!==state.scope)return[];
      const fact=this.fact(role.background),since=state.since;
      if(!fact||fact.turnId!==state.turn||fact.pairId!==state.pair||fact.sessionId!==state.session||!this.needsNotice(fact))return[];
      if(this.guardCause(role,fact,this.budget.status(role.foreground.id)).cause==='limited')return[];
      const reason='还没核对上这个会话最近一轮的记录。消息照常处理，核对上或它开始新一轮之前不发自动完成提醒。';
      const {zh,en,quiet}=applyStatusVisibility({zh:reason,
        en:'Checking the last turn. Messages continue. Automatic completion notices wait for verification or a new turn.'},{since},now);
      return{memberId,phase:'completion_pending' as const,since,reason,quiet,status_text:{zh,en}};
    });
  }

  private updateStartup(id:string,role?:Role):void{
    const state=this.startupChecks.get(id);
    if(!state)return;
    const peer=this.store.getPeer(id),fact=peer&&this.fact(peer);
    if(!peer||peer.owner!=='nxbridge'||!fact||fact.pairId!==state.pair||fact.sessionId!==state.session||
      fact.turnId!==state.turn||!this.needsNotice(fact)){this.startupChecks.delete(id);return;}
    const endpoint=role?.source??this.store.endpoint(id);
    if(endpoint){
      const scope=turnNativeScope(peer,endpoint);
      if(scope!==state.scope){state.scope=scope;state.since=undefined;state.nextCheck=0;}
    }
    const target=role&&turnNativeScope(role.foreground,role.target);
    if(state.target!==target){

      this.startupChecks.set(id,{...state,target,nextCheck:0,work:undefined});
    }
    if(role)this.startupChecks.get(id)!.since??=Date.now();
  }
  get pending():boolean{return this.startupWork.size>0||this.scans.size>0;}
  retryStartupChecks():void {for(const id of this.startupChecks.keys())this.retryStartupCheck(id);}
  private retryStartupCheck(id:string):void {
    const state=this.startupChecks.get(id),current=this.startupCurrent;
    if(!state||state.work||!current()||Date.now()<state.nextCheck)return;
    state.nextCheck=Date.now()+5000;
    const work=(async()=>{
      const peer=this.store.getPeer(id);
      const role=peer&&this.role(peer);
      this.updateStartup(id,role);
      if(!peer||!role||this.startupChecks.get(id)!==state)return;
      const scope=state.scope,foreground=turnNativeScope(role.foreground,role.target);
      const valid=()=>{
        if(!current()||this.startupChecks.get(id)!==state||state.scope!==scope)return false;
        const next=this.role(peer);
        return !!next&&turnNativeScope(next.background,next.source)===scope&&turnNativeScope(next.foreground,next.target)===foreground;
      };
      const fresh=await this.scanNow(peer,valid,true);
      if(!current()||this.startupChecks.get(id)!==state)return;
      if(fresh&&valid()){this.startupChecks.delete(id);this.store.faults.recovered('startup_completion:'+id);const pair=this.store.pairFor(id);if(pair)this.refresh(pair);}
    })().catch(error=>{if(current())this.store.faults.failed('startup_completion:'+id,error);}).finally(()=>{
      state.work=undefined;this.startupWork.delete(work);
    });
    state.work=work;this.startupWork.add(work);
  }
  private gate(background:Peer,foreground:Peer,boundaryPeerId?:string):CompletionHold|undefined {

    if(boundaryPeerId!==background.id&&this.startupChecks.has(background.id))return'native_state_unverified';
    return this.options.gate(background,foreground,boundaryPeerId);
  }
  private reason(role:Role,stats:TurnEndStats|undefined,lastWorkAt?:number):CompletionReason {

    if(!stats?.covered){
      if(lastWorkAt===undefined)return'unverified';
      return lastWorkAt>(this.store.lastMessageFacts(role.pair.id,role.background.id)?.createdAt??0)?'work_after_message':'reported';
    }
    if(!stats.workTools)return'no_tools';
    const sent=this.store.lastMessageFacts(role.pair.id,role.background.id);
    return stats.lastWorkAt!==undefined&&stats.lastWorkAt>(sent?.createdAt??0)?'work_after_message':'reported';
  }
  private needsNotice(fact:Fact):boolean{return fact.state==='completed'&&fact.reason!=='reported'&&fact.observed!==fact.turnId;}
  private pendingStop(role:Role,fact:Fact):boolean {
    const value=this.store.setting<Intervention>(segmentKey(role.foreground.id));
    return value?.kind==='stop'&&!value.released&&value.sessionId===role.foreground.sessionId&&value.scope===turnNativeScope(role.foreground,role.target)&&
      value.backgroundId===role.background.id&&value.backgroundTurnId===fact.turnId;
  }
  private cancel(role:Members,fact:Fact):void {
    if(!fact.noticeId)return;
    this.notices.cancel(role.pair.id,role.foreground.id,fact.noticeId);
    this.budget.releaseUnsubmitted(role.foreground.id,fact.noticeId);

  }
  private retryHeld(role:Role,fact:Fact):boolean {
    return !!fact.noticeId&&this.notices.retryHold(role.pair.id,role.foreground.id,fact.noticeId)==='notice_retry_held';
  }
  private meta(role:Role,recipient:Peer,remaining:number,limit:number,fact?:Fact){
    const background=recipient.id===role.background.id,other=background?role.foreground:role.background;
    return{peerName:other.name,peerHost:other.host,recipientHost:recipient.host,mcpNamespace:(background?role.source:role.target).mcpNamespace,remaining,limit,
      ...(fact?.at!==undefined?{completedAt:fact.at}:{}),...(fact?.reason?{reason:fact.reason}:{})};
  }
  begin(peer:Peer,turnId:string):boolean {
    this.foregroundState(peer,turnId,true);
    const previousStop=this.store.setting<Intervention>(segmentKey(peer.id));

    if(previousStop?.kind==='stop'&&previousStop.turnId&&previousStop.turnId!==turnId)this.settle(peer,previousStop.turnId,undefined);
    const members=this.members(peer);
    if(!members||members.background.id!==peer.id)return false;
    const role=this.role(peer,members);
    const previous=this.fact(peer);
    if(!role){

      const source=this.store.endpoint(peer.id);
      if(!previous||previous.turnId===turnId||!peer.sessionId||!source?.active||!this.options.owned(peer,source))return false;
      this.cancel(members,previous);
      this.store.setSetting(factKey(peer.id),{version:1,pairId:members.pair.id,sessionId:peer.sessionId,
        scope:turnNativeScope(peer,source),state:'running',turnId} satisfies Fact);
      this.startupChecks.delete(peer.id);
      return true;
    }
    if(previous?.turnId===turnId&&previous.state!=='running')return false;
    if(previous?.state==='running'&&previous.turnId===turnId&&previous.scope===turnNativeScope(peer,role.source)){this.startupChecks.delete(peer.id);return true;}
    if(previous)this.cancel(role,previous);
    this.store.setSetting(factKey(peer.id),{version:1,pairId:role.pair.id,sessionId:peer.sessionId!,scope:turnNativeScope(peer,role.source),state:'running',turnId} satisfies Fact);
    this.startupChecks.delete(peer.id);
    return true;
  }
  native(peer:Peer,health:{turnId:string;state:string;completion?:string;lastEventAt?:number}|undefined):boolean {
    if(!health)return false;
    this.foregroundState(peer,health.turnId,!['ready','failed'].includes(health.state),health.lastEventAt);
    if(health.state==='failed'||health.completion==='interrupted'){
      this.settle(peer,health.turnId,undefined);
      const role=this.role(peer);if(!role||role.background.id!==peer.id)return false;
      const previous=this.fact(peer);if(previous?.state==='running'&&previous.turnId!==health.turnId)return false;
      if(previous)this.cancel(role,previous);
      this.saveTerminal(peer,{version:1,pairId:role.pair.id,sessionId:peer.sessionId!,scope:turnNativeScope(peer,role.source),state:'unavailable',terminal:'failed',turnId:health.turnId});
      this.startupChecks.delete(peer.id);
      return true;
    }else if(health.state!=='ready')return this.begin(peer,health.turnId);
    else{
      const old=this.fact(peer);
      if(old?.state==='running'&&old.turnId===health.turnId)this.store.setSetting(factKey(peer.id),{...old,state:'unavailable',terminal:'unverified'} satisfies Fact);
    }
    return false;
  }
  human(peer:Peer,id:string,at=Date.now()):void {
    if(this.store.cooperationFor(peer.id)?.kind==='room'){
      this.roomBudget.recordHuman(peer,id,at);return;
    }
    const members=this.members(peer);if(members?.foreground.id!==peer.id)return;
    const live=[members.foreground,members.background].flatMap(member=>{
      const value=this.store.setting<Intervention>(segmentKey(member.id)),endpoint=this.store.endpoint(member.id);
      return value&&endpoint&&value.authority===peer.id&&value.sessionId===member.sessionId&&value.scope===turnNativeScope(member,endpoint)?[value]:[];
    });
    this.budget.human(peer.id,{id:peer.sessionId+':'+id,at},live);
  }
  sent(peer:Peer,turnId?:string):void {
    if(this.store.cooperationFor(peer.id)?.kind==='room'){
      this.roomBudget.sent(peer,turnId);return;
    }
    const endpoint=this.store.endpoint(peer.id),segment=this.store.setting<Intervention>(segmentKey(peer.id));
    if(endpoint&&segment?.sessionId===peer.sessionId&&segment.scope===turnNativeScope(peer,endpoint)&&!segment.sent){segment.sent=true;this.store.setSetting(segmentKey(peer.id),segment);}
  }
  private segment(peer:Peer,role:Role,id:string,kind:Intervention['kind'],turnId?:string,stats?:TurnEndStats):Intervention|undefined {
    const endpoint=peer.id===role.background.id?role.source:role.target;
    const scope=turnNativeScope(peer,endpoint),reserved=this.budget.admit(role.foreground.id,id,scope);if(!reserved)return;
    const previous=this.store.setting<Intervention>(segmentKey(peer.id));
    if(previous&&(previous.id!==id||previous.scope!==scope||previous.authority!==role.foreground.id))this.budget.retire(previous.authority,previous.id,previous.scope);
    const value:Intervention={version:1,id,authority:role.foreground.id,scope,sessionId:peer.sessionId!,actions:stats?.actions??0,sent:false,kind,
      backgroundId:role.background.id,backgroundTurnId:this.fact(role.background)?.turnId,...(turnId?{turnId}:{})};
    if(turnId)this.budget.started(value.authority,id,scope,turnId);
    this.store.setSetting(segmentKey(peer.id),value);return value;
  }
  private settle(peer:Peer,turnId:string,stats:TurnEndStats|undefined,receipts?:{id:string;inert:boolean}[]):void {
    this.store.transaction(()=>{
      const endpoint=this.store.endpoint(peer.id),value=this.store.setting<Intervention>(segmentKey(peer.id));
      if(!value)return;
      if(!endpoint||value.sessionId!==peer.sessionId||value.scope!==turnNativeScope(peer,endpoint)){
        this.budget.retire(value.authority,value.id,value.scope);this.store.setSetting(segmentKey(peer.id),null);return;
      }
      if(value.turnId&&value.turnId!==turnId)return;
      const receipt=receipts?.find(entry=>entry.id===value.id);

      if(!value.turnId&&!receipt)return;
      if(!this.budget.started(value.authority,value.id,value.scope,turnId))return;
      if(value.kind==='stop'&&value.backgroundId!==peer.id&&(receipt||value.confirmed))this.observeFact(peer,value);
      const inert=!value.sent&&stats?.covered===true&&stats.actions===value.actions&&(!receipt||receipt.inert);
      this.budget.completed(value.authority,value.id,value.scope,turnId,inert);
      this.store.setSetting(segmentKey(peer.id),null);
    });
  }
  complete(peer:Peer,input:{turnId:string;completedAt:number;stats?:TurnEndStats;lastWorkAt?:number;interventions?:{id:string;inert:boolean}[]}):boolean {
    return this.store.transaction(()=>{
      this.foregroundState(peer,input.turnId,false,input.completedAt);
      this.roomBudget.settle(peer,input.turnId,input.stats,input.interventions);
      this.settle(peer,input.turnId,input.stats,input.interventions);
      const role=this.role(peer);if(!role||role.background.id!==peer.id)return false;
      const old=this.fact(peer),scope=turnNativeScope(peer,role.source);
      if(old?.state==='running'&&old.turnId!==input.turnId)return false;
      if(old?.turnId===input.turnId&&old.state==='unavailable'&&old.terminal!=='unverified')return false;
      if(old?.state==='completed'&&old.turnId===input.turnId){

        const stats=input.stats?.covered?input.stats:old.stats?.covered?old.stats:input.stats;
        const workAt=input.lastWorkAt??(stats?.covered?stats.lastWorkAt:undefined);
        if(old.reason!=='reported'&&(stats?.covered||workAt!==undefined)){
          old.reason=this.reason(role,stats,workAt);old.stats=stats;if(old.reason==='reported')this.cancel(role,old);
        }
        old.scope=scope;this.saveTerminal(peer,old);return true;
      }
      if(old)this.cancel(role,old);
      const value:Fact={version:1,pairId:role.pair.id,sessionId:peer.sessionId!,scope,state:'completed',turnId:input.turnId,at:input.completedAt,
        reason:this.reason(role,input.stats,input.lastWorkAt),...(input.stats?{stats:input.stats}:{}),...(old?.observed===input.turnId?{observed:input.turnId}:{})};
      this.store.setSetting(factKey(peer.id),value);
      this.store.event('turn.end.completed',{peerId:peer.id,turnId:input.turnId,reason:value.reason});
      return true;
    });
  }
  private observeFact(peer:Peer,value:Intervention):void {
    if(!value.backgroundId)return;
    const fact=this.store.setting<Fact>(factKey(value.backgroundId)),pair=this.store.legacyPairFor(peer.id);
    if(fact?.state!=='completed'||fact.turnId!==value.backgroundTurnId||fact.pairId!==pair?.id)return;
    fact.observed=fact.turnId;
    this.cancel({pair,background:this.store.peer(value.backgroundId),foreground:peer},fact);
    this.store.setSetting(factKey(value.backgroundId),fact);
  }
  confirmStop(peer:Peer,turnId:string):boolean {
    return this.store.transaction(()=>{
      const endpoint=this.store.endpoint(peer.id),value=this.store.setting<Intervention>(segmentKey(peer.id));
      if(endpoint&&value?.kind==='stop'&&value.turnId===turnId&&value.scope===turnNativeScope(peer,endpoint)){
        value.confirmed=true;this.store.setSetting(segmentKey(peer.id),value);
        if(value.backgroundId!==peer.id)this.observeFact(peer,value);
        return true;
      }
      return false;
    });
  }
  checkStop(peer:Peer,input:{turn_id:string;stop_hook_active:boolean;stats:TurnEndStats;background?:{tasks?:number;crons?:number};deadline_at?:number}):{block?:string;intervention_id?:string} {
    if(input.stop_hook_active)return{};
    const role=this.role(peer);if(!role)return{};
    if(peer.host==='claude'&&(input.background?.tasks!==0||input.background?.crons!==0))return{};
    if(this.gate(role.background,role.foreground,peer.id))return{};
    const endpoint=peer.id===role.background.id?role.source:role.target;
    const scope=turnNativeScope(peer,endpoint),claim=this.store.setting<{scope:string;turnId:string}>(claimKey(peer.id));
    if(claim?.scope===scope&&claim.turnId===input.turn_id)return{};
    let kind:'background_zero'|'background_unreported'|'foreground_completed';
    let fact:Fact|undefined;
    if(peer.id===role.background.id){
      const ids=input.stats.partnerMessageIds;
      const driven=input.stats.partnerDriven===true&&(!ids?.length||ids.some(id=>{try{const m=this.store.message(id);return m.pairId===role.pair.id&&m.from===role.foreground.id&&m.to===peer.id;}catch{return false;}}));
      const sent=this.store.lastMessageFacts(role.pair.id,peer.id);
      if(input.stats.covered&&input.stats.workTools===0&&driven)kind='background_zero';
      else if(input.stats.lastWorkAt!==undefined&&input.stats.lastWorkAt>(sent?.createdAt??0))kind='background_unreported';
      else return{};
    }else{
      fact=this.fact(role.background);
      if(!fact||!this.needsNotice(fact)||fact.scope!==turnNativeScope(role.background,role.source))return{};
      kind='foreground_completed';
    }
    return this.store.transaction(()=>{

      if(input.deadline_at!==undefined&&Date.now()>input.deadline_at)return{};
      const id='turn-stop:'+randomUUID(),value=this.segment(peer,role,id,'stop',input.turn_id,input.stats);if(!value)return{};
      if(peer.id===role.foreground.id)this.foregroundState(peer,input.turn_id,true);
      this.store.setSetting(claimKey(peer.id),{scope,turnId:input.turn_id,id});

      const budget=this.budget.status(role.foreground.id);
      this.store.event('turn.end.tip',{peerId:peer.id,turnId:input.turn_id,kind,interventionId:id});
      return{block:turnEndTip(kind,this.meta(role,peer,budget.remaining,budget.limit,fact)),intervention_id:id};
    });
  }
  private guardCause(role:Role,fact:Fact,budget:CompletionWakeStatus){
    const scope=turnNativeScope(role.background,role.source);
    const cause=fact.scope!==scope?'scope':budget.available===false?'budget':
      !this.budget.canAdmit(role.foreground.id,fact.noticeId,turnNativeScope(role.foreground,role.target))?'limited':'pending';
    return{scope,cause} as const;
  }
  refresh(pair:Pair):void {
    const role=this.role(this.store.peer(pair.codex));
    this.updateStartup(pair.codex,role?.background.id===pair.codex?role:undefined);
    if(!role){
      for(const id of pairMemberIds(pair)){
        const background=this.store.peer(id),fact=this.fact(background);
        if(fact?.guard){delete fact.guard;this.store.setSetting(factKey(id),fact);}
        const foreground=this.store.peer(partnerOf(pair,id));
        if(fact?.noticeId){
          const retry=this.notices.get(pair.id,foreground.id,fact.noticeId);if(retry?.retryBeforeSubmit)this.notSubmitted(foreground,[retry]);
          this.notices.cancel(pair.id,foreground.id,fact.noticeId);
        }
      }
      return;
    }
    let fact=this.fact(role.background);if(!fact)return;
    const retry=fact.noticeId?this.notices.get(pair.id,role.foreground.id,fact.noticeId):undefined;
    if(retry?.retryBeforeSubmit){this.notSubmitted(role.foreground,[retry]);fact=this.fact(role.background)!;}
    const budget=this.budget.status(role.foreground.id);
    if(!this.needsNotice(fact)){this.cancel(role,fact);return;}
    const {cause,scope:source}=this.guardCause(role,fact,budget);
    if(fact.guard?.scope!==source||fact.guard.cause!==cause){
      fact.guard={scope:source,cause,since:Date.now()};
      this.store.setSetting(factKey(role.background.id),fact);
    }
    if(cause!=='pending'||this.pendingStop(role,fact)||this.gate(role.background,role.foreground)){
      if(fact.noticeId)this.notices.cancel(pair.id,role.foreground.id,fact.noticeId);return;
    }
    const created=!fact.noticeId;
    fact.noticeId??='background-completed:'+randomUUID();
    const message=turnEndTip('foreground_completed',this.meta(role,role.foreground,Math.max(0,budget.remaining-1),budget.limit,fact));
    const scope=noticeScope(pair,role.foreground,role.background,this.store.bindings.current(role.foreground.id)?.epoch,this.store.bindings.current(role.background.id)?.epoch);
    const notice:RuntimeNotice={id:fact.noticeId,message,state:'pending',source:'background_completed',kind:'background_completed:'+role.background.id,
      factKey:fact.turnId,tier:4,wake:true,readyOnly:true,scope,interventionId:fact.noticeId};
    this.notices.enqueue(pair.id,role.foreground.id,notice);
    this.notices.updatePending(pair.id,role.foreground.id,notice.id,message,scope,fact.turnId);
    if(created)this.store.setSetting(factKey(role.background.id),fact);
  }
  ready(pair:Pair,boundary=false):boolean {
    const role=this.role(this.store.peer(pair.codex)),fact=role?this.fact(role.background):undefined;
    return !!role&&!!fact&&this.needsNotice(fact)&&fact.scope===turnNativeScope(role.background,role.source)&&
      this.budget.canAdmit(role.foreground.id,fact.noticeId,turnNativeScope(role.foreground,role.target))&&!this.pendingStop(role,fact)&&!this.retryHeld(role,fact)&&!this.gate(role.background,role.foreground,boundary?role.foreground.id:undefined);
  }
  admitted(pair:Pair,notice:RuntimeNotice):void {
    const role=this.role(this.store.peer(pair.codex)),fact=role?this.fact(role.background):undefined;
    if(!role||!fact?.noticeId||notice.id!==fact.noticeId&&!notice.componentIds?.includes(fact.noticeId))return;

    this.segment(role.foreground,role,fact.noticeId,'notice');
    fact.observed=fact.turnId;this.store.setSetting(factKey(role.background.id),fact);
    this.store.event('turn.end.notified',{peerId:role.foreground.id,source:role.background.id,turnId:fact.turnId,noticeId:fact.noticeId});
  }
  reservedReady(pair:Pair,noticeId:string):boolean {
    const role=this.role(this.store.peer(pair.codex)),fact=role?this.fact(role.background):undefined;
    return !!role&&fact?.noticeId===noticeId&&fact.state==='completed'&&fact.scope===turnNativeScope(role.background,role.source)&&
      this.budget.reservedAllowed(role.foreground.id,noticeId,turnNativeScope(role.foreground,role.target))&&!this.gate(role.background,role.foreground);
  }
  notSubmitted(peer:Peer,notices:RuntimeNotice[],unsubmittedTurnId?:string):void {
    const value=this.store.setting<Intervention>(segmentKey(peer.id));
    if(value?.kind!=='notice'||value.sessionId!==peer.sessionId||value.entered&&value.turnId!==unsubmittedTurnId||
      !notices.some(notice=>notice.id===value.id||notice.interventionId===value.id||notice.interventionIds?.includes(value.id)))return;
    this.store.transaction(()=>{
      if(!this.budget.beforeSubmitFailed(value.authority,value.id,value.scope,unsubmittedTurnId))return;
      if(value.entered||value.turnId){delete value.entered;delete value.turnId;this.store.setSetting(segmentKey(peer.id),value);}
      const fact=value.backgroundId?this.store.setting<Fact>(factKey(value.backgroundId)):undefined;
      if(fact?.noticeId===value.id&&fact.observed!==undefined){delete fact.observed;this.store.setSetting(factKey(value.backgroundId!),fact);}
    });
  }
  started(peer:Peer,turnId:string,noticeId?:string):void {
    const endpoint=this.store.endpoint(peer.id),value=this.store.setting<Intervention>(segmentKey(peer.id));
    if(!endpoint||!value||value.scope!==turnNativeScope(peer,endpoint)||value.kind!=='notice'||!value.entered||noticeId&&noticeId!==value.id)return;
    if(this.budget.started(value.authority,value.id,value.scope,turnId)){value.turnId=turnId;this.store.setSetting(segmentKey(peer.id),value);}
  }
  entered(peer:Peer,noticeId:string):void {
    const endpoint=this.store.endpoint(peer.id),value=this.store.setting<Intervention>(segmentKey(peer.id));
    if(endpoint&&value?.id===noticeId&&value.scope===turnNativeScope(peer,endpoint)&&!value.entered){value.entered=true;this.store.setSetting(segmentKey(peer.id),value);}
  }
  consumeQueued(peer:Peer,noticeId:string,turnId?:string):boolean {

    const pair=this.store.legacyPairFor(peer.id),role=pair?this.role(peer,this.members(peer,pair)):undefined;
    const value=this.store.setting<Intervention>(segmentKey(peer.id)),fact=role?this.fact(role.background,role.pair.id):undefined;

    if(value?.kind==='notice'&&value.id===noticeId&&value.entered)return !!role&&peer.id===role.foreground.id&&
      value.scope===turnNativeScope(peer,role.target)&&!!turnId&&value.turnId===turnId&&fact?.noticeId===noticeId&&
      fact.state==='completed'&&fact.scope===turnNativeScope(role.background,role.source);
    if(!role||peer.id!==role.foreground.id||value?.id!==noticeId||value.kind!=='notice'||
      value.scope!==turnNativeScope(peer,role.target)||fact?.noticeId!==noticeId||fact.state!=='completed'||
      fact.scope!==turnNativeScope(role.background,role.source)||this.gate(role.background,role.foreground,peer.id)||
      !this.budget.reservedAllowed(value.authority,value.id,value.scope)){
      if(pair&&value?.kind==='notice'&&value.id===noticeId)this.store.transaction(()=>this.notSubmitted(peer,this.notices.outcome(pair.id,peer.id,noticeId,'pending'),turnId));
      return false;
    }
    this.entered(peer,noticeId);if(turnId)this.started(peer,turnId,noticeId);return true;
  }
  scan(peer:Peer,current?:()=>boolean):Promise<boolean> {
    if(peer.host!=='codex'||!peer.sessionId)return Promise.resolve(false);
    if(this.startupChecks.has(peer.id)){this.retryStartupCheck(peer.id);return Promise.resolve(false);}
    const existing=this.scans.get(peer.id);

    return existing?.background?Promise.resolve(false):existing?.work??this.scanNow(peer,current);
  }
  private scanNow(peer:Peer,current?:()=>boolean,background=false):Promise<boolean> {
    const existing=this.scans.get(peer.id);if(existing)return existing.work;
    const work=this.read(peer,current,background).finally(()=>{if(this.scans.get(peer.id)?.work===work)this.scans.delete(peer.id);});
    this.scans.set(peer.id,{work,background});return work;
  }
  private async read(peer:Peer,currentObservation?:()=>boolean,background=false):Promise<boolean> {
    const endpoint=this.store.endpoint(peer.id);if(!endpoint)return false;
    const scope=turnNativeScope(peer,endpoint),before=JSON.stringify(this.fact(peer));
    const file=this.options.source(peer),evidence=background?await catchUpCodexTurnEvidence(file,peer.sessionId!,currentObservation):await readCodexTurnEvidence(file,peer.sessionId!);
    if(currentObservation?.()===false)return false;
    const current=this.store.getPeer(peer.id);
    if(!current)return false;
    const active=this.store.endpoint(peer.id);

    if(!active||turnNativeScope(current,active)!==scope||JSON.stringify(this.fact(current))!==before||evidence.status!=='supported'||!evidence.caughtUp)return false;


    const origins=this.store.setting<Origins>(originsKey(peer.id)),own=origins?.sessionId===peer.sessionId?origins:undefined;
    const prefix=own?.namespace?ownInputPrefix(own.namespace):undefined,legacyIds=new Set(own?.ids);
    const ownInput=(id:string|null)=>id!==null&&(legacyIds.has(id)||prefix&&id.startsWith(prefix)&&requestIdPattern.test(id.slice(prefix.length)));
    const room=this.store.cooperationFor(current.id);
    const watermark=()=>room?.kind==='room'?this.roomBudget.humanInputAt(room.id):this.budget.humanInputAt(peer.id);
    const previous=watermark();
    for(const turn of evidence.turns)if((previous===undefined||turn.startedAt>previous)&&turn.trigger==='user'&&turn.userInputs.length&&
      !turn.userInputs.some(ownInput))this.human(current,turn.turnId,turn.startedAt);
    const humanAt=watermark();
    if(own?.ids.length&&humanAt!==undefined){


      const past=new Set(evidence.turns.filter(turn=>turn.startedAt<=humanAt).flatMap(turn=>turn.userInputs)),ids=own.ids.filter(id=>!past.has(id));
      if(ids.length!==own.ids.length)this.store.setSetting(originsKey(peer.id),{...own,ids});
    }
    if(evidence.openTurnId)return this.members(peer)?.background.id===peer.id?this.begin(peer,evidence.openTurnId):this.members(peer)?.foreground.id===peer.id;
    const latest=evidence.turns.at(-1);
    if(latest&&latest.turnId===evidence.latestTurnId){
      if(this.fact(peer)?.state==='running'&&this.fact(peer)?.turnId!==latest.turnId)this.begin(peer,latest.turnId);
      return this.complete(peer,{turnId:latest.turnId,completedAt:latest.completedAt,stats:this.options.stats(peer,latest.turnId,true),lastWorkAt:latest.lastWorkAt});
    }
    const fact=this.fact(peer);
    if(!fact)return true;

    const end=evidence.latestTurnEnd;
    if(fact.turnId&&fact.turnId===end?.turnId){
      if(end.state==='failed')return this.native(peer,{turnId:end.turnId,state:'failed'});
      return this.complete(peer,{turnId:fact.turnId,completedAt:fact.at??end.completedAt,stats:this.options.stats(peer,fact.turnId,true)});
    }
    return false;
  }
  async origin(peer:Peer,cause:CodexTurnCause):Promise<CodexTurnOrigin> {
    const id=randomUUID(),key=originsKey(peer.id),previous=this.store.setting<Origins>(key),own=previous?.sessionId===peer.sessionId?previous:undefined;
    const namespace=own?.namespace??randomUUID();

    if(!own?.namespace)this.store.setSetting(key,{sessionId:peer.sessionId,ids:own?.ids??[],namespace} satisfies Origins);
    return{turnTrigger:'nxbridge:'+cause+':'+id,clientUserMessageId:ownInputPrefix(namespace)+id};
  }
  status(peer:Peer):TurnEndView {
    const view=this.view(peer);
    if(view.state==='completed'||view.state==='unavailable'&&!view.hold)return view;
    const user_text=completionGuardText(view as CompletionGuardView)??(view.state==='pending'?'后台已做完一轮，正在等待发送完成提醒。':undefined);
    return{...view,...(user_text?{user_text}:{})};
  }
  private view(peer:Peer):TurnEndView {
    const role=this.role(peer);if(!role)return{state:'not_applicable',hold:'no_foreground'};
    const fact=this.fact(role.background),budget=this.budget.status(role.foreground.id);
    const base={background_id:role.background.id,foreground_id:role.foreground.id,background_host:role.background.host,budget};
    if(!fact)return{...base,state:'not_applicable'};
    const value={...base,...(fact.turnId?{turn_id:fact.turnId}:{}),...(fact.at!==undefined?{completed_at:fact.at}:{}),...(fact.reason?{reason:fact.reason}:{})};
    if(fact.state!=='completed')return{...value,state:fact.state};
    if(!this.needsNotice(fact))return{...value,state:'completed'};
    const {scope,cause}=this.guardCause(role,fact,budget);
    const since=fact.guard?.scope===scope&&fact.guard.cause===cause?fact.guard.since:undefined;
    if(cause==='scope')return{...value,state:'unavailable',hold:'native_state_unverified',since};
    if(cause==='budget')return{...value,state:'unavailable',hold:'budget_unavailable',since};
    if(cause==='limited')return{...value,state:'limited',hold:'wake_budget_exhausted'};
    const hold=this.gate(role.background,role.foreground);
    if(hold==='background_busy')return{...value,state:'running',hold};
    if(this.pendingStop(role,fact))return{...value,state:'pending',hold:'foreground_tip_pending',since};
    if(this.retryHeld(role,fact))return{...value,state:'pending',hold:'notice_retry_held',since};
    const wait=hold??(fact.noticeId&&!this.notices.eligible(role.pair.id,role.foreground.id,fact.noticeId)?'notice_cooldown':undefined);
    return{...value,state:'pending',since,...(wait?{hold:wait}:{})};
  }
}
