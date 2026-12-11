import {createHash} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {displayTimestamp} from '../../shared/time.js';
import {TURN_FAILED_SETTLE_MS,turnFailedText,type PairIssue} from '../pairing/pair-anomalies.js';
import {providerPauseFact,type ProviderPause} from './provider-pause.js';
import type {DeliveryHealth} from './delivery.js';
import type {TurnHealth} from './turn-health.js';

interface Destination {peer:Peer;scope:string}
interface NoticeRef {id:string;kind:string;target:string;scope:string;fact:string}
interface GroupFacts {groupId?:string;scope:string;issues:PairIssue[];notices:NoticeRef[]}
interface GroupObservation {
  id:string;kind:'pair'|'room';subject:Peer;membershipId?:string|null;peers:()=>Destination[];issues:PairIssue[];
  health?:TurnHealth;pause?:ProviderPause;
}
const keyFor=(peer:Peer)=>'groupHealthFacts:'+peer.id;
const issueFact=(issue:PairIssue)=>issue.factKey??issue.kind;
const looksSettled=(peer:Peer)=>['ready','unknown','offline'].includes(peer.state);
const idFor=(scope:string,kind:string,fact:string,target:Destination)=>
  'group-health:'+createHash('sha256').update(JSON.stringify([scope,kind,fact,target.scope])).digest('hex');
export const isGroupHealthWake=(kind:string|undefined)=>kind?.startsWith('room:health:')===true;

export class GroupHealthNotices {
  constructor(private store:Store,private delivery:DeliveryHealth){}

  issues(peer:Peer):PairIssue[]{return this.store.setting<GroupFacts>(keyFor(peer))?.issues??[];}

  refresh(input:GroupObservation,now=Date.now()):void{
    const {id,kind,subject,peers,health,pause}=input;
    const key=keyFor(subject),previous=this.store.setting<GroupFacts>(key);
    const scope=JSON.stringify([id,input.membershipId,subject.sessionId,this.store.bindings.current(subject.id)?.epoch]);
    const issues=input.issues.map(issue=>{
      const first=previous?.scope===scope&&previous.issues.find(old=>old.kind===issue.kind&&issueFact(old)===issueFact(issue));
      return {...issue,message:redactDiagnosticText(issue.message).slice(0,1400),
        firstSeenAt:first?first.firstSeenAt:issue.kind==='turn_failed'?health?.lastEventAt??now:now};
    });
    if(pause){
      const reset=pause.reset?.resetsAt,resume=pause.resumeAt;
      const details=[pause.kind,pause.reset?.windowLabel,pause.model,pause.reset?.modelGroup].filter(Boolean).join(', ');
      const message=[`${subject.name} (${subject.host}) provider pause (${details}).`,
        reset===undefined?'':`Provider reset ${displayTimestamp(reset)}.`,
        resume===undefined?'':`Automatic delivery can resume at ${displayTimestamp(resume)}.`,
        'Pending messages stay queued. The failed turn is not replayed.'].filter(Boolean).join(' ');
      issues.push({kind:'provider_pause',message,factKey:providerPauseFact(subject,pause),tier:4,firstSeenAt:pause.observedAt});
    }
    if(!issues.length&&!previous?.notices?.length){
      const value={groupId:id,scope,issues,notices:[]};
      if(JSON.stringify(value)!==JSON.stringify(previous))this.store.setSetting(key,value);
      return;
    }
    const notices:NoticeRef[]=[];
    this.store.transaction(()=>{
      for(const issue of issues){
        if(pause&&issue.kind==='turn_failed')continue;
        const tier=this.tier(subject,issue,now);
        if(tier<3)continue;
        const message=issue.kind==='turn_failed'&&subject.host!=='agy'?turnFailedText(subject,health,issue):
          'nxbridge runtime monitor (system notice). '+redactDiagnosticText(issue.message).slice(0,1400);
        for(const target of peers()){
          if(target.peer.id===subject.id&&!['mod_missing','mod_stale'].includes(issue.kind))continue;
          const fact=issueFact(issue),noticeId=idFor(scope,issue.kind,fact,target);
          const noticeTier=tier===4?4:3;
          notices.push({id:noticeId,kind:issue.kind,target:target.peer.id,scope:target.scope,fact});
          if(previous?.notices.some(old=>old.id===noticeId)){
            const existing=this.delivery.get(id,target.peer.id,noticeId);
            if(existing&&existing.message!==message)
              this.delivery.updatePending(id,target.peer.id,noticeId,message,target.scope,fact,{tier:noticeTier});
            continue;
          }
          this.delivery.enqueue(id,target.peer.id,{id:noticeId,source:'pair_anomaly',state:'pending',scope:target.scope,
            kind:(kind==='room'?'room:health:':'provider_health:')+subject.id+':'+issue.kind,
            issueKey:subject.id+':'+issue.kind,factKey:fact,message,tier:noticeTier,wake:noticeTier===4,
            ...(subject.sessionId?{subjectSession:{id:subject.id,sessionId:subject.sessionId}}:{})});
          this.store.event('health.group.alert',{groupId:id,memberId:subject.id,recipient:target.peer.id,kind:issue.kind,fact},[subject.id,target.peer.id]);
        }
      }
      for(const before of previous?.notices??[]){
        if(notices.some(current=>current.id===before.id))continue;
        const admitted=this.delivery.reconcileNotice(previous?.groupId??id,before.target,before.id);
        if(previous?.scope===scope&&!pause&&before.kind==='provider_pause'&&admitted&&this.heldWork(id,kind,subject,before.target)){
          const target=peers().find(dest=>dest.peer.id===before.target&&dest.scope===before.scope);
          if(target)this.delivery.enqueue(id,before.target,{id:before.id+':resumed',source:'pair_anomaly',state:'pending',tier:3,
            kind:(kind==='room'?'room:health:':'provider_health:')+subject.id+':provider_resumed',
            scope:target.scope,phase:'recovery',message:`nxbridge runtime monitor. ${subject.name} (${subject.host}) is eligible for queued delivery again.`});
        }
      }
      const value={groupId:id,scope,issues,notices};
      if(JSON.stringify(value)!==JSON.stringify(previous))this.store.setSetting(key,value);
    });
  }

  private tier(peer:Peer,issue:PairIssue,now:number):number{
    const age=now-(issue.firstSeenAt??now);
    if(issue.tier)return age>=(issue.settleMs??0)?issue.tier:1;
    switch(issue.kind){
      case 'turn_failed':return issue.terminal&&looksSettled(peer)&&age>=TURN_FAILED_SETTLE_MS?4:1;
      case 'continuation_failed':case 'pickup_exhausted':return issue.terminal&&peer.state==='ready'?4:1;
      case 'hooks_missing':case 'hooks_timeout':case 'native_denied':case 'contract_inactive':case 'turn_silent':
      case 'tool_wait':case 'progress_unverified':case 'provider_retry':case 'turn_retrying':return 1;
      default:return 3;
    }
  }

  private heldWork(group:string,kind:'pair'|'room',subject:Peer,recipient:string):boolean{
    return kind==='pair'?this.store.deliveryCounts(group,recipient).accepted>0:
      this.store.rooms.pendingGroupActivity(subject.id,{includePaused:true})
        .some(item=>item.delivery.state==='accepted'&&item.message.senderId===recipient);
  }
}
