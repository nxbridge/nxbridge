import {createHash,randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {RoomFormationRow} from '../../storage/room-formation-plans.js';
import {hostLabel,type Actor,type Host,type ModelProfile,type Peer} from '../../types.js';
import type {Room,RoomMember} from '../../shared/room-model.js';
import type {RoomFormationCandidate,RoomFormationChoice,RoomFormationForm,RoomFormationLeaseRef,RoomFormationMemberReceipt,RoomFormationPlan,
  RoomFormationPlanRef,RoomFormationProfiles,RoomFormationReceipt,RoomFormationSlot} from '../../shared/room-formation.js';
import {BridgeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import {validateMessageText} from '../../shared/message-content.js';
import {memberEnabled,requireMemberEnabled} from '../member-control.js';
import type {RoomSendRequest} from './coordinator.js';
import {roomMemberName,type RoomRouteMember} from './presentation.js';

const PLAN_MS=600_000;
const changed=()=>new BridgeError('formation_changed','候选、选择或当前会话已经改变，请刷新组队方案。');
const expired=()=>new BridgeError('formation_expired','组队方案已经失效。');
const leaseChanged=()=>new BridgeError('formation_lease_changed','此表单已失效，请使用最近打开的组队表单。');
const choiceRequired=()=>new BridgeError('formation_choice_required','请由用户在原生表单里确认每个需要选择的成员。');
const conflict=()=>new BridgeError('idempotency_conflict','同一次操作不能改变组队请求或已确认的选择。');
const root=(peer:Peer)=>peer.kind==='root'||peer.kind==='fork';

export interface RoomFormationHostPolicy {
  host:Host;
  installed:boolean;
  enabled:boolean;
  canAttach:boolean;
  canCreate:boolean;
  canAutoCreate?:boolean;
  creationReasonCode?:string;
  defaultProfile?:ModelProfile;
  requiresResumeOwnership?:boolean;
}

export interface RoomFormationPreviousMember {peer:Peer;membership:RoomMember}
export interface RoomFormationResumeOwnership {
  roomId:string;
  membershipId:string;
  memberId:string;
  sessionId:string;
  generation:string;
  sourceState:'closed'|'dead';
}
export type RoomFormationObservedCandidate=
  | {kind:'attach';peerId:string}
  | {kind:'restore';peerId:string;membershipId:string;ownership?:RoomFormationResumeOwnership};
export interface RoomFormationInventoryRequest {
  peer:Peer;
  policy:RoomFormationHostPolicy;
  room?:Room;
  attachable:readonly Peer[];
  previous:readonly RoomFormationPreviousMember[];
  selected?:RoomFormationObservedCandidate;
}
export interface RoomFormationInventory {
  complete:boolean;
  candidates:readonly RoomFormationObservedCandidate[];
  reasonCode?:string;
}
export interface RoomFormationActivationRecord {
  planId:string;
  roomId:string;
  member:RoomMember;
  peer:Peer;
  origin:Actor;
  kind:'attach'|'restore'|'new';
  requestedProfile?:ModelProfile;
  ownership?:RoomFormationResumeOwnership;
}
export interface RoomFormationPorts {
  policies(peer:Peer):readonly RoomFormationHostPolicy[];
  observe(input:RoomFormationInventoryRequest):Promise<RoomFormationInventory>;
  supportsRoom(peer:Peer):boolean;
  rulesAdopted(peer:Peer):boolean;
  admissionHold?(peer:Peer,requestedHosts:readonly Host[]):string|undefined;
  inventoryHold?(peer:Peer,host:Host,room?:Room):string|undefined;
  authorizeNative(actor:Actor,proof:unknown,operation:'claim'|'commit'|'cancel',ref:RoomFormationPlanRef|RoomFormationLeaseRef):void|Promise<void>;
  withRosterChange<T>(memberIds:string[],work:()=>T):Promise<T>;
  validateDraft?(input:RoomSendRequest,sender:Peer,groups:readonly (readonly RoomRouteMember[])[]):void;

  reserve(activation:RoomFormationActivationRecord):void;
  acceptDraft(input:RoomSendRequest):{message_id:string};
  committed(receipt:RoomFormationReceipt,activations:RoomFormationActivationRecord[]):void;
}

export interface RoomFormationRequest {
  mode?:'form'|'grow';
  draft?:Omit<RoomSendRequest,'actor'>;
  requestedProfiles?:RoomFormationProfiles;
}

interface Origin {peer:Peer;scope:string}
interface Candidate {view:RoomFormationCandidate;observed?:RoomFormationObservedCandidate;stamp?:string}
interface Slot {view:Omit<RoomFormationSlot,'candidates'>;candidates:Candidate[]}
interface Plan extends RoomFormationRow {
  version:number;
  scope:string;
  origin:Actor;
  mode:'form'|'grow';
  fingerprint:string;
  room?:{id:string;revision:number};
  profiles:RoomFormationProfiles;
  draft?:RoomSendRequest;
  slots:Slot[];
  choiceHosts?:Host[];
  reasonCode?:string;
  leaseId?:string;
  cancelledLeaseId?:string;
  commitKey?:string;
  receipt?:RoomFormationReceipt;
}

const profileKey=(value?:ModelProfile)=>[value?.model??null,value?.effort??null,value?.serviceTier??null];
const profileFacts=(profile:{model?:string|null;effort?:string|number|null})=>({...profile.model&&{model:profile.model},
  ...(profile.effort!=null&&{effort:profile.effort})});
const draftKey=(draft?:RoomFormationRequest['draft'])=>draft?[draft.message,draft.to??null,draft.in_reply_to??null,!!draft.reply_expected,
  !!draft.close_topic,draft.intent??null,draft.image_refs??[]]:null;
const requestFingerprint=(request:RoomFormationRequest,mode:Plan['mode'])=>createHash('sha256').update(JSON.stringify([
  mode,draftKey(request.draft),Object.entries(request.requestedProfiles??{}).sort(([a],[b])=>a.localeCompare(b))
    .map(([host,profile])=>[host,profileKey(profile)]),
])).digest('hex');
const planCallKey=(origin:Origin,actor:Actor)=>JSON.stringify([origin.scope,actor.callId]);
const observedKey=(value:RoomFormationObservedCandidate)=>{
  const ownership=value.kind==='restore'?value.ownership:undefined;
  return JSON.stringify([value.kind,value.peerId,value.kind==='restore'?value.membershipId:null,
    ownership?[ownership.roomId,ownership.membershipId,ownership.memberId,ownership.sessionId,ownership.generation,ownership.sourceState]:null]);
};
const commitKey=(choice:RoomFormationChoice|RoomFormationPlanRef)=>JSON.stringify('selections' in choice?
  [choice.lease_id,Object.entries(choice.selections).sort(([a],[b])=>a.localeCompare(b))]:[]);
const slotHold=(slots:readonly Slot[])=>slots.find(slot=>slot.view.mode==='unavailable')?.view.reason_code;
const invalidDraftRoutes=new Set(['unknown_room_member','ambiguous_room_member','invalid_room_route','room_addressee_required','formation_route_requires_choice']);
const routeMember=({id,name,host,owner}:Peer):RoomRouteMember=>({id,name,host,owner});


export class RoomFormation {
  constructor(private store:Store,private ports:RoomFormationPorts){}

  private origin(actor:Actor):Origin{
    const peer=this.store.resolve(actor);
    if(!peer||actor.via||!root(peer)||peer.sessionId!==actor.sessionId)
      throw new BridgeError('subagent_denied','组队需要可核验的当前主会话。');
    requireMemberEnabled(this.store,peer);
    if(peer.owner!=='user')throw new BridgeError('formation_user_window_required','请从用户打开的原生主窗口发起或确认组队。');
    const binding=this.store.bindings.current(peer.id),endpoint=this.store.endpoint(peer.id);
    if(binding&&!actor.binding||!endpoint?.active||endpoint.pendingContext)throw changed();
    return{peer,scope:JSON.stringify([peer.id,peer.sessionId,binding?.key,binding?.epoch,endpoint.epoch,endpoint.address,
      endpoint.pid,endpoint.procStart,endpoint.native?.pid,endpoint.native?.procStart,endpoint.runtimeId,endpoint.configHome])};
  }

  private projectCandidates(peer:Peer,policy:RoomFormationHostPolicy,room?:Room,selected?:RoomFormationObservedCandidate):RoomFormationInventoryRequest{
    const attachable=policy.canAttach&&selected?.kind!=='restore'?this.store.candidates(policy.host,peer.cwd)
      .filter(value=>value.owner==='user'&&memberEnabled(this.store,value)&&(!selected||value.id===selected.peerId)&&this.ports.supportsRoom(value)):[];
    const seen=new Set<string>();
    const historical=this.store.previousRoomMembers(peer.id);
    if(policy.host==='agy'&&room)for(const member of this.store.rooms.members(room.id,true))if(member.leftAt!==null)historical.push(member);
    const previous=!policy.canCreate||selected?.kind==='attach'?[]:historical.flatMap(membership=>{
      if(selected&&membership.peerId!==selected.peerId)return[];
      const target=this.store.getPeer(membership.peerId);
      const sessionlessAgy=target?.host==='agy'&&!target.sessionId;
      if(target?.host!==policy.host||target.owner!=='nxbridge'||!root(target)||this.store.cooperationFor(target.id)||
        !sessionlessAgy&&(!target.sessionId||!memberEnabled(this.store,target)||!sameDirectory(target.cwd,peer.cwd)))return[];
      const identity=sessionlessAgy?membership.id:target.id;
      if(seen.has(identity))return[];

      seen.add(identity);
      return !selected||membership.id===selected.membershipId?[{peer:target,membership}]:[];
    });
    return{peer,policy,room,attachable,previous,selected};
  }

  private stamp(target:Peer):string{
    const binding=this.store.bindings.current(target.id),endpoint=this.store.endpoint(target.id);
    return JSON.stringify([target.sessionId,target.host,target.owner,target.kind,target.cwd,target.name,binding?.key,binding?.epoch,
      endpoint?.epoch,endpoint?.runtimeId,endpoint?.pid,endpoint?.procStart,endpoint?.native?.pid,endpoint?.native?.procStart,endpoint?.configHome]);
  }

  private candidates(input:RoomFormationInventoryRequest,inventory:RoomFormationInventory):Candidate[]|undefined{
    if(!inventory.complete)return;
    const seen=new Map<string,string>(),candidates:Candidate[]=[];
    for(const observed of inventory.candidates){
      const previous=observed.kind==='restore'?input.previous.find(value=>value.membership.id===observed.membershipId&&value.peer.id===observed.peerId):undefined;
      const target=observed.kind==='attach'?input.attachable.find(value=>value.id===observed.peerId):previous?.peer;
      if(!target)return;
      const key=observedKey(observed),existing=seen.get(target.id);
      if(existing){
        if(existing!==key)return;
        continue;
      }
      if(observed.kind==='restore'){
        const proof=observed.ownership;
        if(input.policy.requiresResumeOwnership&&!proof||proof&&(proof.roomId!==previous!.membership.roomId||proof.membershipId!==previous!.membership.id||
          proof.memberId!==target.id||proof.sessionId!==target.sessionId||!proof.generation))return;
      }
      seen.set(target.id,key);
      const activity=target.activityAt??previous?.membership.leftAt;
      candidates.push({observed,stamp:this.stamp(target),view:{key:randomUUID(),kind:observed.kind,
        facts:{name:roomMemberName(target),owner:target.owner,cwd:target.cwd,...profileFacts(target),...(activity!=null&&{last_active_at:activity}),
          ...(observed.kind==='attach'&&!this.ports.rulesAdopted(target)&&{rules_ready:false})}}});
    }
    return candidates.sort((a,b)=>(b.view.facts.last_active_at??0)-(a.view.facts.last_active_at??0));
  }

  private policies(peer:Peer,room?:Room):RoomFormationHostPolicy[]{
    const members=room?this.store.rooms.members(room.id).map(member=>this.store.peer(member.peerId)):[peer];
    return this.ports.policies(peer).filter(policy=>policy.installed&&policy.enabled&&!members.some(member=>member.host===policy.host));
  }

  private hostLeft(room:Room|undefined,host:Host):boolean{
    return !!room&&this.store.rooms.members(room.id,true).some(member=>member.leftAt!==null&&this.store.getPeer(member.peerId)?.host===host);
  }

  private async slots(peer:Peer,room:Room|undefined,profiles:RoomFormationProfiles,choiceHosts?:ReadonlySet<Host>):Promise<Slot[]>{
    const slots=await Promise.all(this.policies(peer,room).map(async(policy):Promise<Slot>=>{
      const {host}=policy,requested_profile={...policy.defaultProfile,...profiles[host]};
      const base={slot_id:host,host,...(Object.keys(requested_profile).length?{requested_profile}:{})};
      const unavailable=(reason_code='inventory_unverified'):Slot=>({view:{...base,mode:'unavailable',reason_code},candidates:[]});
      try{
        const source=this.projectCandidates(peer,policy,room),before=this.inventoryStamp(source),inventory=await this.ports.observe(source);
        const held=this.ports.inventoryHold?.(peer,host,room);if(held)return unavailable(held);
        if(before!==this.inventoryStamp(this.projectCandidates(peer,policy,room)))return unavailable();
        const candidates=this.candidates(source,inventory);
        if(!candidates)return unavailable(inventory.reasonCode);
        const needsChoice=candidates.length>0||policy.canAutoCreate===false||choiceHosts?.has(host)||this.hostLeft(room,host);
        if(policy.canCreate)candidates.push({view:{key:randomUUID(),kind:'new',facts:{name:host,owner:'nxbridge',cwd:peer.cwd,...profileFacts(requested_profile)}}});
        if(!candidates.length)return unavailable(policy.creationReasonCode??'creation_disabled');
        return{view:{...base,mode:needsChoice?'choose':'auto_create'},candidates};
      }catch(error){
        if(error instanceof BridgeError&&error.code==='ambiguous_endpoint')return unavailable();
        throw error;
      }
    }));
    return[{view:{slot_id:peer.host,host:peer.host,mode:'self'},candidates:[]},...slots];
  }

  private target(peer:Peer,mode:Plan['mode']):Room|undefined{
    const current=this.store.rooms.roomFor(peer.id);
    if(mode==='grow'&&!current||mode==='form'&&current||current?.paused)throw changed();
    return current;
  }

  private admission(peer:Peer,room?:Room):string|undefined{
    const members=room?this.store.rooms.members(room.id).map(member=>this.store.peer(member.peerId)):[peer];
    if(members.some(member=>!memberEnabled(this.store,member)))return'member_disabled';
    if(this.ports.policies(peer).some(policy=>!policy.enabled&&members.some(member=>member.host===policy.host)))return'host_disabled';
    const held=this.ports.admissionHold?.(peer,this.policies(peer,room).map(policy=>policy.host));if(held)return held;
    if(members.some(member=>!this.ports.rulesAdopted(member)))return'waiting_rules';
    if(room?.kind==='pair'&&this.store.rooms.promotionHold(room.id,'join'))return'room_promotion_pending';
  }

  private reason(peer:Peer,room:Room|undefined,slots:Slot[]):string|undefined{
    return this.admission(peer,room)??(slots.length===1?'formation_unavailable':undefined);
  }

  private load(origin:Origin,id:string):Plan{
    const plan=this.store.roomFormationPlans.get<Plan>(id);
    if(!plan||plan.scope!==origin.scope)throw expired();
    return plan;
  }

  private pending(origin:Origin,ref:RoomFormationPlanRef,options:{allowRevisionChange?:true;admitted?:true}={}):Plan{
    const plan=this.load(origin,ref.plan_id);
    if(plan.version!==ref.version)throw changed();
    if(plan.status!=='pending'||!options.admitted&&plan.expiresAt<=Date.now())throw expired();
    const room=this.target(origin.peer,plan.mode);
    if(room?.id!==plan.room?.id||!options.allowRevisionChange&&room?.revision!==plan.room?.revision)throw changed();
    return plan;
  }

  private view(plan:Plan):RoomFormationPlan{
    return{plan_id:plan.id,version:plan.version,expires_at:plan.expiresAt,
      status:plan.status==='pending'&&plan.expiresAt<=Date.now()?'expired':plan.status,
      room_revision:plan.room?.revision,reason_code:plan.reasonCode,slots:plan.slots.map(slot=>({...slot.view,candidates:slot.candidates.map(item=>item.view)})),
      ...(plan.receipt?{receipt:plan.receipt}:{})};
  }

  private otherPending(origin:Origin):Plan|undefined{
    const plan=this.store.roomFormationPlans.pending<Plan>(origin.peer.id,origin.scope);
    if(plan&&plan.expiresAt>Date.now())throw Object.assign(
      new BridgeError('formation_pending','当前会话已有待处理的组队方案，请先处理原方案。'),
      {formation_plan:this.view(plan),draft_pending:!!plan.draft});
    return plan;
  }

  private recorded(callKey:string,request:RoomFormationRequest):Plan|undefined{
    const plan=this.store.roomFormationPlans.byCall<Plan>(callKey);
    if(plan&&plan.fingerprint!==requestFingerprint(request,request.mode??plan.mode))throw conflict();
    return plan;
  }

  private validateDraft(draft:RoomSendRequest|undefined,peer:Peer,room:Room|undefined,slots:readonly Slot[]):void{
    if(!draft||!this.ports.validateDraft)return;
    const members=room?this.store.rooms.members(room.id).map(member=>this.store.peer(member.peerId)):[peer];
    const groups=members.map(member=>[routeMember(member)]);
    for(const {view,candidates} of slots){
      if(view.mode==='self')continue;
      if(!candidates.length){groups.push([{host:view.host}]);continue;}
      groups.push(candidates.map(candidate=>candidate.observed?routeMember(this.store.peer(candidate.observed.peerId)):{host:view.host}));
    }
    this.ports.validateDraft(draft,peer,groups);
  }


  replay(actor:Actor,request:RoomFormationRequest={}):RoomFormationPlan|undefined{
    const plan=this.recorded(planCallKey(this.origin(actor),actor),request);
    return plan&&this.view(plan);
  }

  async prepare(actor:Actor,request:RoomFormationRequest={}):Promise<RoomFormationPlan>{
    const origin=this.origin(actor),callKey=planCallKey(origin,actor),previous=this.recorded(callKey,request);
    if(previous)return this.view(previous);
    this.otherPending(origin);
    const currentRoom=this.store.rooms.roomFor(origin.peer.id),mode=request.mode??(currentRoom?'grow':'form');
    if(mode==='form'&&currentRoom)throw new BridgeError('formation_already_in_room','当前会话已经在房间里，可查看名单或邀请新成员。');
    const profiles=request.requestedProfiles??{};
    const draft=request.draft&&{...request.draft,actor};
    if(draft)validateMessageText(draft.message,!!draft.image_refs?.length);
    const fingerprint=requestFingerprint(request,mode);
    const room=this.target(origin.peer,mode),slots=await this.slots(origin.peer,room,profiles);
    return this.store.transaction(()=>{
      const current=this.origin(actor);
      if(current.scope!==origin.scope)throw changed();
      const repeated=this.recorded(callKey,request);
      if(repeated)return this.view(repeated);
      const target=this.target(current.peer,mode);
      if(room?.id!==target?.id||room?.revision!==target?.revision)throw changed();
      this.validateDraft(draft,current.peer,target,slots);
      const replaced=this.otherPending(current);
      if(replaced){replaced.status='expired';this.store.roomFormationPlans.save(replaced);}
      const plan:Plan={id:randomUUID(),callKey,peerId:origin.peer.id,expiresAt:Date.now()+PLAN_MS,status:'pending',
        version:1,scope:origin.scope,origin:actor,mode,fingerprint,room:room&&{id:room.id,revision:room.revision},
        profiles,draft,slots,reasonCode:this.reason(current.peer,target,slots)};
      this.store.roomFormationPlans.save(plan);return this.view(plan);
    });
  }

  inspect(actor:Actor,planId:string):RoomFormationPlan{return this.view(this.load(this.origin(actor),planId));}

  async refresh(actor:Actor,ref:RoomFormationPlanRef,profiles?:RoomFormationProfiles):Promise<RoomFormationPlan>{
    const origin=this.origin(actor),plan=this.pending(origin,ref,{allowRevisionChange:true});
    const nextProfiles={...plan.profiles,...profiles},room=this.target(origin.peer,plan.mode);

    const choiceHosts=new Set(plan.choiceHosts);
    for(const {view} of plan.slots)if(view.mode==='choose')choiceHosts.add(view.host);
    const slots=await this.slots(origin.peer,room,nextProfiles,choiceHosts);
    return this.store.transaction(()=>{
      const current=this.origin(actor),fresh=this.pending(current,ref,{allowRevisionChange:true,admitted:true}),target=this.target(current.peer,fresh.mode);
      if(room?.revision!==target?.revision)throw changed();
      fresh.version++;fresh.profiles=nextProfiles;fresh.slots=slots;
      fresh.choiceHosts=choiceHosts.size?[...choiceHosts]:undefined;
      fresh.room=target&&{id:target.id,revision:target.revision};fresh.reasonCode=this.reason(current.peer,target,slots);
      try{this.validateDraft(fresh.draft,current.peer,target,slots);}
      catch(error){
        if(!(error instanceof BridgeError)||!invalidDraftRoutes.has(error.code))throw error;
        fresh.status='expired';fresh.retiredAt=Date.now();fresh.reasonCode=error.code;delete fresh.leaseId;
      }
      this.store.roomFormationPlans.save(fresh);return this.view(fresh);
    });
  }

  async claim(actor:Actor,ref:RoomFormationPlanRef,proof:unknown):Promise<RoomFormationForm>{
    const initial=this.pending(this.origin(actor),ref);
    const held=initial.reasonCode??slotHold(initial.slots);
    if(held)throw new BridgeError(held,'组队条件尚未满足，请刷新方案。');
    if(!initial.slots.some(slot=>slot.view.mode==='choose'))
      throw new BridgeError('formation_choice_not_required','当前方案没有需要用户选择的成员。');
    await this.ports.authorizeNative(actor,proof,'claim',ref);
    return this.store.transaction(()=>{
      const plan=this.pending(this.origin(actor),ref,{admitted:true}),leaseId=randomUUID();
      plan.leaseId=leaseId;this.store.roomFormationPlans.save(plan);
      return{plan_id:plan.id,version:plan.version,lease_id:leaseId,expires_at:plan.expiresAt,plan:this.view(plan)};
    });
  }

  private leased(plan:Plan,id:string):void{
    if(plan.leaseId!==id)throw leaseChanged();
  }

  async cancel(actor:Actor,ref:RoomFormationLeaseRef,proof:unknown):Promise<RoomFormationPlan>{
    const read=()=>this.load(this.origin(actor),ref.plan_id);
    const repeated=(plan:Plan)=>plan.status==='cancelled'&&plan.cancelledLeaseId===ref.lease_id;
    const initial=read();
    if(repeated(initial))return this.view(initial);
    if(initial.status!=='pending'||initial.expiresAt<=Date.now())throw expired();
    this.leased(initial,ref.lease_id);
    try{await this.ports.authorizeNative(actor,proof,'cancel',ref);}
    catch(error){const plan=read();if(repeated(plan))return this.view(plan);throw error;}
    return this.store.transaction(()=>{
      const plan=read();
      if(repeated(plan))return this.view(plan);
      if(plan.status!=='pending')throw expired();
      this.leased(plan,ref.lease_id);
      plan.cancelledLeaseId=ref.lease_id;plan.status='cancelled';plan.retiredAt=Date.now();
      delete plan.leaseId;this.store.roomFormationPlans.save(plan);return this.view(plan);
    });
  }

  async release(actor:Actor,ref:RoomFormationLeaseRef):Promise<RoomFormationPlan>{
    return this.store.transaction(()=>{
      const plan=this.load(this.origin(actor),ref.plan_id);

      if(plan.status==='pending'&&plan.leaseId===ref.lease_id){
        delete plan.leaseId;this.store.roomFormationPlans.save(plan);
      }
      return this.view(plan);
    });
  }

  private selection(plan:Plan,choice?:RoomFormationChoice):{slot:Slot;candidate:Candidate}[]{
    const selections=choice?.selections??{},wanted=plan.slots.filter(slot=>slot.view.mode==='choose');
    if(wanted.length!==Object.keys(selections).length)throw choiceRequired();
    return plan.slots.flatMap(slot=>{
      if(slot.view.mode==='self'||slot.view.mode==='unavailable')return[];
      const candidate=slot.view.mode==='auto_create'?slot.candidates[0]:
        slot.candidates.find(item=>Object.hasOwn(selections,slot.view.slot_id)&&item.view.key===selections[slot.view.slot_id]);
      if(!candidate)throw choiceRequired();
      return[{slot,candidate}];
    });
  }

  private currentPolicy(peer:Peer,host:Host):RoomFormationHostPolicy{
    const policy=this.ports.policies(peer).find(value=>value.host===host);
    if(!policy?.installed||!policy.enabled)throw changed();
    return policy;
  }

  private guardCandidate(peer:Peer,room:Room|undefined,slot:Slot,candidate:Candidate):RoomFormationInventoryRequest{
    const held=this.ports.inventoryHold?.(peer,slot.view.host,room);
    if(held)throw new BridgeError(held,'这个宿主仍在等待原生登记或确认回收，请用 nxbridge status 查看。');
    const policy=this.currentPolicy(peer,slot.view.host),observed=candidate.observed;
    if((observed?.kind==='attach'?!policy.canAttach:!policy.canCreate)||
      slot.view.mode==='auto_create'&&(policy.canAutoCreate===false||this.hostLeft(room,policy.host)))throw changed();
    try{
      const source=this.projectCandidates(peer,policy,room,observed);
      if(observed){
        const target=observed.kind==='attach'?source.attachable[0]:source.previous[0]?.peer;
        if(!target||this.stamp(target)!==candidate.stamp)throw changed();
        if(observed.kind==='attach'&&!this.ports.rulesAdopted(target)){
          const message=`没法组成房间：${hostLabel(target.host)}「${roomMemberName(target)}」还没换上新规则。请在原窗口采用新规则后重试此方案。`;
          throw Object.assign(new BridgeError('formation_candidate_not_ready',message),{user_text:message});
        }
      }
      return source;
    }catch(error){
      if(error instanceof BridgeError&&error.code==='ambiguous_endpoint')throw changed();
      throw error;
    }
  }

  private inventoryStamp(source:RoomFormationInventoryRequest):string{
    return JSON.stringify([
      source.attachable.map(peer=>[peer.id,this.stamp(peer)]).sort(),
      source.previous.map(value=>[value.membership.id,value.peer.id,this.stamp(value.peer)]).sort()
    ]);
  }

  private async checkSelection(peer:Peer,room:Room|undefined,slot:Slot,candidate:Candidate):Promise<string|undefined>{
    const source=this.guardCandidate(peer,room,slot,candidate);
    const emptyScope=slot.view.mode==='auto_create'?this.inventoryStamp(source):undefined;
    if(candidate.observed||slot.view.mode==='auto_create'||source.previous.some(value=>!value.peer.sessionId)){
      const inventory=await this.ports.observe(source);
      if(!inventory.complete)throw inventory.reasonCode==='formation_launch_pending'?
        new BridgeError(inventory.reasonCode,'这个宿主仍在等待原生登记或确认回收，请用 nxbridge status 查看。'):changed();
      if(candidate.observed){

        const key=observedKey(candidate.observed);
        if(!inventory.candidates.length||inventory.candidates.some(value=>observedKey(value)!==key))throw changed();
      }else if(slot.view.mode==='auto_create'&&inventory.candidates.length)throw changed();
    }
    return emptyScope;
  }

  async commit(actor:Actor,choice:RoomFormationChoice,proof:unknown):Promise<RoomFormationReceipt>{
    return this.finish(actor,choice,choice,proof);
  }

  commitAutomatic(actor:Actor,ref:RoomFormationPlanRef):Promise<RoomFormationReceipt>{return this.finish(actor,ref);}

  private async finish(actor:Actor,ref:RoomFormationPlanRef,choice?:RoomFormationChoice,proof?:unknown):Promise<RoomFormationReceipt>{
    const origin=this.origin(actor),key=commitKey(choice??ref);
    const replay=(current:Origin)=>{
      const plan=this.load(current,ref.plan_id);
      if(!plan.receipt)return;
      if(plan.version!==ref.version||plan.commitKey!==key)throw conflict();
      return plan.receipt;
    };
    const previous=replay(origin);if(previous)return previous;
    const plan=this.pending(origin,ref);if(choice)this.leased(plan,choice.lease_id);
    const room=this.target(origin.peer,plan.mode),held=this.reason(origin.peer,room,plan.slots)??slotHold(plan.slots);
    if(held)throw new BridgeError(held,'当前成员仍待核验，暂时不能改变房间成员。');
    const selected=this.selection(plan,choice);
    if(choice)try{await this.ports.authorizeNative(actor,proof,'commit',{plan_id:ref.plan_id,version:ref.version});}
    catch(error){const completed=replay(this.origin(actor));if(completed)return completed;throw error;}
    const present=room?this.store.rooms.members(room.id).map(member=>member.peerId):[origin.peer.id];
    const emptyScopes=await Promise.all(selected.map(({slot,candidate})=>this.checkSelection(origin.peer,room,slot,candidate)));
    const affected=[...new Set([...present,...selected.flatMap(({candidate})=>candidate.observed?[candidate.observed.peerId]:[])])].sort();
    return this.ports.withRosterChange(affected,()=>this.store.transaction(()=>{
      const current=this.origin(actor),repeated=replay(current);if(repeated)return repeated;
      const fresh=this.pending(current,ref,{admitted:true});if(choice)this.leased(fresh,choice.lease_id);
      const target=this.target(current.peer,fresh.mode),blocked=this.reason(current.peer,target,fresh.slots)??slotHold(fresh.slots);
      if(blocked)throw new BridgeError(blocked,'当前成员仍待核验，暂时不能改变房间成员。');
      const policyHosts=this.policies(current.peer,target).map(policy=>policy.host);
      if(policyHosts.length!==selected.length||selected.some(({slot})=>!policyHosts.includes(slot.view.host)))throw changed();

      const elected=selected.map(({slot,candidate},index)=>{
        const source=this.guardCandidate(current.peer,target,slot,candidate);
        if(emptyScopes[index]!==undefined&&this.inventoryStamp(source)!==emptyScopes[index])throw changed();
        const peer=candidate.observed?this.store.peer(candidate.observed.peerId):this.store.placeholder(slot.view.host,current.peer.cwd,roomMemberName({host:slot.view.host}));
        return{slot,candidate,peer};
      });
      let formed=target??this.store.rooms.create([current.peer.id,...elected.map(item=>item.peer.id)]);
      if(target)for(const {peer} of elected){
        this.store.rooms.join(formed.id,peer.id,formed.revision);formed=this.store.rooms.room(formed.id)!;
      }
      for(const peerId of affected)this.store.selections.invalidate(peerId);
      const activations=elected.map(({slot,candidate,peer}):RoomFormationActivationRecord=>{
        const activation={planId:fresh.id,roomId:formed.id,member:this.store.rooms.membership(formed.id,peer.id)!,peer,origin:fresh.origin,
          kind:candidate.view.kind,requestedProfile:candidate.view.kind==='new'?fresh.profiles[slot.view.host]:undefined,
          ownership:candidate.observed?.kind==='restore'?candidate.observed.ownership:undefined};
        this.ports.reserve(activation);return activation;
      });
      const joined=new Set([current.peer.id,...elected.map(item=>item.peer.id)]);
      const retained=target?this.store.rooms.members(formed.id).filter(member=>!joined.has(member.peerId)).map((member):RoomFormationMemberReceipt=>{
        const peer=this.store.peer(member.peerId);
        return{host:peer.host,member_id:peer.id,name:roomMemberName(peer),kind:'retained',
          activation:peer.state==='offline'||peer.state==='paused'||peer.state==='unknown'?'queued':peer.state==='starting'?'starting':'live'};
      }):[];
      const members=fresh.slots.flatMap((slot):RoomFormationMemberReceipt[]=>{
        const {slot_id,host}=slot.view;
        if(slot.view.mode==='self')return[{slot_id,host,member_id:current.peer.id,name:roomMemberName(current.peer),kind:'self',activation:'live'},...retained];
        const item=elected.find(value=>value.slot.view.slot_id===slot_id)!;
        return[{slot_id,host,name:roomMemberName(item.peer),member_id:item.peer.id,kind:item.candidate.view.kind,
          activation:item.candidate.view.kind==='attach'?'live':'starting'}];
      });
      const submitted=fresh.draft&&this.ports.acceptDraft(fresh.draft);
      const receipt:RoomFormationReceipt={plan_id:fresh.id,version:fresh.version,status:'committed',room_id:formed.id,members,
        draft_sent:!!submitted,...(submitted?{draft_message_id:submitted.message_id}:{})};
      fresh.status='committed';fresh.retiredAt=Date.now();fresh.receipt=receipt;fresh.commitKey=key;delete fresh.leaseId;
      this.store.roomFormationPlans.save(fresh);
      this.store.event('room.formation.committed',{planId:fresh.id,roomId:formed.id},this.store.cooperationMembers(formed.id));
      this.store.afterCommit('room_formation',()=>this.ports.committed(receipt,activations));
      return receipt;
    }));
  }
}
