import {randomUUID} from 'node:crypto';
import {currentMemberStamp,effectEndpoint,effectReader,functionalDeliveryAt} from '../../storage/effect-scope.js';
import {memberEnabled} from '../member-control.js';
import {skipClaudeHoldNotice} from '../rooms/claude-approval.js';
import type {MessageFacts,Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {DELIVERY_GRACE_MS,FLAP_MS,deliveryOverdue,dependencyTimed,issueTier,type PairIssue} from '../pairing/pair-anomalies.js';
import {providerPauseFact,type ProviderPause} from './provider-pause.js';
import {openingFailureText,pauseText,roomHealthText} from './group-health-text.js';
import type {CooperationTips} from '../delivery/cooperation-tips.js';
import {projectBusyReplies} from './room-busy.js';
import type {DeliveryHealth} from './delivery.js';
import {refreshHealth,type ApplyChange} from './refresh.js';
import {noticeTier,terminalIssue,terminalWake} from './notice-policy.js';
import {deliveryHealthKey,roomNoticeScope,type RuntimeNotice} from './contracts.js';
import type {TurnHealth} from './turn-health.js';
import {displayTimestamp} from '../../shared/time.js';
import {codexImageNotice} from '../../hosts/codex/codex-model-request.js';
import {currentRecoveryScope,type ManagedIncident} from '../recovery/managed-recovery.js';
import {missingClaudeInboxModelText,missingCodexSocketModelText,missingPath,type IncidentStatus} from './runtime-incidents.js';

interface Destination {peer:Peer;scope:string}
export interface NoticeRef {id:string;kind:string;target:string;scope:string;fact:string;held?:true}
interface GroupFacts {groupId?:string;scope:string;issues:PairIssue[];notices:NoticeRef[];gone?:(PairIssue&{goneAt:number})[]}
interface GroupObservation {
  id:string;kind:'pair'|'room';subject:Peer;membershipId?:string|null;peers:(include?:(id:string)=>boolean)=>Destination[];issues:PairIssue[];
  invalidatePeers?:()=>void;
  cooperation?:CooperationTips;
  health?:TurnHealth;pause?:ProviderPause;messages?:MessageFacts[];
  recovery?:ManagedIncident;incident?:Pick<IncidentStatus,'code'|'message'|'retryAt'|'affectedMessageIds'|'state'>;
}
interface Work {messages:MessageFacts[];dependencySince?:number;expected:boolean;owed:boolean;contact?:number}
const keyFor=(peer:Peer)=>'groupHealthFacts:'+peer.id;
const sameIssue=(a:PairIssue,b:PairIssue)=>a.kind===b.kind&&a.factKey===b.factKey;
const isDelivery=(issue:PairIssue)=>issue.kind.startsWith('delivery_')||issue.kind==='context_stuck'||issue.kind==='reply_socket_conflict';
const isOwn=(issue:PairIssue)=>issue.kind==='mod_missing'||issue.kind==='mod_stale'||issue.kind==='hooks_idle_hint';
export const isGroupHealthWake=(kind:string|undefined)=>kind?.startsWith('room:health:')===true;


export function currentTerminalNotices(store:Store,peer:Peer,roomId:string,membershipId:string,admittedId?:string){
  const notices=store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(roomId,peer.id))?.notices;
  const result=new Map<string,{subject:Peer;body:string;failed:boolean}>();
  if(!notices||peer.state!=='ready')return result;
  const binding=store.bindings.current(peer.id),endpoint=effectEndpoint(store,peer,binding);
  if(endpoint===null)return result;
  const scope=roomNoticeScope(roomId,membershipId,peer,endpoint?.epoch,binding?.epoch);
  const reader=effectReader(store,roomId,peer.id);
  for(const notice of notices){
    if(!terminalWake(notice)||notice.scope!==scope||!notice.subjectSession||!isGroupHealthWake(notice.kind)||
      notice.effect?.subjectId!==notice.subjectSession.id||reader.status(notice.effect)!=='ready')continue;
    if(admittedId?notice.id!==admittedId||notice.batchId!==admittedId:notice.admitted||notice.state!=='pending')continue;
    const subject=store.getPeer(notice.subjectSession.id);
    if(!subject||subject.sessionId!==notice.subjectSession.sessionId||!/^[-0-9a-f]{36}$/i.test(subject.id)||subject.state==='busy')continue;
    const current=store.setting<GroupFacts>(keyFor(subject));
    if(current?.groupId!==roomId||current.scope!==notice.effect.subject||
      !current.notices.some(row=>row.id===notice.id&&row.target===peer.id&&row.scope===scope&&row.fact===notice.factKey))continue;
    const failed=notice.kind!.endsWith(':turn_failed');
    const failure=failed?current.issues.find(issue=>issue.kind==='turn_failed'&&issue.factKey===notice.factKey):undefined;
    if(subject.host==='agy'&&failure?.openingFailure){
      result.set(notice.id,{subject,failed,body:'nxbridge: member '+subject.id+' '+openingFailureText});
      continue;
    }
    const image=subject.host==='codex'&&failure?.codexImage;
    if(image){
      result.set(notice.id,{subject,failed,body:'nxbridge: member '+subject.id+' stopped. '+codexImageNotice(image==='paused')});
      continue;
    }
    const reason=failed?'its turn failed':notice.kind!.endsWith(':pickup_exhausted')?'automatic wake attempts ran out':'automatic continuation failed';
    result.set(notice.id,{subject,failed,body:'nxbridge: member '+subject.id+' stopped because '+reason+'. Check nxbridge status for details. Decide whether to take over or message it. Do not resend earlier messages.'});
  }
  return result;
}

