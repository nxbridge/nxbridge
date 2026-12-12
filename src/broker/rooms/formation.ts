import {createHash,randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {RoomFormationRow} from '../../storage/room-formation-plans.js';
import {hostLabel,type Actor,type Endpoint,type Host,type ModelProfile,type Peer,type PermissionClass} from '../../types.js';
import type {Room,RoomMember} from '../../shared/room-model.js';
import type {MemberRulesGap} from '../../shared/member-rule-capability.js';
import type {RoomFormationCandidate,RoomFormationChoice,RoomFormationForm,RoomFormationLeaseRef,RoomFormationMemberReceipt,RoomFormationPlan,
  RoomFormationCommit,RoomFormationPlanRef,RoomFormationProfiles,RoomFormationReceipt,RoomFormationSlot} from '../../shared/room-formation.js';
import {formationRuleReasons} from '../../shared/room-formation.js';
import {BridgeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import {validateMessageText} from '../../shared/message-content.js';
import {memberEnabled,requireMemberEnabled} from '../member-control.js';
import {agyEnrollmentUnverified,agyEnrollmentStatusText,type AgyEnrollmentView} from '../../integration/room-copy.js';
import {formationHoldText,formationStateText} from '../../integration/room-formation-view.js';
import {roomReplyRoute,roomRequestFingerprint,type RoomSendRequest} from './coordinator.js';
import {roomMemberName,type RoomRouteMember} from './presentation.js';
import {currentMemberEndpoint} from './member-facts.js';
import type {RelationshipOperation} from '../recovery/window-recovery.js';

const PLAN_MS=600_000;
const changed=()=>new BridgeError('formation_changed','候选、选择或当前会话已经改变，请刷新组队方案。');
const expired=()=>new BridgeError('formation_expired','组队方案已经失效。');
const leaseChanged=()=>new BridgeError('formation_lease_changed','此表单已失效，请使用最近打开的组队表单。');
const choiceRequired=()=>new BridgeError('formation_choice_required','请由用户在原生表单里确认每个需要选择的成员。');
const conflict=()=>new BridgeError('idempotency_conflict','同一次操作不能改变组队请求或已确认的选择。');
const pendingLaunch=(room?:Room)=>Object.assign(new BridgeError('formation_launch_pending','这个宿主仍在等待原生登记或确认回收，请用 nxbridge status 查看。'),
  room?.kind==='room'?{room_params:{room_id:room.id}}:{});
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
  sourcePermission?:PermissionClass;
}

export interface FormationHold {code:string;automatic?:true;member?:string;restart?:true;rulesGap?:MemberRulesGap;status_text?:RoomFormationPlan['status_text']}
export interface RoomFormationPorts {
  policies(peer:Peer):readonly RoomFormationHostPolicy[];
  observe(input:RoomFormationInventoryRequest):Promise<RoomFormationInventory>;
  supportsRoom(peer:Peer):boolean;
  rulesAdopted(peer:Peer):boolean;
  rulesHold?(peer:Peer,queued:boolean,readOnly?:boolean):FormationHold;
  sourcePermission?(peer:Peer):PermissionClass;
  admissionHold?(peer:Peer,requestedHosts:readonly Host[]):string|undefined;
  inventoryHold?(peer:Peer,host:Host,room?:Room):string|undefined;
  assertRelationship?(peer:Peer,operation:RelationshipOperation):void;
  blocksAutomaticRelationship?(peer:Peer):boolean;
  attachment?(sources:readonly Peer[],targets:readonly Peer[]):Promise<RelationshipOperation>;
  recoveryChoice?(peer:Peer):string|undefined;
  confirmRecoveryChoice?(peer:Peer,stamp:string,targets:readonly Peer[]):Promise<RelationshipOperation>;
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
  createdAt?:number;
  queuedAt?:number;
  room?:{id:string;revision:number};
  profiles:RoomFormationProfiles;
  draft?:RoomSendRequest;
  draftRequestKey?:string;
  recoveryChoice?:string;
  slots:Slot[];
  choiceHosts?:Host[];
  reasonCode?:string;
  reasonMember?:string;
  statusText?:RoomFormationPlan['status_text'];
  leaseId?:string;
  leaseUntil?:number;
  cancelledLeaseId?:string;
  commitKey?:string;
  receipt?:RoomFormationReceipt;
  intent?:{
    selections:Record<string,string>;
    membershipIds:string[];
    roomKind?:Room['kind'];
    sourceSession:string;
    sourceBinding?:Actor['binding'];
    sourcePermission:PermissionClass;
  };
}

const profileKey=(value?:ModelProfile)=>[value?.model??null,value?.effort??null,value?.serviceTier??null];
const profileFacts=(profile:{model?:string|null;effort?:string|number|null})=>({...profile.model&&{model:profile.model},
  ...(profile.effort!=null&&{effort:profile.effort})});
const draftKey=(draft?:RoomFormationRequest['draft'])=>{
  if(!draft)return null;
  const {required,resolves,replyExpected}=roomReplyRoute(draft);
  return [draft.message,draft.to??null,draft.in_reply_to??null,replyExpected,!!draft.close_topic,draft.intent??null,draft.image_refs??[],
    ...(required||resolves?[[required??[],resolves??[]]]:[])];
};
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
const canCreate=(policy:RoomFormationHostPolicy,recoveryChoice?:string)=>policy.canCreate&&(!recoveryChoice||policy.canAutoCreate!==false);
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
    return{peer,scope:this.originScope(peer,endpoint,binding)};
  }

  private originScope(peer:Peer,endpoint:Endpoint,binding=this.store.bindings.current(peer.id)):string{
    return JSON.stringify([peer.id,peer.sessionId,binding?.key,binding?.epoch,endpoint.epoch,endpoint.address,
      endpoint.pid,endpoint.procStart,endpoint.native?.pid,endpoint.native?.procStart,endpoint.runtimeId,endpoint.configHome]);
  }


  outsideHold(peer:Peer,hosts:readonly Host[],strictRules=false,submitted?:{host:Host;draftCreatedAt:number},repairSource=false):BridgeError|undefined{
    const room=this.store.rooms.roomFor(peer.id),endpoint=currentMemberEndpoint(this.store,peer);
    if(peer.sessionId&&(strictRules||endpoint?.roomCapability===1||endpoint?.neutralRulesGap)){
      const hold=this.ruleHold(peer,true,{readOnly:true});
      if(hold)return this.holdError(hold,room);
    }
    for(const host of hosts){
      const code=this.ports.inventoryHold?.(peer,host,room);
      if(code)return this.holdError({code},room);
    }
    const active=endpoint??this.store.endpoint(peer.id);
    const origin={peer,scope:active?.active&&!active.pendingContext?this.originScope(peer,active):undefined};
    const retained=this.retainedPlan(origin,room),plan=retained??this.scopedPending(origin);
    if(!plan||this.supersededByRecoveryChoice(peer,plan)||!retained&&!this.currentPending(plan,room))return;
    if(repairSource&&plan.scope===origin.scope&&!plan.receipt&&['pending','queued','blocked'].includes(plan.status))return;

    if(submitted&&!retained&&plan.reasonCode==='formation_launch_pending'&&plan.createdAt!==undefined
      &&submitted.draftCreatedAt<=plan.createdAt&&plan.slots.some(({view})=>view.host===submitted.host)
      &&this.ports.admissionHold?.(peer,[submitted.host])==='formation_launch_pending')return;
    return this.pendingError(plan,!!retained,true);
  }

  private projectCandidates(peer:Peer,policy:RoomFormationHostPolicy,room?:Room,selected?:RoomFormationObservedCandidate):RoomFormationInventoryRequest{
    const attachable=policy.canAttach&&selected?.kind!=='restore'?this.store.candidateWindows(policy.host,peer.cwd)
      .filter(value=>value.owner==='user'&&memberEnabled(this.store,value)&&(!selected||value.id===selected.peerId)):[];
    const seen=new Set<string>();
    const historical=this.store.previousRoomMembers(peer.id);
    if(policy.host==='agy'&&room)for(const member of this.store.rooms.members(room.id,true))if(member.leftAt!==null)historical.push(member);
    const previous=this.ports.blocksAutomaticRelationship?.(peer)||!policy.canCreate||selected?.kind==='attach'?[]:historical.flatMap(membership=>{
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

      if(observed.kind==='attach'&&!this.ports.supportsRoom(target))return;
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

  private policies(peer:Peer,room?:Room,available=this.ports.policies(peer)):RoomFormationHostPolicy[]{
    const members=room?this.store.rooms.members(room.id).map(member=>this.store.peer(member.peerId)):[peer];
    return available.filter(policy=>policy.installed&&policy.enabled&&!members.some(member=>member.host===policy.host));
  }

  private hostLeft(room:Room|undefined,host:Host):boolean{
    return !!room&&this.store.rooms.members(room.id,true).some(member=>member.leftAt!==null&&this.store.getPeer(member.peerId)?.host===host);
  }

  private async slots(peer:Peer,room:Room|undefined,profiles:RoomFormationProfiles,choiceHosts?:ReadonlySet<Host>,recoveryChoice?:string):Promise<Slot[]>{
    const held=this.ports.blocksAutomaticRelationship?.(peer),attachOnly=held&&!recoveryChoice;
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
        const needsChoice=!!held||!!recoveryChoice||candidates.length>0||policy.canAutoCreate===false||choiceHosts?.has(host)||this.hostLeft(room,host);
        if(canCreate(policy,recoveryChoice)&&!attachOnly)candidates.push({view:{key:randomUUID(),kind:'new',facts:{name:host,owner:'nxbridge',cwd:peer.cwd,...profileFacts(requested_profile)}}});
        if(!candidates.length)return unavailable(attachOnly?'lineage_choice':
          recoveryChoice&&policy.canAutoCreate===false?'creation_disabled':policy.creationReasonCode??'creation_disabled');
        return{view:{...base,mode:needsChoice?'choose':'auto_create'},candidates};
      }catch(error){
        if(error instanceof BridgeError&&error.code==='ambiguous_endpoint')return unavailable();
        throw error;
      }
    }));
    const selectable=attachOnly?slots.filter(slot=>slot.view.mode==='choose'):
      recoveryChoice?slots.filter(slot=>slot.view.reason_code!=='creation_disabled'):slots;
    return[{view:{slot_id:peer.host,host:peer.host,mode:'self'},candidates:[]},...(selectable.length?selectable:slots)];
  }

  private target(peer:Peer,mode:Plan['mode']):Room|undefined{
    const current=this.store.rooms.roomFor(peer.id);
    if(mode==='grow'&&!current||mode==='form'&&current||current?.paused)throw changed();
    return current;
  }

  private ruleHold(peer:Peer,defer:boolean,{queued=false,readOnly=false}={}):FormationHold|undefined{
    if(this.ports.rulesAdopted(peer))return;
    const hold=defer?this.ports.rulesHold?.(peer,queued,readOnly):undefined;
    return{code:'waiting_rules',...hold,...(defer?{member:roomMemberName(peer)}:{})};
  }

  private admission(peer:Peer,room:Room|undefined,defer=false,policies=this.ports.policies(peer),queued=false):FormationHold|undefined{
    const members=room?this.store.rooms.members(room.id).map(member=>this.store.peer(member.peerId)):[peer];
    if(members.some(member=>!memberEnabled(this.store,member)))return{code:'member_disabled'};
    if(policies.some(policy=>!policy.enabled&&members.some(member=>member.host===policy.host)))return{code:'host_disabled'};
    const held=this.ports.admissionHold?.(peer,this.policies(peer,room,policies).map(policy=>policy.host));if(held)return{code:held};
    const holds=members.flatMap(member=>this.ruleHold(member,defer,{queued})??[]);
    const promotion=room?.kind==='pair'?this.store.rooms.promotionHold(room.id,'join'):undefined;
    if(promotion)holds.push(defer&&promotion.reason!=='native_pending'?{code:'room_promotion_unverified'}:
      {code:'room_promotion_pending',...(defer?{automatic:true as const}:{})});
    return holds.find(hold=>!hold.automatic)??holds[0];
  }

  private hold(peer:Peer,room:Room|undefined,slots:Slot[],defer=false,policies?:readonly RoomFormationHostPolicy[],queued=false):FormationHold|undefined{
    const admission=this.admission(peer,room,defer,policies,queued),slot=slotHold(slots);
    return slots.length===1?{code:'formation_unavailable'}:admission&&!admission.automatic?admission:slot?{code:slot}:admission;
  }

  private setReason(plan:Plan,peer:Peer,room:Room|undefined,defer:boolean):void{
    const hold=this.admission(peer,room,defer);
    plan.reasonCode=plan.slots.length===1?'formation_unavailable':hold&&!hold.automatic?hold.code:
      slotHold(plan.slots)==='lineage_choice'?'lineage_choice':undefined;
    plan.reasonMember=plan.reasonCode===hold?.code?hold?.member:undefined;
    plan.statusText=plan.reasonCode===hold?.code?hold?.status_text:undefined;
  }

  private load(origin:Origin,id:string):Plan{
    const plan=this.store.roomFormationPlans.get<Plan>(id);
    if(!plan||plan.scope!==origin.scope&&(!plan.intent||!this.intentOriginMatches(plan,origin)))throw expired();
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

  private view(plan:Plan,defer=false):RoomFormationPlan{
    const legacy=!defer&&(plan.status==='queued'||plan.status==='blocked');
    return{plan_id:plan.id,version:plan.version,expires_at:plan.expiresAt,
      status:legacy?'pending':plan.status==='pending'&&plan.expiresAt<=Date.now()?'expired':plan.status,
      room_revision:plan.room?.revision,reason_code:plan.reasonCode,slots:plan.slots.map(slot=>({...slot.view,candidates:slot.candidates.map(item=>item.view)})),
      ...(defer&&plan.reasonMember?{reason_member:plan.reasonMember}:{}),
      ...(defer&&plan.statusText?{status_text:plan.statusText}:{}),
      ...(defer&&plan.intent&&plan.draft&&plan.status!=='cancelled'&&!plan.receipt?{draft_pending:true as const}:{}),
      ...(plan.receipt?{receipt:plan.receipt}:{})};
  }

  private intentOriginMatches(plan:Plan,origin:Pick<Origin,'peer'>):boolean{
    if(plan.peerId!==origin.peer.id||!plan.intent)return false;
    const binding=this.store.bindings.current(origin.peer.id),source=plan.intent.sourceBinding;
    if(!source||source.key!==binding?.key)return false;
    if(plan.intent.sourceSession===origin.peer.sessionId&&source.epoch===binding.epoch)return true;
    const room=plan.room&&this.store.cooperationFor(origin.peer.id);
    return !plan.draft&&room?.id===plan.room?.id&&!!room?.membershipId&&plan.intent.membershipIds.includes(room.membershipId);
  }

  private otherPending(origin:Origin,defer=false):Plan|undefined{
    const room=this.store.rooms.roomFor(origin.peer.id),retained=this.retainedPlan(origin,room);
    const plan=retained??this.scopedPending(origin);
    if(plan&&this.supersededByRecoveryChoice(origin.peer,plan))return;
    if(plan&&(retained||this.currentPending(plan,room)))throw this.pendingError(plan,!!retained,defer);
    return plan;
  }

  private scopedPending({peer,scope}:Pick<Origin,'peer'>&{scope?:string}):Plan|undefined{
    return scope===undefined?undefined:this.store.roomFormationPlans.pending<Plan>(peer.id,scope);
  }

  private currentPending(plan:Plan,room?:Room):boolean{
    return plan.expiresAt>Date.now()&&this.targetMatches(plan,room);
  }

  private targetMatches(plan:Plan,room?:Room):boolean{
    return plan.mode===(room?'grow':'form')&&room?.id===plan.room?.id;
  }

  private pendingError(plan:Plan,retained:boolean,defer:boolean):BridgeError{
    return Object.assign(
      new BridgeError('formation_pending','当前会话已有待处理的组队方案，请先处理原方案。'),
      {formation_plan:this.view(plan,defer),draft_pending:!!plan.draft,retained});
  }

  private retainedPlan(origin:Pick<Origin,'peer'>&{scope?:string},room?:Room):Plan|undefined{
    const matches=(plan:Plan)=>!this.supersededByRecoveryChoice(origin.peer,plan)&&this.targetMatches(plan,room)&&
      (plan.scope===origin.scope||this.intentOriginMatches(plan,origin));
    const queued=this.store.roomFormationPlans.queued<Plan>(origin.peer.id).find(matches);
    if(queued)return queued;
    const latest=this.store.roomFormationPlans.latestOutcome<Plan>(origin.peer.id);
    if(latest?.status==='blocked'&&matches(latest))return latest;
  }

  private supersededByRecoveryChoice(peer:Peer,plan:Plan):boolean{

    return !!plan.draft&&!plan.recoveryChoice&&!!this.ports.recoveryChoice?.(peer);
  }

  waiting(actor:Actor):{plan:RoomFormationPlan;pending_plan:true;pending_draft?:true}|undefined{
    const origin=this.origin(actor),plan=this.retainedPlan(origin,this.store.rooms.roomFor(origin.peer.id));
    if(plan)return{plan:this.view(plan,actor.formationCapability===2),pending_plan:true,...(plan.draft?{pending_draft:true as const}:{})};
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
    return plan&&this.view(plan,actor.formationCapability===2);
  }

  replayDraft(peer:Peer,input:RoomSendRequest){
    const {actor}=input;
    if(actor.via||actor.sessionId!==peer.sessionId)return;
    const plan=this.store.roomFormationPlans.draftByCall<Plan>(peer.id,actor.sessionId,actor.binding?.epoch,actor.callId);
    if(!plan?.draft)return;
    const cooperation=this.store.cooperationFor(peer.id),receipt=plan.receipt;

    if(!plan.draftRequestKey&&receipt?.room_id===cooperation?.id&&receipt?.draft_message_id)return;
    if(!plan.recoveryChoice&&!receipt?.draft_message_id&&!cooperation&&!this.ports.blocksAutomaticRelationship?.(peer))return;
    if((plan.draftRequestKey??roomRequestFingerprint(plan.draft))!==roomRequestFingerprint(input))
      throw new BridgeError('idempotency_conflict','同一次发送不能修改待选消息。');
    if(receipt?.draft_message_id)return{status:'sent',message_id:receipt.draft_message_id,room_id:receipt.room_id,reused:true,persisted:true};
    if(plan.recoveryChoice&&plan.status==='cancelled')return{status:'formation_required',plan:this.view(plan,actor.formationCapability===2)};
    if(cooperation||plan.status==='cancelled'||plan.status==='expired')throw changed();
    const view=this.view(plan,actor.formationCapability===2);
    if(!plan.recoveryChoice&&view.status==='pending')view.reason_code='lineage_choice';
    return{status:'formation_required',plan:view,pending_plan:true,pending_draft:true};
  }

  async prepare(actor:Actor,request:RoomFormationRequest={},draftRequestKey?:string):Promise<RoomFormationPlan>{
    const defer=actor.formationCapability===2;
    const origin=this.origin(actor),callKey=planCallKey(origin,actor),previous=this.recorded(callKey,request);
    if(previous)return this.view(previous,defer);
    const recoveryChoice=actor.binding?this.ports.recoveryChoice?.(origin.peer):undefined;
    if(request.draft&&recoveryChoice&&this.store.selections.hasDraft(origin.peer,actor))throw changed();
    this.ports.assertRelationship?.(origin.peer,{kind:request.draft&&!recoveryChoice?'establish':'inspect'});
    this.otherPending(origin,defer);
    const currentRoom=this.store.rooms.roomFor(origin.peer.id),mode=request.mode??(currentRoom?'grow':'form');
    if(mode==='form'&&currentRoom)throw new BridgeError('formation_already_in_room','当前会话已经在房间里，可查看名单或邀请新成员。');
    const profiles=request.requestedProfiles??{};
    const draft=request.draft&&{...request.draft,actor};
    if(draft)validateMessageText(draft.message,!!draft.image_refs?.length);
    const fingerprint=requestFingerprint(request,mode);
    const room=this.target(origin.peer,mode),slots=await this.slots(origin.peer,room,profiles,undefined,recoveryChoice);
    return this.store.transaction(()=>{
      const current=this.origin(actor);
      if(current.scope!==origin.scope)throw changed();
      const repeated=this.recorded(callKey,request);
      if(repeated)return this.view(repeated,defer);
      if(recoveryChoice&&this.ports.recoveryChoice?.(current.peer)!==recoveryChoice)throw changed();
      if(draft&&recoveryChoice&&this.store.selections.hasDraft(current.peer,actor))throw changed();
      this.ports.assertRelationship?.(current.peer,{kind:draft&&!recoveryChoice?'establish':'inspect'});
      const target=this.target(current.peer,mode);
      if(room?.id!==target?.id||room?.revision!==target?.revision)throw changed();
      this.validateDraft(draft,current.peer,target,slots);
      const replaced=this.otherPending(current,defer);
      if(replaced){replaced.status='expired';this.store.roomFormationPlans.save(replaced);}
      const createdAt=Date.now();
      const plan:Plan={id:randomUUID(),callKey,peerId:origin.peer.id,createdAt,expiresAt:createdAt+PLAN_MS,status:'pending',
        version:1,scope:origin.scope,origin:actor,mode,fingerprint,room:room&&{id:room.id,revision:room.revision},
        profiles,draft,draftRequestKey,recoveryChoice,slots};
      this.setReason(plan,current.peer,target,defer);
      this.store.roomFormationPlans.save(plan);return this.view(plan,defer);
    });
  }

  inspect(actor:Actor,planId:string):RoomFormationPlan{return this.view(this.load(this.origin(actor),planId),actor.formationCapability===2);}

  private agyEnrollment(plan:Plan,peer:Peer):Omit<AgyEnrollmentView,'state'>|undefined{
    if(plan.status!=='queued'||plan.reasonCode!=='waiting_rules'||!plan.room||!plan.intent)return;
    let selectedGemini=false;
    try{
      const selected=this.selection(plan,plan.intent.selections);
      selectedGemini=selected.some(({slot})=>slot.view.host==='agy');
      if(!selectedGemini)return;
      if(!this.intentOriginMatches(plan,{peer}))return agyEnrollmentUnverified(peer.id);
      const room=this.queuedRoom(plan,peer);
      if(!room)return agyEnrollmentUnverified(peer.id);
      const members=this.store.rooms.members(room.id).map(member=>this.store.peer(member.peerId));
      for(const {candidate} of selected)if(candidate.observed?.kind==='attach'){
        const member=this.store.getPeer(candidate.observed.peerId);
        if(!member||this.stamp(member)!==candidate.stamp)return agyEnrollmentUnverified(peer.id);
        members.push(member);
      }
      const waiting=members.flatMap(member=>{
        const hold=this.ruleHold(member,true,{queued:true,readOnly:true});
        return hold?[{name:roomMemberName(member),host:member.host,owner:member.owner,rules_automatic:hold.automatic,rules_restart:hold.restart,
          rules_gap:hold.rulesGap,...(!hold.automatic?{rules_hold:hold.status_text??{zh:formationHoldText(hold.code,'zh'),en:formationHoldText(hold.code,'en')}}:{})}]:[];
      });
      if(!waiting.length)return;
      return{owner:waiting.some(member=>!member.rules_automatic)?'user':'auto',status_text:agyEnrollmentStatusText(waiting)};
    }catch(error){
      if(!(error instanceof BridgeError))throw error;

      if(selectedGemini)return agyEnrollmentUnverified(peer.id);
    }
  }

  status(peer:Peer){
    const plan=this.store.roomFormationPlans.latestOutcome<Plan>(peer.id);
    if(!plan)return;
    const view={plan_id:plan.id,status:plan.status,reason_code:plan.reasonCode,reason_member:plan.reasonMember,draft_pending:!!plan.draft&&!plan.receipt&&plan.status!=='cancelled',
      ...(plan.statusText?{status_text:plan.statusText}:{}),
      ...(plan.queuedAt!==undefined?{since:plan.queuedAt}:{}),
      hosts:plan.slots.filter(slot=>slot.view.mode!=='self').map(slot=>slot.view.host)};
    const enrollment=this.agyEnrollment(plan,peer);
    if(!enrollment)return{...view,agy_enrollment:undefined};
    const {owner,status_text}=enrollment,copy={...status_text,owner};
    return{...view,agy_enrollment:{state:'waiting_rules' as const,owner,plan_id:plan.id,
      ...(plan.queuedAt!==undefined?{since:plan.queuedAt}:{}),
      status_text:{zh:formationStateText(view,'zh',copy)!,en:formationStateText(view,'en',copy)!}}};
  }

  async refresh(actor:Actor,ref:RoomFormationPlanRef,profiles?:RoomFormationProfiles):Promise<RoomFormationPlan>{
    const defer=actor.formationCapability===2,origin=this.origin(actor),existing=this.load(origin,ref.plan_id);
    if(existing.status==='queued'||existing.status==='blocked')return this.view(existing,defer);
    this.ports.assertRelationship?.(origin.peer,{kind:'inspect'});
    const plan=this.pending(origin,ref,{allowRevisionChange:true});
    const nextProfiles={...plan.profiles,...profiles},room=this.target(origin.peer,plan.mode);

    const choiceHosts=new Set(plan.choiceHosts);
    for(const {view} of plan.slots)if(view.mode==='choose')choiceHosts.add(view.host);
    if(plan.recoveryChoice&&this.ports.recoveryChoice?.(origin.peer)!==plan.recoveryChoice)throw changed();
    const slots=await this.slots(origin.peer,room,nextProfiles,choiceHosts,plan.recoveryChoice);
    return this.store.transaction(()=>{
      const current=this.origin(actor),fresh=this.pending(current,ref,{allowRevisionChange:true,admitted:true}),target=this.target(current.peer,fresh.mode);
      if(room?.revision!==target?.revision)throw changed();
      this.ports.assertRelationship?.(current.peer,{kind:'inspect'});
      fresh.version++;fresh.profiles=nextProfiles;fresh.slots=slots;
      fresh.choiceHosts=choiceHosts.size?[...choiceHosts]:undefined;
      fresh.room=target&&{id:target.id,revision:target.revision};this.setReason(fresh,current.peer,target,defer);
      try{this.validateDraft(fresh.draft,current.peer,target,slots);}
      catch(error){
        if(!(error instanceof BridgeError)||!invalidDraftRoutes.has(error.code))throw error;
        fresh.status='expired';fresh.retiredAt=Date.now();fresh.reasonCode=error.code;delete fresh.statusText;delete fresh.leaseId;
      }
      this.store.roomFormationPlans.save(fresh);return this.view(fresh,defer);
    });
  }

  async claim(actor:Actor,ref:RoomFormationPlanRef,proof:unknown):Promise<RoomFormationForm>{
    const defer=actor.formationCapability===2;
    const read=(admitted=false)=>{
      const origin=this.origin(actor),plan=this.load(origin,ref.plan_id);
      if(defer&&(plan.status==='queued'||plan.status==='blocked')&&plan.version===ref.version)return plan;
      return this.pending(origin,ref,admitted?{admitted:true}:{});
    };
    const initial=read();
    if(initial.status==='pending'){
      this.ports.assertRelationship?.(this.origin(actor).peer,{kind:'inspect'});
      const held=initial.reasonCode??slotHold(initial.slots);
      if(held)throw initial.statusText?this.holdError({code:held,status_text:initial.statusText}):new BridgeError(held,'组队条件尚未满足，请刷新方案。');
      if(!initial.slots.some(slot=>slot.view.mode==='choose'))
        throw new BridgeError('formation_choice_not_required','当前方案没有需要用户选择的成员。');
    }
    await this.ports.authorizeNative(actor,proof,'claim',ref);
    return this.store.transaction(()=>{
      const plan=read(true),leaseId=randomUUID();
      if(plan.status==='pending')this.ports.assertRelationship?.(this.origin(actor).peer,{kind:'inspect'});
      plan.leaseUntil=plan.status==='pending'?plan.expiresAt:Date.now()+PLAN_MS;
      plan.leaseId=leaseId;this.store.roomFormationPlans.save(plan);
      return{plan_id:plan.id,version:plan.version,lease_id:leaseId,expires_at:plan.leaseUntil,plan:this.view(plan,defer)};
    });
  }

  private leased(plan:Plan,id:string):void{
    if(plan.leaseId!==id)throw leaseChanged();
  }

  async cancel(actor:Actor,ref:RoomFormationLeaseRef,proof:unknown,reopen=false):Promise<RoomFormationPlan>{
    const defer=actor.formationCapability===2;
    const read=()=>this.load(this.origin(actor),ref.plan_id);
    const repeated=(plan:Plan)=>plan.cancelledLeaseId===ref.lease_id;
    const manageable=(plan:Plan)=>defer&&(plan.status==='queued'||plan.status==='blocked');
    const initial=read();
    if(repeated(initial)||initial.status==='committed')return this.view(initial,defer);
    if(!manageable(initial)&&(initial.status!=='pending'||initial.expiresAt<=Date.now())||manageable(initial)&&(initial.leaseUntil??0)<=Date.now())throw expired();
    this.leased(initial,ref.lease_id);
    try{await this.ports.authorizeNative(actor,proof,'cancel',ref);}
    catch(error){const plan=read();if(repeated(plan)||plan.status==='committed')return this.view(plan,defer);throw error;}
    return this.store.transaction(()=>{
      const plan=read();
      if(repeated(plan)||plan.status==='committed')return this.view(plan,defer);
      if(plan.status!=='pending'&&!manageable(plan)||reopen&&!manageable(plan))throw expired();
      this.leased(plan,ref.lease_id);
      if(reopen){
        const origin=this.origin(actor),target=this.target(origin.peer,plan.mode);
        if(target?.id!==plan.room?.id)throw changed();
        plan.status='pending';plan.version++;plan.expiresAt=Date.now()+PLAN_MS;
        plan.scope=origin.scope;plan.origin=actor;
        delete plan.intent;delete plan.commitKey;delete plan.retiredAt;delete plan.queuedAt;
      }else{plan.status='cancelled';plan.retiredAt=Date.now();}
      plan.cancelledLeaseId=ref.lease_id;delete plan.leaseId;delete plan.leaseUntil;
      this.store.roomFormationPlans.save(plan);return this.view(plan,defer);
    });
  }

  async release(actor:Actor,ref:RoomFormationLeaseRef):Promise<RoomFormationPlan>{
    return this.store.transaction(()=>{
      const plan=this.load(this.origin(actor),ref.plan_id);

      if(['pending','queued','blocked'].includes(plan.status)&&plan.leaseId===ref.lease_id){
        delete plan.leaseId;delete plan.leaseUntil;this.store.roomFormationPlans.save(plan);
      }
      return this.view(plan,actor.formationCapability===2);
    });
  }

  private selection(plan:Plan,selections:Record<string,string>={}):{slot:Slot;candidate:Candidate}[]{
    const wanted=plan.slots.filter(slot=>slot.view.mode==='choose');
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

  private guardCandidate(peer:Peer,room:Room|undefined,slot:Slot,candidate:Candidate,recoveryChoice?:string,policy=this.currentPolicy(peer,slot.view.host)):RoomFormationInventoryRequest{
    const held=this.ports.inventoryHold?.(peer,slot.view.host,room);
    if(held)throw held==='formation_launch_pending'?pendingLaunch(room):new BridgeError(held,'这个宿主仍在等待原生登记或确认回收，请用 nxbridge status 查看。');
    const observed=candidate.observed;
    if((observed?.kind==='attach'?!policy.canAttach:!canCreate(policy,recoveryChoice))||
      slot.view.mode==='auto_create'&&(policy.canAutoCreate===false||this.hostLeft(room,policy.host)))throw changed();
    try{
      const source=this.projectCandidates(peer,policy,room,observed);
      if(observed){
        const target=observed.kind==='attach'?source.attachable[0]:source.previous[0]?.peer;
        if(!target||observed.kind==='attach'&&!this.ports.supportsRoom(target)||this.stamp(target)!==candidate.stamp)throw changed();
      }
      return source;
    }catch(error){
      if(error instanceof BridgeError&&error.code==='ambiguous_endpoint')throw changed();
      throw error;
    }
  }

  private selectedHold(selected:ReturnType<RoomFormation['selection']>,defer:boolean,queued=false):FormationHold|undefined{
    const holds=selected.flatMap(({candidate})=>{
      if(candidate.observed?.kind!=='attach')return[];
      const target=this.store.getPeer(candidate.observed.peerId);
      if(!target)throw changed();
      const held=this.ruleHold(target,defer,{queued});
      if(!held)return[];
      if(!defer){
        const message=`${hostLabel(target.host)}「${roomMemberName(target)}」还没换上新规则。`;
        throw Object.assign(new BridgeError('formation_candidate_not_ready',message),{user_text:message});
      }
      return[held];
    });
    return holds.find(hold=>!hold.automatic)??holds[0];
  }

  private inventoryStamp(source:RoomFormationInventoryRequest):string{
    return JSON.stringify([
      source.attachable.map(peer=>[peer.id,this.stamp(peer),this.ports.supportsRoom(peer)]).sort(),
      source.previous.map(value=>[value.membership.id,value.peer.id,this.stamp(value.peer)]).sort()
    ]);
  }

  private async checkSelection(peer:Peer,room:Room|undefined,slot:Slot,candidate:Candidate,recoveryChoice?:string):Promise<string|undefined>{
    const source=this.guardCandidate(peer,room,slot,candidate,recoveryChoice);
    const emptyScope=slot.view.mode==='auto_create'?this.inventoryStamp(source):undefined;
    if(candidate.observed||slot.view.mode==='auto_create'||source.previous.some(value=>!value.peer.sessionId)){
      const inventory=await this.ports.observe(source);
      if(!inventory.complete)throw inventory.reasonCode==='formation_launch_pending'?
        pendingLaunch(room):changed();
      if(candidate.observed){

        const key=observedKey(candidate.observed);
        if(!inventory.candidates.length||inventory.candidates.some(value=>observedKey(value)!==key))throw changed();
      }else if(slot.view.mode==='auto_create'&&inventory.candidates.length)throw changed();
    }
    return emptyScope;
  }

  async commit(actor:Actor,choice:RoomFormationChoice,proof:unknown):Promise<RoomFormationReceipt>{
    return this.finish(actor,choice,choice,proof,false);
  }

  commitAutomatic(actor:Actor,ref:RoomFormationPlanRef):Promise<RoomFormationReceipt>{
    return this.finish(actor,ref,undefined,undefined,false);
  }

  submit(actor:Actor,ref:RoomFormationPlanRef,choice?:RoomFormationChoice,proof?:unknown):Promise<RoomFormationCommit>{
    return this.finish(actor,ref,choice,proof,true);
  }

  private finish(actor:Actor,ref:RoomFormationPlanRef,choice:RoomFormationChoice|undefined,proof:unknown,defer:false):Promise<RoomFormationReceipt>;
  private finish(actor:Actor,ref:RoomFormationPlanRef,choice:RoomFormationChoice|undefined,proof:unknown,defer:true,resumeAutomatic?:()=>boolean):Promise<RoomFormationCommit>;
  private async finish(actor:Actor,ref:RoomFormationPlanRef,choice:RoomFormationChoice|undefined,proof:unknown,defer:boolean,resumeAutomatic?:()=>boolean):Promise<RoomFormationCommit>{
    const origin=this.origin(actor),key=commitKey(choice??ref);
    const replay=(current:Origin)=>{
      const plan=this.load(current,ref.plan_id);
      if(!plan.receipt&&!(defer&&plan.intent&&['queued','blocked','cancelled'].includes(plan.status)))return;
      if(plan.version!==ref.version||plan.commitKey!==key)throw conflict();
      return plan.receipt??this.view(plan,true);
    };
    const previous=replay(origin);if(previous)return previous;
    const plan=this.pending(origin,ref);if(choice)this.leased(plan,choice.lease_id);
    const room=this.target(origin.peer,plan.mode),held=this.hold(origin.peer,room,plan.slots,defer);
    if(held&&!held.automatic)throw this.holdError(held,room);
    const selected=this.selection(plan,choice?.selections);
    if(choice)try{await this.ports.authorizeNative(actor,proof,'commit',{plan_id:ref.plan_id,version:ref.version});}
    catch(error){const completed=replay(this.origin(actor));if(completed)return completed;throw error;}
    const operation=await this.relationship(this.origin(actor).peer,plan,selected,!!choice);
    this.ports.assertRelationship?.(this.origin(actor).peer,operation);
    const attachedHold=this.selectedHold(selected,defer);
    if(attachedHold&&!attachedHold.automatic)throw this.holdError(attachedHold);
    const affected=this.affected(origin.peer,room,selected);
    const emptyScopes=await Promise.all(selected.map(({slot,candidate})=>this.checkSelection(origin.peer,room,slot,candidate,plan.recoveryChoice)));
    return this.ports.withRosterChange(affected,()=>this.store.transaction(()=>{
      if(resumeAutomatic&&!resumeAutomatic())throw new BridgeError('handoff_retry','协调器正在交接，等待继续组队。');
      const current=this.origin(actor),repeated=replay(current);if(repeated)return repeated;
      const fresh=this.pending(current,ref,{admitted:true});if(choice)this.leased(fresh,choice.lease_id);
      const target=this.target(current.peer,fresh.mode),blocked=this.commitHold(current.peer,target,fresh,selected,emptyScopes,defer,operation);
      if(blocked&&!blocked.automatic)throw this.holdError(blocked,target);
      if(resumeAutomatic&&fresh.expiresAt<=Date.now())throw expired();
      if(blocked){
        fresh.status='queued';fresh.reasonCode=blocked.code;fresh.reasonMember=blocked.member;fresh.commitKey=key;
        fresh.statusText=blocked.status_text;

        if(!resumeAutomatic||fresh.createdAt!==undefined)fresh.queuedAt=Date.now();

        fresh.intent={selections:choice?.selections??{},membershipIds:this.membershipIds(target),roomKind:target?.kind,
          sourceSession:actor.sessionId,sourceBinding:actor.binding,sourcePermission:resumeAutomatic?'unknown':this.ports.sourcePermission?.(current.peer)??'unknown'};
        delete fresh.leaseId;delete fresh.leaseUntil;
        this.store.roomFormationPlans.save(fresh);return this.view(fresh,true);
      }
      return this.commitRoster(current.peer,target,fresh,selected,affected,actor,key,resumeAutomatic?'unknown':undefined);
    }));
  }

  private holdError(hold:FormationHold,room?:Room):BridgeError{
    if(hold.status_text){
      const {zh,en}=hold.status_text;
      return Object.assign(new BridgeError(hold.code,zh),{user_text:zh,model_message:en});
    }
    if(hold.code==='formation_launch_pending')return pendingLaunch(room);
    if(hold.code==='inventory_unverified'){
      const zh=formationHoldText(hold.code,'zh'),en=formationHoldText(hold.code,'en');
      return Object.assign(new BridgeError(hold.code,zh),{user_text:zh,model_message:en});
    }
    const rules=formationRuleReasons[hold.code];
    if(rules){
      const member=(hold.member??'房间成员').replace(/[\u0000-\u001f\u007f-\u009f]/g,' ');
      const message=`这次组不成房间：${member}换不上新规则（${rules.zh}）。`;
      return Object.assign(new BridgeError(hold.code,message),{user_text:message});
    }
    return new BridgeError(hold.code,'当前成员仍待核验，暂时不能改变房间成员。');
  }

  private affected(peer:Peer,room:Room|undefined,selected:ReturnType<RoomFormation['selection']>):string[]{
    const present=room?this.store.rooms.members(room.id).map(member=>member.peerId):[peer.id];
    return [...new Set([...present,...selected.flatMap(({candidate})=>candidate.observed?[candidate.observed.peerId]:[])])].sort();
  }

  private membershipIds(room?:Room):string[]{return room?this.store.rooms.members(room.id).map(member=>member.id).sort():[];}

  private async relationship(peer:Peer,plan:Plan,selected:ReturnType<RoomFormation['selection']>,human:boolean):Promise<RelationshipOperation>{
    if(plan.recoveryChoice){
      if(!human||!selected.length||selected.some(({slot,candidate})=>slot.view.mode!=='choose'||candidate.observed?.kind==='restore'))throw choiceRequired();
      const targets=selected.flatMap(({candidate})=>candidate.observed?[this.store.peer(candidate.observed.peerId)]:[]);
      const operation=await this.ports.confirmRecoveryChoice?.(peer,plan.recoveryChoice,targets);
      if(operation?.kind!=='recovery-choice')throw changed();
      return operation;
    }

    if(human&&!plan.draft&&selected.length&&selected.every(({candidate})=>candidate.observed?.kind==='attach')){
      const targets=selected.map(({candidate})=>this.store.peer(candidate.observed!.peerId));
      const operation=await this.ports.attachment?.([peer],targets);
      if(operation?.kind==='attach')return operation;
    }
    return{kind:selected.some(({candidate})=>candidate.observed?.kind==='restore')?'restore':'establish'};
  }

  private commitHold(peer:Peer,room:Room|undefined,plan:Plan,selected:ReturnType<RoomFormation['selection']>,emptyScopes:(string|undefined)[],defer:boolean,operation:RelationshipOperation):FormationHold|undefined{
    if(operation.kind==='attach'&&plan.draft)throw changed();
    this.ports.assertRelationship?.(peer,operation);
    for(const {candidate} of selected)if(candidate.observed)this.ports.assertRelationship?.(this.store.peer(candidate.observed.peerId),operation);
    const current=this.ports.policies(peer),accepted=!!plan.intent,held=this.hold(peer,room,plan.slots,defer,current,accepted);
    if(held&&!held.automatic)return held;
    if(plan.intent){
      for(const {slot} of selected){
        const policy=current.find(value=>value.host===slot.view.host);
        if(policy?.enabled===false)return{code:'host_disabled'};
        if(!policy?.installed)return{code:'formation_host_missing'};
      }
    }
    const policies=this.policies(peer,room,current);
    if(operation.kind!=='attach'&&policies.length!==selected.length&&(!plan.recoveryChoice||
      policies.some(policy=>policy.canAutoCreate!==false&&!selected.some(({slot})=>slot.view.host===policy.host))))throw changed();

    selected.forEach(({slot,candidate},index)=>{
      const policy=policies.find(value=>value.host===slot.view.host);
      if(!policy||plan.intent&&candidate.view.kind==='new'&&JSON.stringify(profileKey({...policy.defaultProfile,...plan.profiles[policy.host]}))!==
        JSON.stringify(profileKey(slot.view.requested_profile)))throw changed();
      const source=this.guardCandidate(peer,room,slot,candidate,plan.recoveryChoice,policy);
      if(emptyScopes[index]!==undefined&&this.inventoryStamp(source)!==emptyScopes[index])throw changed();
    });
    const candidate=this.selectedHold(selected,defer,accepted);
    return candidate&&!candidate.automatic?candidate:held??candidate;
  }

  private queuedRoom(plan:Plan,peer:Peer):Room|undefined{
    const room=this.store.rooms.roomFor(peer.id);
    if(room?.paused)throw new BridgeError('room_paused','房间已暂停。');
    const intent=plan.intent!;
    if(!this.targetMatches(plan,room)||JSON.stringify(this.membershipIds(room))!==JSON.stringify(intent.membershipIds))throw changed();
    if(room&&plan.room&&room.revision!==plan.room.revision&&!(intent.roomKind==='pair'&&room.kind==='room'&&room.revision===plan.room.revision+1))throw changed();
    return room;
  }

  async advance(canAdvance:()=>boolean):Promise<void>{
    const plans=[...this.store.roomFormationPlans.queued<Plan>(),...this.store.roomFormationPlans.ruleRecovery<Plan>(Date.now())];
    for(const plan of plans){
      if(!canAdvance())return;
      try{
        if(plan.status==='pending'){

          await this.finish(plan.origin,{plan_id:plan.id,version:plan.version},undefined,undefined,true,canAdvance);
        }else await this.advancePlan(plan,canAdvance);
      }
      catch(error){
        if(!(error instanceof BridgeError))throw error;
        if(plan.status==='pending'||error.code==='pair_changing'||error.code==='ref_pending')continue;
        if(!canAdvance())return;
        this.recordHold(plan,{code:error.code});
      }
    }
  }

  private recordHold(plan:Plan,hold:FormationHold):void{
    if(plan.status===(hold.automatic?'queued':'blocked')&&plan.reasonCode===hold.code&&plan.reasonMember===hold.member&&
      plan.statusText?.zh===hold.status_text?.zh&&plan.statusText?.en===hold.status_text?.en)return;
    this.store.transaction(()=>{
      const current=this.store.roomFormationPlans.get<Plan>(plan.id);
      if(current?.status!==plan.status||current.version!==plan.version)return;
      if(!hold.automatic){current.status='blocked';current.retiredAt=Date.now();}
      else if(current.status==='blocked'){current.status='queued';delete current.retiredAt;}
      current.reasonCode=hold.code;current.reasonMember=hold.member;current.statusText=hold.status_text;this.store.roomFormationPlans.save(current);
    });
  }

  private async advancePlan(plan:Plan,canAdvance:()=>boolean):Promise<void>{
    const source=()=>{
      const peer=this.store.getPeer(plan.peerId),binding=peer&&this.store.bindings.current(peer.id);
      if(!peer?.sessionId||peer.owner!=='user')throw new BridgeError('formation_origin_changed','原发起窗口已改变。');

      if(binding?.transitioning&&binding.key===plan.intent!.sourceBinding?.key&&binding.sessionId===peer.sessionId&&
        Date.now()-(binding.lifecycleBoundaryAt??binding.observedAt)<PLAN_MS&&this.store.endpoint(peer.id)?.active)return;
      const actor:Actor={...plan.origin,memberId:peer.id,sessionId:peer.sessionId,binding:binding&&{key:binding.key,epoch:binding.epoch}};
      const origin=this.origin(actor);
      if(origin.scope!==plan.scope&&!this.intentOriginMatches(plan,origin))throw new BridgeError('formation_origin_changed','原发起窗口已改变。');
      return{actor,peer};
    };
    const current=source();if(!current)return;
    const {peer}=current,room=this.queuedRoom(plan,peer),selected=this.selection(plan,plan.intent!.selections);
    const operation=await this.relationship(peer,plan,selected,Object.keys(plan.intent!.selections).length>0);
    const hold=this.commitHold(peer,room,plan,selected,[],true,operation);
    if(hold){this.recordHold(plan,hold);return;}
    const affected=this.affected(peer,room,selected);
    const emptyScopes=await Promise.all(selected.map(({slot,candidate})=>this.checkSelection(peer,room,slot,candidate,plan.recoveryChoice)));
    if(!canAdvance())return;
    await this.ports.withRosterChange(affected,()=>this.store.transaction(()=>{
      if(!canAdvance())return;
      const fresh=this.store.roomFormationPlans.get<Plan>(plan.id);
      if(fresh?.status!==plan.status||fresh.version!==plan.version)return;
      const current=source();if(!current)return;
      const {actor,peer}=current,room=this.queuedRoom(fresh,peer),held=this.commitHold(peer,room,fresh,selected,emptyScopes,true,operation);
      if(held){this.recordHold(fresh,held);return;}
      this.commitRoster(peer,room,fresh,selected,affected,actor,fresh.commitKey!);
    }));
  }

  private commitRoster(origin:Peer,target:Room|undefined,fresh:Plan,selected:ReturnType<RoomFormation['selection']>,
    affected:string[],actor:Actor,key:string,restoredPermission?:PermissionClass):RoomFormationReceipt{
      const elected=selected.map(({slot,candidate})=>({slot,candidate,peer:candidate.observed?this.store.peer(candidate.observed.peerId):
        this.store.placeholder(slot.view.host,origin.cwd,roomMemberName({host:slot.view.host}))}));
      let formed=target??this.store.rooms.create([origin.id,...elected.map(item=>item.peer.id)]);
      if(target)for(const {peer} of elected){
        this.store.rooms.join(formed.id,peer.id,formed.revision);formed=this.store.rooms.room(formed.id)!;
      }
      for(const peerId of affected)this.store.selections.invalidate(peerId);
      const activations=elected.map(({slot,candidate,peer}):RoomFormationActivationRecord=>{
        const activation={planId:fresh.id,roomId:formed.id,member:this.store.rooms.membership(formed.id,peer.id)!,peer,origin:actor,
          kind:candidate.view.kind,requestedProfile:candidate.view.kind==='new'?fresh.profiles[slot.view.host]:undefined,

          sourcePermission:restoredPermission??(fresh.intent&&origin.host==='claude'&&fresh.intent.sourceSession!==origin.sessionId?'unknown':fresh.intent?.sourcePermission),
          ownership:candidate.observed?.kind==='restore'?candidate.observed.ownership:undefined};
        this.ports.reserve(activation);return activation;
      });
      const joined=new Set([origin.id,...elected.map(item=>item.peer.id)]);
      const retained=target?this.store.rooms.members(formed.id).filter(member=>!joined.has(member.peerId)).map((member):RoomFormationMemberReceipt=>{
        const peer=this.store.peer(member.peerId);
        return{host:peer.host,member_id:peer.id,name:roomMemberName(peer),kind:'retained',
          activation:peer.state==='offline'||peer.state==='paused'||peer.state==='unknown'?'queued':peer.state==='starting'?'starting':'live'};
      }):[];
      const members=fresh.slots.flatMap((slot):RoomFormationMemberReceipt[]=>{
        const {slot_id,host}=slot.view;
        if(slot.view.mode==='self')return[{slot_id,host,member_id:origin.id,name:roomMemberName(origin),kind:'self',activation:'live'},...retained];
        const item=elected.find(value=>value.slot.view.slot_id===slot_id)!;
        return[{slot_id,host,name:roomMemberName(item.peer),member_id:item.peer.id,kind:item.candidate.view.kind,
          activation:item.candidate.view.kind==='attach'?'live':'starting'}];
      });
      const submitted=fresh.draft&&this.ports.acceptDraft(fresh.draft);
      const receipt:RoomFormationReceipt={plan_id:fresh.id,version:fresh.version,status:'committed',room_id:formed.id,members,
        draft_sent:!!submitted,...(submitted?{draft_message_id:submitted.message_id}:{})};
      fresh.status='committed';fresh.retiredAt=Date.now();fresh.receipt=receipt;fresh.commitKey=key;
      delete fresh.reasonCode;delete fresh.reasonMember;delete fresh.statusText;delete fresh.leaseId;delete fresh.leaseUntil;
      this.store.roomFormationPlans.save(fresh);
      this.store.event('room.formation.committed',{planId:fresh.id,roomId:formed.id},this.store.cooperationMembers(formed.id));
      this.store.afterCommit('room_formation',()=>this.ports.committed(receipt,activations));
      return receipt;
  }
}
