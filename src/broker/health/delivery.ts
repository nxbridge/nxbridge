import {randomUUID} from 'node:crypto';
import {type Pair,type Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import type {OutstandingDeliveryFact} from '../../storage/rooms.js';
import {HealthNoticePolicy,noticeTier,type WakeNotice} from './notice-policy.js';
import {type RuntimeAvailability,type DeliveryCounts,unsettledCount,type RuntimeNotice,type HealthStorage,deliveryHealthKey,runtimeNoticeText} from './contracts.js';
import {missingClaudeInboxModelText,missingCodexSocketModelText} from './runtime-incidents.js';
interface DeliveryIncident {id:string;active:boolean;reasons:string[];notices:RuntimeNotice[];checkedAt:number;scope?:string;revision?:number;alertAdmitted?:boolean;restartSignature?:string;since?:number;dependencySince?:number;unverified?:{since:number;lastAt:number;count:number}}
const countsText=(c:DeliveryCounts)=>((Object.entries({unsent:c.accepted,sending:c.sending,'queued-unread':c.runtimeQueued,held:c.held,unknown:c.unknown}).filter(([,count])=>count).map(([label,count])=>`${label}=${count}`).join(', '))||'none');
const waitingIdle=(notice:RuntimeNotice)=>(notice.source==='idle_unanswered'||notice.source==='background_completed')&&!notice.admitted&&notice.state==='denied'&&notice.error==='condition resolved before delivery';

export const STALE_DELIVERY_AGE_MS=300000;
export const STALE_DELIVERY_NOTICE_PREFIX='stale-delivery:';
export const isStaleDeliveryNotice=(notice:RuntimeNotice)=>notice.kind==='stale_delivery';
export const isRoomHealthNotice=(notice:RuntimeNotice)=>isStaleDeliveryNotice(notice)||notice.kind?.startsWith('room:')===true;
interface NativeUserNoticeView {scope?:string;visible(notice:RuntimeNotice):boolean}
const runtimeOnlyNotice=(notice:RuntimeNotice)=>!notice.source&&!isStaleDeliveryNotice(notice)&&!['room:native_user','room:question_relay'].includes(notice.kind??'');
const nativeUserVisible=(notice:RuntimeNotice,view:NativeUserNoticeView|undefined)=>
  notice.kind==='room:question_relay'?!!view&&notice.scope===view.scope&&view.visible(notice):
    notice.kind!=='room:native_user'||!view||notice.scope===view.scope&&view.visible(notice);
export function staleDeliveryText(fact:OutstandingDeliveryFact):string{
  const state=fact.state==='unknown'?'Delivery is still unconfirmed for at least one recipient.':'Delivery is still pending for at least one recipient.';
  return `Your message ${fact.id} was saved at least 5 minutes ago. ${state} Do not resend this message.`;
}


export class DeliveryHealth {
  private policy:HealthNoticePolicy;
  constructor(private storage:HealthStorage,private readNativeUserView?:(recipient:string)=>NativeUserNoticeView){this.policy=new HealthNoticePolicy(storage);}
  private nativeUserView(recipient:string,value:DeliveryIncident|undefined,matches?:(notice:RuntimeNotice)=>boolean):NativeUserNoticeView|undefined{
    return value?.notices.some(notice=>['room:native_user','room:question_relay'].includes(notice.kind??'')&&(matches?matches(notice):!notice.admitted&&(notice.state==='pending'||notice.state==='sending')))
      ?this.readNativeUserView?.(recipient):undefined;
  }
  bindForegroundEdge(read:(recipient:string)=>string):void{this.policy.bindForegroundEdge(read);}
  bindForegroundWindow(read:(recipient:string)=>boolean):void{this.policy.bindForegroundWindow(read);}
  canWake(recipient:string,notice:WakeNotice):boolean{return this.policy.canWake(recipient,notice);}
  private retain(recipient:string,notices:RuntimeNotice[],keep:(notice:RuntimeNotice)=>boolean):RuntimeNotice[]{
    return notices.filter(notice=>{
      if(keep(notice))return true;

      if(notice.admitted)this.policy.resolve(recipient,notice.batchId??notice.id,true);
      return false;
    });
  }
  async reconcileAtStartup(store:Pick<Store,'faults'|'peer'|'deliveryCounts'|'unsettledDeliveryFacts'>,snapshot:ReturnType<Store['interruptedDeliverySnapshot']>):Promise<void>{
    for(const pair of snapshot.pairs)for(const id of [pair.codex,pair.claude])await store.faults.run('startup_delivery:'+id,()=>
      this.restarted(pair,store.peer(id),store.deliveryCounts(pair.id,id),store.unsettledDeliveryFacts(pair.id,id),snapshot.sending.get(id)??0));
  }
  reconcileStaleDelivery(cooperationId:string,senderId:string,scope:string,fact?:OutstandingDeliveryFact):void{
    const key=deliveryHealthKey(cooperationId,senderId),id=fact&&STALE_DELIVERY_NOTICE_PREFIX+fact.id;
    const desired:RuntimeNotice|undefined=fact&&id?{id,kind:'stale_delivery',factKey:fact.id,scope,since:fact.createdAt,
      message:staleDeliveryText(fact),state:'pending',tier:3,wake:false,retainUntilReconciled:true}:undefined;
    const obsolete=(notice:RuntimeNotice)=>isStaleDeliveryNotice(notice)&&notice.retainUntilReconciled&&
      (notice.id!==id||notice.admitted&&notice.scope!==scope);
    const resolved=(notice:RuntimeNotice)=>notice.state==='denied'&&notice.error==='condition resolved before delivery';
    const refresh=(notice:RuntimeNotice)=>!!desired&&!notice.admitted&&
      (notice.state==='pending'||notice.state==='sending'||resolved(notice))&&
      (notice.scope!==scope||notice.message!==desired.message||resolved(notice));
    const snapshot=this.storage.setting<DeliveryIncident>(key),prior=snapshot?.notices.find(notice=>notice.id===id);
    const newFact=desired&&!prior&&!this.policy.sameFact(senderId,desired);
    if(!snapshot?.notices.some(obsolete)&&!newFact&&(!prior||!refresh(prior)))return;
    this.storage.transaction(()=>{
      const value=this.storage.setting<DeliveryIncident>(key)??{id:randomUUID(),active:false,reasons:[],notices:[],checkedAt:Date.now()};
      let changed=false;
      for(const notice of value.notices)if(obsolete(notice)){
        delete notice.retainUntilReconciled;
        if(!notice.admitted&&(notice.state==='pending'||notice.state==='sending')){
          notice.state='denied';notice.error='condition resolved before delivery';
        }
        changed=true;
      }
      const existing=value.notices.find(notice=>notice.id===id);
      if(desired&&existing&&refresh(existing)){
        if(resolved(existing)){delete existing.error;delete existing.claimedAt;existing.state='pending';}
        Object.assign(existing,{scope,message:desired.message,retainUntilReconciled:true,revision:(existing.revision??0)+1});
        changed=true;
      }else if(desired&&!existing&&!this.policy.sameFact(senderId,desired)){
        value.notices=this.retain(senderId,value.notices,notice=>!isStaleDeliveryNotice(notice)||!!notice.retainUntilReconciled);
        value.notices.push(desired);
        changed=true;
      }
      if(changed)this.storage.setSetting(key,value);
    });
  }
  enqueue(pairId:string,recipientId:string,notice:RuntimeNotice):void{
    this.storage.transaction(()=>{
      if(this.policy.sameFact(recipientId,notice))return;
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key)??{id:randomUUID(),active:false,reasons:[],notices:[],checkedAt:Date.now()};
      const existing=value.notices.find(n=>n.id===notice.id);
      if(existing){

        const cancelled=existing.state==='denied'&&existing.error==='condition resolved before delivery';
        if(notice.source==='managed_recovery'&&!existing.admitted&&(existing.state==='pending'||existing.state==='sending'||cancelled)){
          if(cancelled){delete existing.error;delete existing.claimedAt;}
          Object.assign(existing,notice);this.storage.setSetting(key,value);
        }
        return;
      }
      value.notices=this.retain(recipientId,value.notices,n=>!!n.retainUntilReconciled||n.state==='pending'||n.state==='sending'||waitingIdle(n)&&n.kind!==notice.kind);value.notices.push(notice);this.storage.setSetting(key,value);
    });
  }
  cancel(pairId:string,recipientId:string,id:string):void{
    this.cancelWhere(pairId,recipientId,notice=>notice.id===id);
  }
  resolveRetainedWhere(pairId:string,recipientId:string,ended:(notice:RuntimeNotice)=>boolean):void{
    const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key);
    const resolved=value?.notices.filter(notice=>notice.retainUntilReconciled&&ended(notice))??[];
    if(!value||!resolved.length)return;
    this.storage.transaction(()=>{
      for(const notice of resolved){
        delete notice.retainUntilReconciled;
        if(!notice.admitted&&(notice.state==='pending'||notice.state==='sending')){
          notice.state='denied';notice.error='condition resolved before delivery';
        }
      }
      this.storage.setSetting(key,value);
    });
  }
  cancelWhere(pairId:string,recipientId:string,ended:(notice:RuntimeNotice)=>boolean):void{
    const key=deliveryHealthKey(pairId,recipientId);
    const pending=(notice:RuntimeNotice)=>!notice.admitted&&(notice.state==='pending'||notice.state==='sending')&&ended(notice);
    if(!this.storage.setting<DeliveryIncident>(key)?.notices.some(pending))return;
    this.storage.transaction(()=>{
      const value=this.storage.setting<DeliveryIncident>(key);let changed=false;
      for(const notice of value?.notices??[])if(pending(notice)){
        notice.state='denied';notice.error='condition resolved before delivery';changed=true;
      }
      if(changed)this.storage.setSetting(key,value);
    });
  }
  reconcileNotice(pairId:string,recipientId:string,id:string):boolean{
    return this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key),notice=value?.notices.find(n=>n.id===id);
      if(!value||!notice)return false;
      delete notice.retainUntilReconciled;
      if(!notice.admitted&&(notice.state==='pending'||notice.state==='sending')){
        notice.state='denied';notice.error='condition resolved before delivery';
      }
      this.storage.setSetting(key,value);
      return notice.admitted===true;
    });
  }
  cancelSource(pairId:string,recipientId:string,source:string):void{
    this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key);if(!value)return;
      let changed=false;
      for(const notice of value.notices)if(notice.source===source&&!notice.admitted&&(notice.state==='pending'||notice.state==='sending')){notice.state='denied';notice.error='condition resolved before delivery';changed=true;}
      if(changed)this.storage.setSetting(key,value);
    });
  }
  cancelKind(pairId:string,recipientId:string,kind:string,keep?:string):void{
    this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key);
      if(!value)return;
      let changed=false;
      for(const notice of value.notices)if(notice.kind===kind&&notice.id!==keep&&!notice.admitted&&(notice.state==='pending'||notice.state==='sending')){
        notice.state='denied';notice.error='condition resolved before delivery';changed=true;
      }
      if(changed)this.storage.setSetting(key,value);
    });
  }

  promoteIdleNotices(pairId:string,recipientId:string):void{
    this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key);
      if(!value)return;
      let changed=false;
      for(const notice of value.notices)if(notice.wakeWhenIdle&&!notice.admitted&&notice.state==='pending'){
        delete notice.wakeWhenIdle;notice.wake=true;notice.tier=4;changed=true;
      }
      if(changed)this.storage.setSetting(key,value);
    });
  }
  updatePending(pairId:string,recipientId:string,id:string,message:string,scope?:string,factKey?:string,fields?:Partial<RuntimeNotice>):void{
    this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key),notice=value?.notices.find(n=>n.id===id&&!n.admitted&&(n.state==='pending'||n.state==='sending'||waitingIdle(n)));
      if(notice){
        const previous=JSON.stringify(notice);

        if(notice.state==='denied'){notice.state='pending';delete notice.error;delete notice.claimedAt;}
        notice.message=message;notice.scope=scope;if(factKey!==undefined)notice.factKey=factKey;if(fields)Object.assign(notice,fields);
        if(JSON.stringify(notice)===previous)return;
        notice.revision=(notice.revision??0)+1;this.storage.setSetting(key,value);
      }
    });
  }
  succeeded(pairId:string,senderId:string,now=Date.now()):void{
    this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,senderId),value=this.storage.setting<DeliveryIncident>(key);if(!value)return;
      for(const notice of value.notices)if(notice.kind==='runtime'&&!notice.admitted){notice.state='denied';notice.error='condition resolved before delivery';}
      if(value.active)this.storage.event('health.delivery.recovered',{pairId,senderId,incidentId:value.id,functionalSuccessAt:now});
      value.active=false;value.checkedAt=now;delete value.dependencySince;this.storage.setSetting(key,value);
    });
  }
  observe(pair:Pair,sender:Peer,partner:Peer,counts:DeliveryCounts,availability:RuntimeAvailability,monitor=false,scope?:string,awaitingReply=false):void{
    this.storage.transaction(()=>{
      const key=deliveryHealthKey(pair.id,sender.id),previous=this.storage.setting<DeliveryIncident>(key),now=availability.checked_at;
      if(previous&&(!scope||previous.scope===scope)&&now<previous.checkedAt)return;
      const managed=this.storage.setting<{pairId:string;state:string}>('managedRecovery:'+partner.id);
      if(managed?.pairId===pair.id&&managed.state!=='closed'){
        if(previous){previous.active=false;previous.checkedAt=now;for(const notice of previous.notices)if(notice.kind==='runtime'&&!notice.admitted)notice.state='denied';this.storage.setSetting(key,previous);}return;
      }
      let incident:DeliveryIncident=previous??{id:availability.incident?.id??randomUUID(),active:false,reasons:[],notices:[],checkedAt:now};
      if(previous?.scope&&scope&&previous.scope!==scope){
        const before=JSON.parse(previous.scope),after=JSON.parse(scope),sameConversation=[0,1,2,4,5].every(index=>before[index]===after[index]);
        if(!sameConversation){

          for(const notice of previous.notices)if(!notice.admitted&&!isStaleDeliveryNotice(notice))notice.state='denied';
          incident={id:availability.incident?.id??randomUUID(),active:false,reasons:[],notices:previous.notices,checkedAt:now};
        }
      }
      if(availability.state==='starting')return;
      const dependencySince=this.storage.deliveryDependencySince?.(pair.id,partner.id),unsettled=unsettledCount(counts)>0,dependent=unsettled||awaitingReply||dependencySince!==undefined;

      if(dependent)incident.dependencySince=dependencySince??(this.storage.deliveryDependencySince?now:incident.dependencySince??now);
      else delete incident.dependencySince;
      let bad=availability.state!=='reachable';
      const functional=availability.functionalSuccessAt;
      if(!bad&&incident.active&&unsettled&&(!functional||functional<(incident.since??0)||now-functional<30000))bad=true;
      if(availability.incident?.state==='recovering'){
        for(const notice of incident.notices)if(notice.kind==='runtime'&&!notice.admitted)notice.state='denied';
        incident.checkedAt=now;this.storage.setSetting(key,incident);return;
      }
      if(!bad){
        for(const notice of incident.notices)if(notice.kind==='runtime'&&!notice.admitted)notice.state='denied';
        if(incident.active)this.storage.event('health.delivery.recovered',{pairId:pair.id,senderId:sender.id,incidentId:incident.id,functionalSuccessAt:functional});
        incident.active=false;incident.checkedAt=now;incident.scope=scope??incident.scope;this.storage.setSetting(key,incident);return;
      }
      if(!dependent&&!incident.active&&!monitor)return;
      if(!incident.active){incident.id=availability.incident?.id??randomUUID();incident.since=availability.incident?.since??now;incident.alertAdmitted=false;}
      incident.active=true;incident.scope=scope??incident.scope;incident.checkedAt=now;incident.since??=now;incident.reasons=availability.reasons;

      if(!dependent){
        for(const notice of incident.notices)if(notice.kind==='runtime'&&!notice.admitted){notice.state='denied';notice.error='condition resolved before delivery';}
        this.storage.setSetting(key,incident);return;
      }
      const cause=availability.incident,hard=cause!==undefined&&!['transient','unknown'].includes(cause.causeClass),age=Math.max(0,Math.min(now-incident.since,now-(incident.dependencySince??now))),tier=dependent&&(hard||age>=300000)?3:1;
      const reason=cause?.code??(availability.state==='reachable'?'awaiting context receipt':availability.reasons[0]??'runtime availability unverified');
      const missing=cause?.code==='claude_inbox_missing'||cause?.code==='codex_socket_target_missing';
      const message=cause?.code==='claude_inbox_missing'?missingClaudeInboxModelText(partner):cause?.code==='codex_socket_target_missing'?missingCodexSocketModelText(partner):`Partner delivery remains unconfirmed for ${Math.floor(age/60000)}min (${reason}); pending: ${unsettled?countsText(counts):'awaiting partner reply'}. Continue independent work; inspect the held dependency if it still blocks you.`;
      const action=missing&&cause?.action?{owner:cause.action.owner,text:partner.owner==='nxbridge'?'Inspect managed recovery; nxbridge restarts the same session only at safe idle.':`Tell user to resume ${partner.host} session ${partner.sessionId} in its original cwd at idle.`}:cause?.action;
      const alert=incident.notices.findLast(notice=>notice.incidentId===incident.id&&notice.kind==='runtime');
      if(alert&&!alert.admitted){Object.assign(alert,{message,tier,scope,since:incident.since,layer:cause?.layer??'delivery',causeClass:cause?.causeClass??'unknown',action});if(alert.state==='denied'&&alert.error==='condition resolved before delivery'){alert.state='pending';delete alert.error;}}
      else if(!alert){
        incident.notices.push({id:randomUUID(),message,state:'pending',incidentId:incident.id,phase:'alert',kind:'runtime',tier,wake:false,since:incident.since,factKey:incident.id,layer:cause?.layer??'delivery',causeClass:cause?.causeClass??'unknown',action,...(scope?{scope}:{})});
        this.storage.event('health.delivery.alert',{pairId:pair.id,senderId:sender.id,incidentId:incident.id,code:cause?.code,counts});
      }
      this.storage.setSetting(key,incident);
    });
  }
  restarted(pair:Pair,sender:Peer,counts:DeliveryCounts,messages:{id:string;state:string}[],recoveredSending:number):void{
    if(!unsettledCount(counts))return;
    this.storage.transaction(()=>{
      const key=deliveryHealthKey(pair.id,sender.id),value=this.storage.setting<DeliveryIncident>(key)??{id:randomUUID(),active:false,reasons:[],notices:[],checkedAt:Date.now()};

      const signature=JSON.stringify(messages.map(({id,state})=>[id,state]).sort((a,b)=>a[0]!.localeCompare(b[0]!)));
      if(value.restartSignature===signature)return;
      value.restartSignature=signature;const id=randomUUID();
      value.notices=this.retain(sender.id,value.notices,n=>!!n.retainUntilReconciled||n.kind!=='bridge_restart'&&(n.state==='pending'||n.state==='sending'||waitingIdle(n)));
      value.notices.push({id,state:'pending',kind:'bridge_restart',message:`nxbridge runtime monitor (not partner reply or user msg): bridge restarted; undelivered msgs rechecked. pending: ${countsText(counts)}${recoveredSending?'; '+recoveredSending+' interrupted sends now unknown':''}. only safely unsent msgs retry; unknown msgs never auto-replayed; nothing resent`});
      this.storage.setSetting(key,value);this.storage.event('health.delivery.restart',{pairId:pair.id,senderId:sender.id,noticeId:id,counts,recoveredSending});
    });
  }
  private pending(value:DeliveryIncident|undefined,senderId:string,onlyRuntime:boolean,view?:NativeUserNoticeView):RuntimeNotice[]{
    return this.policy.filterEligible(senderId,value?.notices.filter(n=>!n.admitted&&(!onlyRuntime||runtimeOnlyNotice(n))&&nativeUserVisible(n,view)&&(n.state==='pending'||n.state==='sending'&&Date.now()-(n.claimedAt??0)>=60000))??[]);
  }
  private groups(notices:RuntimeNotice[],recipient:string):RuntimeNotice[]{

    return[notices.filter(n=>!n.readyOnly),notices.filter(n=>n.readyOnly)].filter(group=>group.length).map(group=>this.combined(group,recipient));
  }

  peek(pairId:string,senderId:string,onlyRuntime=false,visible?:(notice:RuntimeNotice)=>boolean):RuntimeNotice[]{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId));
    const pending=this.pending(value,senderId,onlyRuntime,this.nativeUserView(senderId,value));
    return this.groups(visible?pending.filter(visible):pending,senderId);
  }
  take(pairId:string,senderId:string,onlyRuntime=false):RuntimeNotice[]{
    return this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,senderId),value=this.storage.setting<DeliveryIncident>(key);if(!value)return[];
      const pending=this.pending(value,senderId,onlyRuntime,this.nativeUserView(senderId,value));
      for(const notice of value.notices)if(pending.some(n=>n.id===notice.id)){notice.state='sending';notice.claimedAt=Date.now();}
      if(pending.length)this.storage.setSetting(key,value);return this.groups(pending,senderId);
    });
  }
  private recordedNotice(pairId:string,recipient:string,id:string):RuntimeNotice|undefined{
    return this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,recipient))?.notices.find(notice=>notice.id===id);
  }
  recordedForSource(pairId:string,recipient:string,source:RuntimeNotice['source']):RuntimeNotice[]{
    return this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,recipient))?.notices.filter(notice=>notice.source===source)??[];
  }
  noticeState(pairId:string,recipient:string,id:string):RuntimeNotice['state']|undefined{
    return this.recordedNotice(pairId,recipient,id)?.state;
  }
  pendingNoticeReceipts(roomId:string,recipient:string):ReadonlySet<string>{
    const incident=this.storage.setting<DeliveryIncident>(deliveryHealthKey(roomId,recipient));
    return new Set(incident?.notices.filter(notice=>notice.admitted&&notice.state==='unknown').map(notice=>notice.id));
  }
  get(pairId:string,senderId:string,id:string):RuntimeNotice|undefined{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId)),notice=value?.notices.find(notice=>notice.id===id);
    if(notice&&!notice.admitted&&(notice.state==='pending'||notice.state==='sending')&&nativeUserVisible(notice,this.nativeUserView(senderId,value)))
      return {...notice,tier:this.policy.tier(senderId,notice),wake:this.policy.canWake(senderId,notice)};
  }
  acknowledgePassiveRoomNotice(roomId:string,senderId:string,scope:string,id:string,state:RuntimeNotice['state'],error?:string):boolean{
    return this.storage.transaction(()=>{
      const notice=this.recordedNotice(roomId,senderId,id);
      if(!notice?.admitted||notice.batchId!==id||notice.scope!==scope||!isRoomHealthNotice(notice)||this.policy.canWake(senderId,notice))return false;
      this.outcome(roomId,senderId,id,state,error);
      return true;
    });
  }
  recordedCanWake(pairId:string,recipient:string,id:string,visible?:(notice:RuntimeNotice)=>boolean):boolean{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,recipient)),matches=(notice:RuntimeNotice)=>notice.id===id||notice.batchId===id;

    const view=this.nativeUserView(recipient,value,matches);
    return value?.notices.some(n=>matches(n)&&nativeUserVisible(n,view)&&(!visible||visible(n))&&this.policy.canWake(recipient,n))===true;
  }
  eligible(pairId:string,recipient:string,id:string):boolean{const notice=this.get(pairId,recipient,id);return !!notice&&this.policy.eligible(recipient,notice);}
  retryHold(pairId:string,recipient:string,id:string):'notice_retry_held'|undefined{const notice=this.get(pairId,recipient,id);return notice?this.policy.retryHold(recipient,notice):undefined;}
  private combined(notices:RuntimeNotice[],recipient:string):RuntimeNotice{
    const interventionIds=notices.flatMap(notice=>notice.interventionIds??(notice.interventionId?[notice.interventionId]:[]));
    const wakeComponentIds=notices.filter(notice=>this.policy.canWake(recipient,notice)).map(notice=>notice.id);
    return{...notices[0]!,tier:Math.max(...notices.map(notice=>this.policy.tier(recipient,notice))) as 3|4,wake:wakeComponentIds.length>0,wakeComponentIds,...(notices.some(n=>n.readyOnly)?{readyOnly:true}:{}),message:[...new Set(notices.map(n=>n.message))].join('\n'),componentIds:notices.map(n=>n.id),...(interventionIds.length?{interventionIds:[...new Set(interventionIds)]}:{})};
  }
  due(pairId:string,senderId:string):boolean{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId));
    return this.pending(value,senderId,false,this.nativeUserView(senderId,value)).length>0;
  }
  prepare(pairId:string,senderId:string,id:string,scope?:string,onlyRuntime=false,requireWake=false,readyBoundary=false,visible?:(notice:RuntimeNotice)=>boolean,maxBytes=Infinity):RuntimeNotice|undefined{
    return this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,senderId),value=this.storage.setting<DeliveryIncident>(key),notice=value?.notices.find(n=>n.id===id&&!n.admitted&&(n.state==='pending'||n.state==='sending'));
      if(!value||!notice||notice.readyOnly&&!readyBoundary)return;
      const view=this.nativeUserView(senderId,value);

      const valid=(n:RuntimeNotice)=>!(n.scope&&(n.kind==='room:native_user'&&view?view.scope:scope)!==n.scope||n.source!=='managed_recovery'&&n.incidentId&&(n.incidentId!==value.id||n.phase==='alert'&&!value.active||n.phase==='recovery'&&value.active));
      for(const n of value.notices)if(!n.admitted&&(n.state==='pending'||n.state==='sending')&&!valid(n)&&!isStaleDeliveryNotice(n))n.state='denied';
      const eligible=this.policy.filterEligible(senderId,value.notices.filter(n=>!n.admitted&&(n.state==='pending'||n.state==='sending')&&(!onlyRuntime||runtimeOnlyNotice(n))&&nativeUserVisible(n,view)&&!!n.readyOnly===!!notice.readyOnly&&valid(n)&&(!visible||visible(n))));
      if(!eligible.includes(notice)){this.storage.setSetting(key,value);return;}
      let pending=eligible;
      if(Number.isFinite(maxBytes)){
        let bytes=Buffer.byteLength(runtimeNoticeText(notice));
        if(bytes>maxBytes)return;
        const messages=new Set([notice.message]);
        pending=eligible.filter(candidate=>{
          if(candidate===notice)return true;
          const extra=messages.has(candidate.message)?0:1+Buffer.byteLength(candidate.message);
          if(bytes+extra>maxBytes)return false;
          bytes+=extra;messages.add(candidate.message);return true;
        });
      }
      if(requireWake&&!pending.some(n=>this.policy.canWake(senderId,n))){this.storage.setSetting(key,value);return;}
      const combined=this.combined([notice,...pending.filter(n=>n!==notice)],senderId);

      for(const n of pending){n.admitted=true;n.state='unknown';n.batchId=id;if(!n.source&&n.phase==='alert')value.alertAdmitted=true;
        if(n.source==='managed_recovery'&&n.recovery){const incident=this.storage.setting<import('../recovery/managed-recovery.js').ManagedIncident>('managedRecovery:'+n.kind?.replace(/^(?:room:)?managed_recovery:/,''));if(incident&&incident.id===n.incidentId){incident.noticeAdmitted=true;if(n.recovery.wake)incident.wakeAdmitted=true;this.storage.setSetting('managedRecovery:'+incident.peerId,incident);}}
      }
      this.policy.claim(senderId,id,pending);
      this.storage.setSetting(key,value);return combined;
    });
  }
  outcome(pairId:string,senderId:string,id:string,state:RuntimeNotice['state'],error?:string):RuntimeNotice[]{
    return this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,senderId),value=this.storage.setting<DeliveryIncident>(key),notice=value?.notices.find(n=>n.id===id);if(!notice)return[];

      if(notice.state==='submitted'&&state!=='submitted')return[];
      if(notice.state==='denied'&&!notice.admitted)return[];
      const batch=notice.batchId?value!.notices.filter(n=>n.batchId===notice.batchId):[notice];
      this.policy.resolve(senderId,notice.batchId??id,state!=='pending');
      for(const n of batch){
        if(state==='pending'&&n.admitted)n.retryBeforeSubmit=true;
        if(state==='pending'||state==='denied'){n.admitted=false;if(!n.source&&n.phase==='alert')value!.alertAdmitted=false;delete n.batchId;}
        if(state==='submitted'){n.admitted=true;if(!n.source&&n.phase==='alert')value!.alertAdmitted=true;}
        n.state=state;if(error)n.error=error;
      }
      this.storage.setSetting(key,value);
      this.storage.event('health.notice',{noticeId:id,peerId:senderId,state,...(error?{error}:{})});
      return batch.map(notice=>({...notice}));
    });
  }
  active(pairId:string,senderId:string):boolean{return this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId))?.active===true;}
  notes(pairId:string,recipient:string,viewerId?:string,limit=3):{text:string}[]{
    const select=(value:DeliveryIncident|undefined)=>(value?.notices??[]).filter(notice=>noticeTier(notice)===2&&notice.state!=='denied'&&(!viewerId||!notice.reportedTo?.includes(viewerId))).slice(-limit);
    const key=deliveryHealthKey(pairId,recipient);
    if(!viewerId)return select(this.storage.setting<DeliveryIncident>(key)).map(notice=>({text:notice.message}));
    return this.storage.transaction(()=>{
      const value=this.storage.setting<DeliveryIncident>(key),notices=select(value);

      for(const notice of notices)notice.reportedTo=[...notice.reportedTo??[],viewerId];
      if(notices.length)this.storage.setSetting(key,value);
      return notices.map(notice=>({text:notice.message}));
    });
  }

  hasPending(pairId:string,senderId:string,visible?:(notice:RuntimeNotice)=>boolean):boolean{return this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId))?.notices.some(n=>noticeTier(n)>=3&&(n.state==='pending'||n.state==='sending')&&(!visible||visible(n)))===true;}
}