export class GroupHealthNotices {
  constructor(private store:Store,private delivery:DeliveryHealth){}

  issues(peer:Peer):PairIssue[]{
    const saved=this.store.setting<GroupFacts>(keyFor(peer));
    if(!saved||saved.issues?.length===0)return[];
    const member=this.store.cooperationFor(peer.id);
    const scope=currentMemberStamp(this.store,peer,member,this.store.bindings.current(peer.id));
    return scope!==null&&saved.scope===scope?saved.issues.filter(issue=>issue.kind!=='hooks_idle_hint'&&
      !(member?.kind==='room'&&issue.kind==='contract_inactive')):[];
  }

  clear(groupId:string,subject:Peer):void{
    refreshHealth(this.store,apply=>{
      const key=keyFor(subject),previous=this.store.setting<GroupFacts>(key);
      if(previous?.groupId!==groupId)return;
      for(const notice of previous.notices)this.delivery.reconcileNotice(groupId,notice.target,notice.id,apply);
      apply(()=>this.store.setSetting(key,null));
    });
  }

  private work(input:GroupObservation,targets:Destination[],issues:PairIssue[]):Map<string,Work>{
    const {id,kind,subject}=input,work=new Map<string,Work>();
    const entry=(member:string)=>{
      let row=work.get(member);
      if(!row){row={messages:[],expected:false,owed:false};work.set(member,row);}
      return row;
    };
    const waiting=(member:string,since:number)=>{
      const row=entry(member);
      row.dependencySince=Math.min(row.dependencySince??since,since);
    };
    for(const message of input.messages??this.store.deliveryIssueFacts(id,subject.id)){

      if(message.claudeRefusal)continue;
      entry(message.from).messages.push(message);
      if(message.state!=='refused'&&message.state!=='expired')waiting(message.from,message.createdAt);
    }

    if(issues.some(issue=>!isDelivery(issue)&&!isOwn(issue))){
      if(kind==='room'){
        for(const duty of this.store.roomHealthReplies(id,subject.id)){
          if(duty.recipient===subject.id){waiting(duty.sender,duty.since);entry(duty.sender).expected=true;}
          else entry(duty.recipient).owed=true;
        }
      }else{
        for(const target of targets)if(target.peer.id!==subject.id){
          for(const message of this.store.expectedReplyFacts(id,subject.id)){
            waiting(message.from,message.updatedAt);entry(message.from).expected=true;
          }
          if(this.store.expectedReplyFacts(id,target.peer.id).length)entry(target.peer.id).owed=true;
        }
      }
    }
    if(issues.some(dependencyTimed)){
      for(const [member,row] of work)if(row.dependencySince!==undefined)
        row.contact=Math.max(functionalDeliveryAt(this.store,subject.id,member)??0,this.store.roomLastContact(id,subject.id,member)??0);
    }
    return work;
  }

