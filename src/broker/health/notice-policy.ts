import {roomNoticeTurnKey,type HealthStorage,type RuntimeNotice} from './contracts.js';
import {agyStatusKey} from '../rooms/agy-receipt.js';
import {providerPauseFact} from './provider-pause.js';
import {sameEffect,sameSessionCredit,type EffectScope} from '../../storage/effect-scope.js';

export const HEALTH_NOTICE_INTERVAL_MS=60000;
export const HEALTH_NOTICE_REPEAT_MS=600000;
export const HEALTH_UNVERIFIED_MS=60000;
export const noticeForegroundKey=(recipient:string)=>'turnEndForeground:'+recipient;
const INITIAL_RETRY_EDGE=JSON.stringify([null,'initial']);
export function noticeTier(notice:RuntimeNotice):0|1|2|3|4{
  if(notice.tier!==undefined)return notice.tier;
  if(notice.kind==='explicit_recovery')return 4;
  if(notice.phase==='recovery'||notice.kind==='bridge_restart'||notice.kind==='provider_recovered')return 2;
  if(notice.source==='managed_recovery')return notice.recovery?.wake?4:1;
  if(notice.source==='idle_unanswered')return 3;
  if(notice.source==='pair_anomaly'&&/:(?:hooks_timeout|hooks_missing|contract_inactive|native_denied)$/.test(notice.kind??''))return 1;
  if(notice.source==='claude_auto_mode'||notice.source==='broker_outage')return notice.wake?4:3;
  return 3;
}
interface KindCredit {at:number;severity:number;factKey?:string;sequence?:number;effect?:EffectScope}
interface CreditSummary {lastAt?:number;kinds:Record<string,KindCredit>}
interface Admission extends CreditSummary {sequence?:number;baseline?:CreditSummary;claims?:Record<string,CreditSummary>}


export type WakeNotice=Pick<RuntimeNotice,'source'|'tier'|'wake'|'kind'|'factKey'|'phase'|'epoch'|'recovery'|'waitingOnFailure'|'subjectId'|'effect'>;
export const terminalIssue=(kind:string)=>kind==='turn_failed'||kind==='continuation_failed'||kind==='pickup_exhausted';
export function terminalWake(notice:WakeNotice):boolean{
  return notice.source==='pair_anomaly'&&notice.tier===4&&notice.waitingOnFailure===true&&!!notice.factKey&&
    terminalIssue(notice.kind?.split(':').at(-1)??'');
}
export function noticeCanWake(notice:WakeNotice,_recipient:string):boolean{

  if(notice.kind==='room:reply_owed')return false;
  if(notice.tier!==undefined)return notice.tier===4;
  if(notice.source==='claude_auto_mode')return notice.wake===true&&notice.kind?.startsWith('claude_auto_mode:')===true&&!!notice.factKey;
  if(notice.source==='broker_outage')return notice.kind==='broker_outage'&&notice.phase!=='recovery'&&notice.wake===true&&!!notice.epoch;
  if(notice.kind==='explicit_recovery')return true;
  return notice.source==='managed_recovery'&&notice.phase!=='recovery'&&notice.recovery?.wake===true;
}

export const noticeSignal=(notice:RuntimeNotice)=>({id:notice.id,source:notice.source,tier:noticeTier(notice),wake:noticeTier(notice)===4,...(notice.readyOnly?{readyOnly:true}:{}),...(notice.source==='broker_outage'?{kind:notice.kind,epoch:notice.epoch,since:notice.since,claimedBy:notice.claimedBy}:{})});

function coveredByAdmission(notice:RuntimeNotice,last?:KindCredit):boolean{
  const fact=notice.factKey;
  if(fact===undefined||last?.factKey===undefined)return false;
  if(last.factKey===fact)return true;

  if(!/^(?:room:health|provider_health):[^:]+:(delivery_\w+|context_stuck|reply_socket_conflict)$/.test(notice.kind??''))return false;

  try{
    const previous=JSON.parse(last.factKey),current=JSON.parse(fact);
    if(!Array.isArray(previous)||!Array.isArray(current))return false;
    const prior=new Set(previous);
    return current.every(id=>prior.has(id));
  }catch{return false;}
}


export class HealthNoticePolicy {
  private foregroundEdge?: (recipient:string)=>string;
  private foregroundWindow?: (recipient:string)=>boolean;
  constructor(private storage:HealthStorage,private historyReview?:(id:string)=>boolean){}

