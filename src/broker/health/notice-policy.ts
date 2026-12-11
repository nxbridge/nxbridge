import type {HealthStorage,RuntimeNotice} from './contracts.js';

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
interface KindCredit {at:number;severity:number;factKey?:string;sequence?:number}
interface CreditSummary {lastAt?:number;kinds:Record<string,KindCredit>}
interface Admission extends CreditSummary {sequence?:number;baseline?:CreditSummary;claims?:Record<string,CreditSummary>}


export type WakeNotice=Pick<RuntimeNotice,'source'|'tier'|'wake'|'kind'|'factKey'|'phase'|'epoch'|'recovery'>;
export function noticeCanWake(notice:WakeNotice,_recipient:string):boolean{
  if(notice.tier!==undefined)return notice.tier===4;
  if(notice.source==='claude_auto_mode')return notice.wake===true&&notice.kind?.startsWith('claude_auto_mode:')===true&&!!notice.factKey;
  if(notice.source==='broker_outage')return notice.kind==='broker_outage'&&notice.phase!=='recovery'&&notice.wake===true&&!!notice.epoch;
  if(notice.kind==='explicit_recovery')return true;
  return notice.source==='managed_recovery'&&notice.phase!=='recovery'&&notice.recovery?.wake===true;
}

export const noticeSignal=(notice:RuntimeNotice)=>({id:notice.id,source:notice.source,tier:noticeTier(notice),wake:noticeTier(notice)===4,...(notice.readyOnly?{readyOnly:true}:{}),...(notice.source==='broker_outage'?{kind:notice.kind,epoch:notice.epoch,since:notice.since,claimedBy:notice.claimedBy}:{})});


export class HealthNoticePolicy {
  private foregroundEdge?: (recipient:string)=>string;
  private foregroundWindow?: (recipient:string)=>boolean;
  constructor(private storage:HealthStorage){}
  bindForegroundEdge(read:(recipient:string)=>string):void{this.foregroundEdge=read;}
  bindForegroundWindow(read:(recipient:string)=>boolean):void{this.foregroundWindow=read;}
  private observedEdge(recipient:string):string|undefined{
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
    if(!noticeCanWake(notice,recipient))return false;
    if(notice.source!=='pair_anomaly')return true;
    return this.storage.getPeer?.(recipient)?.owner==='nxbridge'&&!this.foregroundWindow?.(recipient);
  }
  tier(recipient:string,notice:RuntimeNotice):0|1|2|3|4{
    const tier=noticeTier(notice);
    return notice.source==='pair_anomaly'&&tier===4&&!this.canWake(recipient,notice)?3:tier;
  }
  sameFact(recipient:string,notice:RuntimeNotice):boolean{return notice.factKey!==undefined&&this.state(recipient)?.kinds[notice.kind??notice.source??'runtime']?.factKey===notice.factKey;}
  eligible(recipient:string,notice:RuntimeNotice,now=Date.now()):boolean{
    return this.eligibleWithState(recipient,notice,now,this.state(recipient));
  }
  filterEligible(recipient:string,notices:RuntimeNotice[],now=Date.now()):RuntimeNotice[]{
    const state=this.state(recipient);return notices.filter(notice=>this.eligibleWithState(recipient,notice,now,state));
  }
  private eligibleWithState(recipient:string,notice:RuntimeNotice,now:number,state:Admission|undefined):boolean{
    if(noticeTier(notice)<3)return false;
    if(notice.recipientSessionId!==undefined&&this.storage.getPeer?.(recipient)?.sessionId!==notice.recipientSessionId)return false;
    if(notice.subjectSession&&this.storage.getPeer?.(notice.subjectSession.id)?.sessionId!==notice.subjectSession.sessionId)return false;
    const retry=notice.retryBeforeSubmit===true;
    if(retry&&this.retryHold(recipient,notice))return false;
    const last=state?.kinds[notice.kind??notice.source??'runtime'];
    if(!retry&&notice.factKey!==undefined&&last?.factKey===notice.factKey)return false;
    if(notice.source==='takeover_permission_change'||notice.source==='takeover_permission_result')return true;

    if(notice.kind==='explicit_recovery'||notice.source==='managed_recovery'&&notice.factKey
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
    for(const notice of notices)if(notice.phase!=='recovery')credit.kinds[notice.kind??notice.source??'runtime']={at:now,sequence,severity:notice.severity??1,...(notice.factKey!==undefined?{factKey:notice.factKey}:{})};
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
