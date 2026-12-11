import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {resetTimestamp,type ResetEvidence} from '../../hosts/provider-reset-signals.js';

export interface ProviderPause {
  version?:1;
  kind:'model_unavailable'|'auth_required'|'spend_cap'|'provider_error'|'quota'|'unconfirmed';
  scope?:'member'|'account';
  accountKey?:string;
  launchKey?:string;
  model?:string;
  attempts:number;
  sameResetAttempts?:number;
  resumeAt?:number;
  configFingerprint:string;
  observedAt:number;
  failureTurnId?:string;
  reset?:ResetEvidence;
  released?:true;
  releasedAt?:number;
}

export const providerPauseWaiting=(pause:ProviderPause|undefined,now=Date.now()):boolean=>
  !!pause&&!pause.released&&(pause.resumeAt===undefined||pause.resumeAt>now);

export function resetPause(
  evidence:ResetEvidence,at:number,configFingerprint:string,turnId:string,previous?:ProviderPause,jitter=Math.floor(Math.random()*5001),
):ProviderPause|undefined{
  const {resetsAt,precision}=evidence;
  if(!resetTimestamp(resetsAt,at)||turnId===previous?.failureTurnId)return;
  const older=previous?.reset&&resetsAt<=previous.reset.resetsAt;
  if(older&&providerPauseWaiting(previous,at))return {...previous,failureTurnId:turnId};
  const sameResetAttempts=older?(previous.sameResetAttempts??0)+1:0;
  if(resetsAt<=at&&!older)return;

  const resumeAt=older?at+[0,60000,180000][sameResetAttempts]!:
    resetsAt+30000+(precision==='minute'?60000:0)+jitter;
  return {version:1,kind:'quota',scope:'member',attempts:1,configFingerprint,observedAt:at,
    reset:older?previous.reset:evidence,failureTurnId:turnId,sameResetAttempts,
    ...(sameResetAttempts>2?{released:true}:{resumeAt})};
}

const memberKey=(id:string)=>'providerPause:'+id;
const accountKey=(id:string,bucket?:string)=>'providerPauseAccount:'+id+(bucket?':'+encodeURIComponent(bucket):'');
const failureKey=(id:string)=>'providerPauseFailure:'+id;
interface ProviderFailureFact {route:string;turnId:string;covered?:true}

export class ProviderPauses {
  constructor(private store:Store){}

  migrateAgy():void{
    for(const key of this.store.settingKeys('agyRoomStatus'))this.store.transaction(()=>{
      const old=this.store.setting<Record<string,unknown>&{providerPause?:ProviderPause;membershipId?:string}>(key);
      if(!old?.providerPause)return;
      const {providerPause,...status}=old,id=key.slice('agyRoomStatus:'.length);
      if(this.store.cooperationFor(id)?.membershipId===old.membershipId&&!this.member(id))
        this.setMember(id,{...providerPause,version:1,scope:'member',sameResetAttempts:0});
      if(status.nextAt===providerPause.resumeAt)delete status.nextAt;
      this.store.setSetting(key,status);
    });
  }

  member(id:string):ProviderPause|undefined{return this.store.setting(memberKey(id));}
  setMember(id:string,value:ProviderPause|undefined):void{
    if(value)this.store.setSetting(memberKey(id),value);
    else this.store.deleteSetting(memberKey(id));
  }
  failure(id:string,route:string,turnId:string):ProviderFailureFact|undefined{
    return this.store.setting<ProviderFailureFact[]>(failureKey(id))?.find(row=>row.route===route&&row.turnId===turnId);
  }
  recordFailure(id:string,route:string,turnId:string,covered?:true):void{
    const key=failureKey(id),previous=this.store.setting<ProviderFailureFact[]>(key)??[];
    const facts=previous.filter(row=>row.route===route&&row.turnId!==turnId).slice(-15);
    this.store.setSetting(key,[...facts,{route,turnId,...(covered?{covered}:{})}]);
  }
  account(id:string,bucket?:string):ProviderPause|undefined{return this.store.setting(accountKey(id,bucket));}
  accounts(id:string):ProviderPause[]{
    const key=accountKey(id),keys=[key,...this.store.settingKeys(key)];
    return keys.flatMap(key=>{const pause=this.store.setting<ProviderPause>(key);return pause?[pause]:[];});
  }
  setAccount(id:string,value:ProviderPause):void{this.store.setSetting(accountKey(id,value.reset?.bucketKey),value);}
  releaseMember(id:string,at=Date.now()):void{
    const pause=this.member(id);
    if(pause&&!pause.released)this.setMember(id,{...pause,released:true,releasedAt:at});
  }
  releaseAccount(id:string,bucket?:string,at=Date.now()):void{
    const pause=this.account(id,bucket);
    if(pause&&!pause.released)this.setAccount(id,{...pause,released:true,releasedAt:at});
  }

  prune(accounts:ReadonlySet<string>,now=Date.now()):void{
    for(const key of this.store.settingKeys('providerPause')){
      const id=key.slice('providerPause:'.length);
      if(!this.store.getPeer(id)||!this.store.cooperationFor(id))this.store.deleteSetting(key);
    }
    for(const key of this.store.settingKeys('providerPauseAccount')){
      const id=key.slice('providerPauseAccount:'.length).split(':')[0]!,pause=this.store.setting<ProviderPause>(key);
      if(!accounts.has(id)&&pause&&!providerPauseWaiting(pause,now)&&now-pause.observedAt>86400000)
        this.store.deleteSetting(key);
    }
    for(const key of this.store.settingKeys('codexAccountRateLimits')){
      const id=key.slice('codexAccountRateLimits:'.length).split(':')[0]!,rate=this.store.setting<{at:number}>(key);
      if(rate&&!accounts.has(id)&&now-rate.at>86400000)this.store.deleteSetting(key);
    }
  }
}

export const providerPauseFact=(peer:Peer,pause:ProviderPause):string=>
  JSON.stringify([peer.id,pause.kind,pause.reset?.resetsAt??pause.observedAt]);

export function providerPauseView(pause:ProviderPause|undefined,heldCount:number){
  if(!pause||!providerPauseWaiting(pause))return;
  const {kind,scope='member',observedAt,resumeAt,model,reset}=pause;
  return {kind,scope,observedAt,resumeAt,model,windowLabel:reset?.windowLabel,resetsAt:reset?.resetsAt,
    modelGroup:reset?.modelGroup,alternativeGroups:reset?.alternativeGroups,heldCount};
}