  private historyNotice(notice:WakeNotice):boolean{
    if(!this.historyReview||!notice.kind)return false;
    const id=notice.subjectId??notice.effect?.subjectId;
    if(id&&notice.kind==='room:health:'+id+':provider_pause'){
      const subject=this.storage.getPeer?.(id);
      if(subject?.host!=='agy'||!this.historyReview(id))return false;
      const failure=this.storage.setting<{turnFailure?:{code:string;at:number}}>(agyStatusKey(id))?.turnFailure;
      return failure?.code==='agy_session_not_found_after_reconfig'&&
        notice.factKey===providerPauseFact(subject,{kind:'unconfirmed',observedAt:failure.at});
    }
    return !!id&&(notice.kind==='managed_recovery:'+id||notice.kind==='room:managed_recovery:'+id||
      notice.kind==='pair_anomaly:'+id+':launch_failed'||notice.kind==='room:health:'+id+':launch_failed'||
      notice.kind==='room:health:'+id+':turn_failed'&&this.storage.getPeer?.(id)?.host==='agy')&&this.historyReview(id);
  }
  bindForegroundEdge(read:(recipient:string)=>string):void{this.foregroundEdge=read;}
  bindForegroundWindow(read:(recipient:string)=>boolean):void{this.foregroundWindow=read;}
  private observedEdge(recipient:string):string|undefined{

    if(this.storage.cooperationFor?.(recipient)?.kind==='room')
      return this.storage.setting<{edge?:string}>(roomNoticeTurnKey(recipient))?.edge;
    if(this.foregroundEdge)return this.foregroundEdge(recipient);
    const state=this.storage.setting<{scope:string;edge:string}>(noticeForegroundKey(recipient));
    return state?JSON.stringify([state.scope,state.edge]):undefined;
  }
  retryHold(recipient:string,notice:RuntimeNotice):'notice_retry_held'|undefined{
    const retry=notice.completionRetry;

    if(notice.retryBeforeSubmit&&retry&&retry.offers>=2&&retry.edge===(this.observedEdge(recipient)??retry.edge))return'notice_retry_held';
  }
  private key(recipient:string):string{return 'healthNoticeAdmission:'+recipient;}
  private state(recipient:string):Admission|undefined{return this.storage.setting<Admission>(this.key(recipient));}
  private merge(baseline:CreditSummary,credits:CreditSummary[]):CreditSummary{
    const result={lastAt:baseline.lastAt,kinds:{...baseline.kinds}};
    for(const credit of credits){
      if(credit.lastAt!==undefined)result.lastAt=Math.max(result.lastAt??-Infinity,credit.lastAt);
      for(const [kind,value] of Object.entries(credit.kinds))if((result.kinds[kind]?.sequence??0)<=(value.sequence??0))result.kinds[kind]=value;
    }
    return result;
  }
  private ledger(value:Admission|undefined):Admission{
    const state=value??{kinds:{}};state.sequence??=0;state.claims??={};
    state.baseline??={lastAt:state.lastAt,kinds:{...state.kinds}};
    const projected=this.merge(state.baseline,Object.values(state.claims));

    for(const [kind,credit] of Object.entries(state.kinds)){
      const prior=projected.kinds[kind];
      if(credit.sequence===undefined&&(!prior||credit.at!==prior.at||credit.severity!==prior.severity||credit.factKey!==prior.factKey))state.baseline.kinds[kind]={...credit,sequence:++state.sequence};
    }
    if(state.lastAt!==undefined&&state.lastAt>(projected.lastAt??-Infinity))state.baseline.lastAt=state.lastAt;
    return state;
  }
  private save(recipient:string,state:Admission):void{
    Object.assign(state,this.merge(state.baseline!,Object.values(state.claims!)));
    this.storage.setSetting(this.key(recipient),state.lastAt===undefined?null:state);
  }
  canWake(recipient:string,notice:WakeNotice):boolean{
    if(!noticeCanWake(notice,recipient)||this.historyNotice(notice))return false;
    if(notice.source!=='pair_anomaly')return true;
    const peer=this.storage.getPeer?.(recipient);
    if(terminalWake(notice)&&peer?.state==='ready')return true;
    return peer?.owner==='nxbridge'&&!this.foregroundWindow?.(recipient);
  }