  private notice(input:GroupObservation,issue:PairIssue,work:Work|undefined,now:number,acceptedCovered:boolean){
    const {subject,health,pause}=input;
    const waiting=work?.dependencySince!==undefined;
    let rows:MessageFacts[]=[];
    if(issue.kind==='reply_socket_conflict'||issue.kind==='delivery_unsettled'||issue.kind==='settings_unverified'){
      const conflict=issue.kind==='reply_socket_conflict',settings=issue.kind==='settings_unverified';
      const affected=work?.messages.filter(row=>conflict?row.state==='accepted'&&input.incident?.affectedMessageIds?.includes(row.id):
        settings?['accepted','held','sending','runtimeQueued','unknown'].includes(row.state):['sending','runtimeQueued','unknown'].includes(row.state))??[];
      if(!affected.length)return;
      const ids=affected.map(row=>row.id),fact=settings?issue.factKey!:JSON.stringify(ids);
      const copies=affected.slice(-5).map(row=>row.id+' ('+row.state+')').join(', ');
      const retryAt=conflict?input.incident?.retryAt:input.recovery?.nextAt;
      const next=retryAt&&retryAt<Number.MAX_SAFE_INTEGER&&retryAt>now?' Next check from '+displayTimestamp(retryAt)+'.':'';
      const message=redactDiagnosticText(`nxbridge runtime monitor. ${subject.name} (${subject.host}): ${issue.message} Your messages: ${copies}.${next} No automatic replay of uncertain sends. Do not resend.`).slice(0,1400);
      return {tier:3,wake:false,message,fact,held:false} as const;
    }
    if(isDelivery(issue)){

      rows=work?.messages.filter(m=>deliveryOverdue(m,now)&&
        !(m.state==='accepted'&&acceptedCovered)&&
        !(issue.kind==='delivery_held'&&m.state==='held'&&subject.host==='claude'&&input.kind==='room'&&input.membershipId&&
          skipClaudeHoldNotice(this.store,m.id,input.membershipId))&&
        (issue.kind==='context_stuck'?!(pause&&m.state==='accepted'):issue.kind==='delivery_'+m.state))??[];
      if(!rows.length)return;
      const since=rows.reduce((min,m)=>Math.min(min,m.updatedAt+DELIVERY_GRACE_MS),now);
      issue={...issue,firstSeenAt:Math.max(issue.firstSeenAt??now,since)};
    }else if(!isOwn(issue)&&!waiting&&!work?.owed)return;
    const tier=issue.kind==='provider_pause'?(waiting?4:3):
      issueTier(issue,subject,now,health,{...work,daemon:issue.kind==='contract_inactive'&&!!this.store.endpoint(subject.id)?.daemon});
    if(tier!==3&&tier!==4)return;
    const ids=rows.map(m=>m.id);
    const body=issue.kind==='provider_pause'&&pause?pauseText(subject,pause,waiting):roomHealthText(subject,issue,health,ids);
    if(!body)return;
    const fact=ids.length?JSON.stringify(ids):issue.factKey??JSON.stringify([issue.kind,issue.firstSeenAt]);
    const message='nxbridge runtime monitor (system notice). '+redactDiagnosticText(body).slice(0,1400);
    return {tier,wake:tier===4,message,fact,held:issue.kind==='provider_pause'&&work?.messages.some(m=>m.state==='accepted')} as const;
  }