  presentation(recipient:string,notice:RuntimeNotice):{tier:0|1|2|3|4;wake:boolean}{
    const tier=noticeTier(notice),wake=this.canWake(recipient,notice);
    return {tier:notice.source==='pair_anomaly'&&tier===4&&!wake?3:tier,wake};
  }
  private priorCredit(notice:RuntimeNotice,state:Admission|undefined){
    const last=state?.kinds[notice.kind??notice.source??'runtime'];
    if(!last?.effect||sameEffect(last.effect,notice.effect,this.storage.bindings))return last;

    if(notice.source==='pair_anomaly'&&notice.kind?.endsWith(':turn_failed')&&notice.factKey&&last.factKey===notice.factKey&&
      notice.effect&&sameSessionCredit(last.effect,notice.effect)){
      const host=this.storage.getPeer?.(notice.effect.subjectId)?.host;
      if(host==='codex'||host==='agy')return last;
    }
  }
  sameFact(recipient:string,notice:RuntimeNotice):boolean{
    return notice.factKey!==undefined&&coveredByAdmission(notice,this.priorCredit(notice,this.state(recipient)));
  }
  eligible(recipient:string,notice:RuntimeNotice,now=Date.now()):boolean{
    return this.eligibleWithState(recipient,notice,now,this.state(recipient));
  }
  filterEligible(recipient:string,notices:RuntimeNotice[],now=Date.now()):RuntimeNotice[]{
    const state=this.state(recipient);return notices.filter(notice=>this.eligibleWithState(recipient,notice,now,state));
  }
  private eligibleWithState(recipient:string,notice:RuntimeNotice,now:number,state:Admission|undefined):boolean{
    if(noticeTier(notice)<3||this.historyNotice(notice))return false;
    if(notice.recipientSessionId!==undefined&&this.storage.getPeer?.(recipient)?.sessionId!==notice.recipientSessionId)return false;
    if(notice.subjectSession&&this.storage.getPeer?.(notice.subjectSession.id)?.sessionId!==notice.subjectSession.sessionId)return false;
    const retry=notice.retryBeforeSubmit===true;
    if(retry&&this.retryHold(recipient,notice))return false;
    const last=this.priorCredit(notice,state);
    if(!retry&&coveredByAdmission(notice,last))return false;
    if(notice.source==='takeover_permission_change'||notice.source==='takeover_permission_result')return true;

    if(notice.kind==='explicit_recovery'||notice.kind==='room:retry_pickup'||notice.source==='managed_recovery'&&notice.factKey
      &&/^codex_recycle_(?:decision|result|held|acceptance_lapsed):/.test(notice.kind??''))return true;
    if(state?.lastAt!==undefined&&now-state.lastAt<HEALTH_NOTICE_INTERVAL_MS)return false;
    if(retry)return true;

    if(notice.source==='background_completed'&&notice.factKey!==undefined)return true;
    if(notice.source==='managed_recovery'&&notice.recovery?.wake===true)return true;
    if(notice.phase==='recovery')return true;
    return !last||now-last.at>=HEALTH_NOTICE_REPEAT_MS||(notice.severity??1)>last.severity;
  }
  claim(recipient:string,batchId:string,notices:RuntimeNotice[],now=Date.now()):void{
    const observed=notices.length?this.observedEdge(recipient):undefined;

    for(const notice of notices){
      const edge=observed??notice.completionRetry?.edge??INITIAL_RETRY_EDGE;
      notice.completionRetry={edge,offers:notice.completionRetry?.edge===edge?notice.completionRetry.offers+1:1,at:now};
      delete notice.retryBeforeSubmit;
    }
    notices=notices.filter(notice=>notice.consumesNoticeCredit!==false);
    if(!notices.length)return;
    const state=this.ledger(this.state(recipient)),sequence=state.sequence!+1,credit:CreditSummary={lastAt:now,kinds:{}};state.sequence=sequence;
    for(const notice of notices)if(notice.phase!=='recovery')credit.kinds[notice.kind??notice.source??'runtime']={
      at:now,sequence,severity:notice.severity??1,effect:notice.effect,...(notice.factKey!==undefined?{factKey:notice.factKey}:{})};
    state.claims![batchId]=credit;this.save(recipient,state);
  }
  admit(recipient:string,notices:RuntimeNotice[],now=Date.now()):void{
    if(!notices.length)return;

    const batchId=notices[0]!.id;this.claim(recipient,batchId,notices,now);this.resolve(recipient,batchId,true);
  }
  resolve(recipient:string,batchId:string,credited:boolean):void{
    const value=this.state(recipient);if(!value?.claims?.[batchId])return;
    const state=this.ledger(value),credit=state.claims![batchId]!;
    if(credited)state.baseline=this.merge(state.baseline!,[credit]);
    delete state.claims![batchId];this.save(recipient,state);
  }
}