  refresh(input:GroupObservation,now=Date.now()):void{

    let changed=false;
    refreshHealth(this.store,apply=>this.project(input,now,write=>{
      if(!changed){changed=true;input.invalidatePeers?.();}
      apply(write);
    }));
    if(changed)input.invalidatePeers?.();
  }
  private project(input:GroupObservation,now:number,apply:ApplyChange):void{
    const {id,kind,subject,health,pause}=input;
    const key=keyFor(subject),previous=this.store.setting<GroupFacts>(key);
    const member=this.store.cooperationFor(subject.id);
    if(member?.id!==id||member.kind!==kind||input.membershipId!==undefined&&member.membershipId!==input.membershipId||
      this.store.getPeer(subject.id)?.sessionId!==subject.sessionId)return;
    const scope=currentMemberStamp(this.store,subject,member,this.store.bindings.current(subject.id));
    if(scope===null)return;
    const prior=previous?.scope===scope?previous:undefined;
    const recent=(prior?.gone??[]).filter(old=>now-old.goneAt<FLAP_MS);
    const issues:PairIssue[]=input.issues.map(issue=>{
      const first=prior?.issues.find(old=>sameIssue(old,issue))??recent.find(old=>sameIssue(old,issue));
      return {...issue,message:redactDiagnosticText(issue.message).slice(0,1400),
        firstSeenAt:issue.firstSeenAt??first?.firstSeenAt??(issue.kind==='turn_failed'?health?.lastEventAt??now:now)};
    });
    if(pause)issues.push({kind:'provider_pause',message:redactDiagnosticText(pauseText(subject,pause)),
      factKey:providerPauseFact(subject,pause),firstSeenAt:pause.observedAt});
    const gone=[...recent,...(prior?.issues??[]).filter(dependencyTimed).map(old=>({...old,goneAt:now}))]
      .filter(old=>!issues.some(issue=>sameIssue(old,issue)));
    const notices:NoticeRef[]=[],value:GroupFacts={groupId:id,scope,issues,notices,...(gone.length?{gone}:{})};
    const save=()=>{if(JSON.stringify(value)!==JSON.stringify(previous))apply(()=>this.store.setSetting(key,value));};
    const candidates=issues.filter(issue=>!(pause&&issue.kind==='turn_failed')&&
      (dependencyTimed(issue)||issueTier(issue,subject,now,health,{})>=3));
    const {incident}=input;
    const recovery=input.recovery&&input.recovery.sessionId===subject.sessionId&&currentRecoveryScope(input.recovery,member)?input.recovery:undefined;

    if(incident?.code==='reply_socket_conflict'&&incident.state!=='recovering'){
      const path=incident.message.match(/占用：([^\r\n]+)$/)?.[1];
      candidates.push({kind:incident.code,message:'Claude reply socket occupied'+(path?' at '+path.slice(0,500):'')+'. Blocked before submission. Leave the file in place.'});
    }
    if(recovery?.state==='blocked'){
      const code=recovery.preconditionCode;
      if(code==='delivery_unsettled'||code==='claude_inbox_delivery_unsettled')
        candidates.push({kind:'delivery_unsettled',message:'Restart deferred until the host confirms delivery.'});
      if(code==='owned_profile_unverified'||code==='restart_profile_unverified'||code==='restart_profile_changed')
        candidates.push({kind:'settings_unverified',factKey:recovery.id+':'+code,message:
          (code==='restart_profile_changed'?'Session settings changed after the restart snapshot.':'Original session settings could not be verified.')+
          (recovery.changedFields?.length?' Changed fields: '+recovery.changedFields.join(', ')+'.':'')+
          ' No substitute profile was applied. Check the original launch settings'+(recovery.configHome?' in '+recovery.configHome.slice(0,400):'')+'.'});
    }
    const missing=kind==='room'&&incident?.state==='blocked'&&missingPath(incident.code)?incident.code:undefined;
    const managed=missing&&subject.owner==='nxbridge'&&recovery?.state!=='closed'?recovery:undefined;
    const pathIssue=missing&&!pause&&managed?.state!=='pending'&&managed?.state!=='recovering'&&
      !candidates.some(issue=>issue.kind==='settings_unverified')?{kind:'delivery_'+missing,message:''}:undefined;
    if(pathIssue)candidates.push(pathIssue);
    if(kind==='room'&&input.cooperation)notices.push(...projectBusyReplies(this.store,this.delivery,input.cooperation,
      id,subject,input.peers,previous?.groupId===id?previous.notices:[],now,apply));
    if(!candidates.length&&!previous?.notices?.length){save();return;}
    const prefix=(kind==='room'?'room:health:':'provider_health:')+subject.id+':';
    const subjectSession=subject.sessionId?{id:subject.id,sessionId:subject.sessionId}:undefined;

    const pair=kind==='pair'?input.peers():undefined;
    const own=candidates.some(isOwn);
    const work=candidates.some(issue=>!isOwn(issue))||!pause&&prior?.notices?.some(n=>n.held)?
      this.work(input,pair??[],candidates):new Map<string,Work>();
    const targets=pair??(own||work.size?input.peers(member=>member===subject.id?own:work.has(member)):[]);
    for(const issue of candidates)for(const target of targets){
      const member=target.peer.id;
      if((member===subject.id)!==isOwn(issue))continue;
      const next=issue===pathIssue?this.pathNotice(id,subject,target,work.get(member),managed):
        this.notice(input,issue,work.get(member),now,!!missing);
      if(!next)continue;
      const {tier,wake,message,fact,held}=next;

      const terminal=terminalIssue(issue.kind)?{waitingOnFailure:!!issue.terminal&&work.get(member)?.dependencySince!==undefined}:{};
      const old=prior?.notices?.find(row=>row.kind===issue.kind&&row.target===member&&row.scope===target.scope&&
        (row.fact===fact||isDelivery(issue)&&this.delivery.get(id,member,row.id)));

      const noticeId=old?.id??'group-health:'+randomUUID();
      notices.push({id:noticeId,kind:issue.kind,target:member,scope:target.scope,fact,...(held?{held:true}:{})});
      if(old){
        this.delivery.updatePending(id,member,noticeId,message,target.scope,fact,{tier,wake,...terminal},apply);
        continue;
      }
      apply(()=>{
        const queued=this.delivery.enqueue(id,member,{id:noticeId,source:'pair_anomaly',state:'pending',scope:target.scope,
          kind:prefix+issue.kind,issueKey:subject.id+':'+issue.kind,factKey:fact,message,tier,wake,subjectId:subject.id,subjectSession,...terminal,
          ...(issue.kind==='provider_pause'?{retainUntilReconciled:true}:{})});
        if(queued)this.store.event('health.group.alert',{groupId:id,memberId:subject.id,recipient:member,kind:issue.kind,fact},[subject.id,member]);
      });
    }
    for(const before of previous?.notices??[]){
      if(notices.some(current=>current.id===before.id))continue;
      if(prior&&this.store.cooperationFor(before.target)?.id===id&&!memberEnabled(this.store,this.store.peer(before.target))){
        notices.push(before);continue;
      }
      const stillHeld=prior&&!pause&&before.held&&targets.some(dest=>dest.peer.id===before.target&&dest.scope===before.scope)&&
        work.get(before.target)?.messages.some(m=>m.state==='accepted');
      if(stillHeld&&before.kind==='provider_resumed'){notices.push(before);continue;}
      const admitted=this.delivery.reconcileNotice(previous?.groupId??id,before.target,before.id,apply);
      if(stillHeld&&before.kind==='provider_pause'&&admitted){
        const resumed={...before,id:before.id+':resumed',kind:'provider_resumed'};
        notices.push(resumed);
        apply(()=>this.delivery.enqueue(id,before.target,{id:resumed.id,source:'pair_anomaly',state:'pending',tier:3,
          kind:prefix+resumed.kind,scope:before.scope,phase:'recovery',subjectId:subject.id,subjectSession,
          message:`nxbridge runtime monitor. ${subject.name} (${subject.host}) is eligible for queued delivery again. No resend is needed.`}));
      }
    }
    save();
  }

  private pathNotice(id:string,subject:Peer,target:Destination,work:Work|undefined,recovery?:ManagedIncident){
    const ids=work?.messages.filter(row=>row.state==='accepted').map(row=>row.id);
    if(!ids?.length)return;

    if(recovery&&this.delivery.recordedForSource(id,target.peer.id,'managed_recovery').some(n=>
      n.kind==='room:managed_recovery:'+subject.id&&n.scope===target.scope&&n.incidentId===recovery.id&&
      n.state!=='denied'&&!n.conditionResolved&&noticeTier(n)>=3))return;
    const busy=subject.host==='codex'&&['session_busy','runtime_workload_active'].includes(recovery?.preconditionCode??'');
    const recoveryHeld=!busy&&!!recovery&&['blocked','exhausted','unknown'].includes(recovery.state);
    const describe=subject.host==='claude'?missingClaudeInboxModelText:missingCodexSocketModelText;
    const body=describe({roomName:subject.name,owner:subject.owner,recoveryHeld});
    const message=redactDiagnosticText(`nxbridge runtime monitor. ${body} Your pending messages: ${ids.slice(-5).join(', ')}.`).slice(0,1400);
    return {tier:3,wake:false,message,fact:JSON.stringify(ids),held:false} as const;
  }
}
