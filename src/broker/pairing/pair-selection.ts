import { statement } from '../../storage/sql-statements.js';
import {legacySelectionRow} from '../../storage/room-formation-plans.js';
import {windowRecoveryBlocked} from '../../storage/membership-effects.js';
import {clearImplicitPartner,deletedReplacementFor,implicitPartner,implicitPartnerPending,implicitPartnerWork} from './implicit-partner.js';
import { randomInt, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../../storage/store.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {validateMessageText} from '../../shared/message-content.js';
import {hostLabel,legacyPartnerHost,otherHost,partnerOf,type Actor,type BridgeConfig,type Host,type Peer} from '../../types.js';
import { candidateDescription, candidateLabel } from './pair-presentation.js';
import { pairLossView, ownedPartnerRestoreState, restorableOwnedPartner, refreshRestoreObservations, partnerConfigHome } from './pair-restore.js';
import { daemonCandidateNotice, daemonDelivery } from '../delivery/delivery-guidance.js';
import { authorizeDaemonWake } from '../../hosts/codex/daemon-wake.js';
import { settleChangedPair } from './pair-changes.js';
import { permissionGuidance, permissionFacts, type PermissionGuidance } from '../../integration/mcp/permission-guidance.js';
import { nativeDeliveryWait } from '../delivery/delivery-guidance.js';
import { recordManagedAdoption } from '../recovery/takeover.js';
import { hostingRecord, hostingStatus, writeHosting } from '../recovery/session-hosting.js';
import {pairLoss,type PairLoss} from './pair-loss.js';
import {requireMemberEnabled} from '../member-control.js';
import {formationLaunchPending} from '../rooms/formation-activation.js';
import {explicitPairChoiceKey} from '../../storage/settings.js';

export interface SendIntent {actor:Actor;message:string;to?:string|string[];in_reply_to?:string;auto_reply_to?:string;auto_reply_text?:string;reply_expected?:boolean;close_topic?:boolean;image_refs?:string[];intent?:'progress';roomRequestKey?:string;resolves?:string[];required_responders?:string[]}

export function selectionMessageId(value:unknown):string|undefined{
  const receipt=value as {message_id?:unknown;persisted?:boolean;status?:string}|undefined;
  if(typeof receipt?.message_id==='string'&&receipt.message_id&&(receipt.persisted===true||
      receipt.persisted===undefined&&receipt.status==='paired'))return receipt.message_id;
}
export interface PairCandidate {
  key:string;member_id:string;host:Host;session_id:string|null;name:string;cwd:string;
  kind:Peer['kind'];owner:Peer['owner'];state:Peer['state'];observed_at:number;activity_at:number|null;
  pid:number|null;generation:string|null;process_kind:'window'|'runtime'|'unknown';opened_at:number|null;model?:string;
  binding_epoch:string|null;endpoint_epoch:string|null;
  label?:string;description?:string;
  delivery_mode?:'daemon-pull';
  former_partner?:true;restore_state?:'resumable'|'gone'|'unverified';
  continuation_of?:string;
  permission_guidance?:PermissionGuidance;
  permission_facts?:ReturnType<typeof permissionFacts>;
}
interface Selection {
  id:string;peerId:string;callKey:string;sessionId:string;epoch?:string;code:string;createdAt:number;expiresAt:number;
  status:'pending'|'committed'|'cancelled'|'expired';candidates:PairCandidate[];draft?:SendIntent;receipt?:unknown;reason?:'bootstrap_required'|'launch_precondition'|'lineage_unverified'|'lineage_choice'|'pair_lost'|'hosting';proofDeadline?:number;lineagePairId?:string;lineageMembershipId?:string;lossId?:string;currentPairId?:string;
  messageId?:string;hostingTarget?:{memberId:string;sessionId:string|null;home?:string;cwd:string};hostingApplied?:true;
  launchPrecondition?:{code:string;message:string};
  lineageRouteRejection?:{code:string;message:string};
  attachOnly?:true;
  recoveryChoice?:string;
}
export interface SelectionChoice {selection_id:string;key?:string;action?:'choose'|'create'|'cancel'|'unpair'|'adopt'|'wait';model?:string;effort?:string|number;serviceTier?:string}

const lineage=(reason:Selection['reason'])=>reason==='lineage_unverified'||reason==='lineage_choice';
const recoverySelection="(COALESCE(json_extract(data,'$.reason'),'') IN ('lineage_unverified','lineage_choice') OR COALESCE(json_type(data,'$.recoveryChoice'),'')='text')";
export const LINEAGE_DRAFT_HELD='这个窗口之前的搭档状态正在核验，消息已保存，核验完成后自动接着发送，不用重发。';

const codeEligible=(epoch:Selection['epoch'],reason:Selection['reason'])=>!!epoch&&(!reason||reason==='bootstrap_required');
const publicCode=(selection:Selection)=>selection.status==='pending'&&!selection.recoveryChoice&&codeEligible(selection.epoch,selection.reason)?selection.code:null;
const invalidCode=()=>new BridgeError('pairing_code_invalid','配对码无效或已过期。回到发起配对的窗口重新发送消息，可以拿到新的配对码。');


export class PairSelections {
  constructor(private db:DatabaseSync,private store:Store){}
  private hostingView=(peer:Peer)=>hostingStatus(this.store,peer);
  setHostingView(view:(peer:Peer)=>ReturnType<typeof hostingStatus>):void{this.hostingView=view;}
  private save(s:Selection):void{
    statement(this.db,'INSERT INTO pair_selections(id,peer_id,call_key,code,status,expires_at,data) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,data=excluded.data').run(s.id,s.peerId,s.callKey,s.code,s.status,s.expiresAt,JSON.stringify(s));
  }
  private get(id:string):Selection{
    const row=statement(this.db,'SELECT data FROM pair_selections WHERE id=? AND '+legacySelectionRow).get(id);
    if(!row)throw new BridgeError('selection_expired','选择已失效，请重新发送消息获取候选。');
    return JSON.parse(row.data as string);
  }
  hostingApplied(id:string):boolean{return this.get(id).hostingApplied===true;}
  hostingResult(actor:Actor,id:string,result:unknown,applied=false):unknown{
    const selection=this.get(id),peer=this.store.resolve(actor);
    if(selection.reason==='hosting'&&selection.status==='committed'&&peer?.id===selection.peerId&&peer.sessionId===selection.sessionId&&this.store.bindings.current(peer.id)?.epoch===selection.epoch&&!selection.hostingApplied){selection.receipt=result;if(applied)selection.hostingApplied=true;this.save(selection);}
    return result;
  }
  private validate(s:Selection,actor:Actor):Peer{
    const peer=this.store.resolve(actor),epoch=peer&&this.store.bindings.current(peer.id)?.epoch;
    if(!peer||peer.id!==s.peerId||peer.sessionId!==s.sessionId||epoch!==s.epoch)throw new BridgeError('selection_expired','发起窗口的对话已改变，原选择失效。');
    if((s.status==='expired'||s.expiresAt<=Date.now())&&!lineage(s.reason)&&!(s.recoveryChoice&&s.receipt))throw new BridgeError('selection_expired','选择已过期，请重新发送消息。');
    if(s.status==='pending'&&!lineage(s.reason)&&this.store.cooperationFor(peer.id)?.id!==s.currentPairId)throw new BridgeError('selection_expired','当前搭档已经改变，请重新打开选择。');
    if(s.status==='pending'&&s.reason==='pair_lost'&&pairLoss(this.store,peer)?.id!==s.lossId)throw new BridgeError('selection_expired','配对解除记录已经改变，请重新选择。');
    return peer;
  }
  maintain():void{this.sweep();}
  pending(peerId:string,sessionId:string):boolean{return!!statement(this.db,"SELECT 1 FROM pair_selections WHERE peer_id=? AND status='pending' AND expires_at>? AND json_extract(data,'$.sessionId')=? AND "+legacySelectionRow+' LIMIT 1').get(peerId,Date.now(),sessionId);}
  hasDraft(peer:Peer,actor:Actor):boolean{
    const epoch=this.store.bindings.current(peer.id)?.epoch,callKey=JSON.stringify([peer.id,epoch??actor.sessionId,actor.callId]);
    return !!statement(this.db,"SELECT 1 FROM pair_selections WHERE call_key=? AND json_type(data,'$.draft')='object' AND "+legacySelectionRow).get(callKey);
  }
  committed(actor:Actor,id:string):boolean{const selection=this.get(id);this.validate(selection,actor);return selection.status==='committed';}
  lineageControl(actor:Actor,id:string,action?:string):boolean{
    const row=statement(this.db,`SELECT data FROM pair_selections WHERE id=? AND ${legacySelectionRow}
      AND ${recoverySelection}`).get(id);
    if(!row)return false;
    const selection=JSON.parse(row.data as string) as Selection;
    this.validate(selection,actor);
    if(action==='cancel'||selection.status==='cancelled')return true;
    const receipt=selection.receipt as {pair_id?:string}|undefined;
    return !!receipt&&(!selection.recoveryChoice||receipt.pair_id!==this.store.pairFor(selection.peerId)?.id);
  }
  private sweep():void{
    statement(this.db,"UPDATE pair_selections SET status='expired',data=json_set(data,'$.status','expired') WHERE status='pending' AND expires_at<=? AND "+legacySelectionRow).run(Date.now());

    statement(this.db,`DELETE FROM pair_selections WHERE expires_at<? AND ((NOT (${legacySelectionRow})
      AND (status NOT IN ('queued','blocked') OR (status='blocked' AND json_extract(data,'$.reasonCode') IN ('formation_origin_changed','stale_context'))))
      OR (${legacySelectionRow} AND status!='pending'
      AND NOT (${recoverySelection} AND COALESCE(json_type(data,'$.draft'),'')='object'
        AND EXISTS (SELECT 1 FROM window_bindings b WHERE b.peer_id=pair_selections.peer_id AND b.active=1
          AND json_extract(b.data,'$.sessionId')=json_extract(pair_selections.data,'$.sessionId')
          AND json_extract(b.data,'$.epoch')=json_extract(pair_selections.data,'$.epoch')))))
      AND NOT (NOT (${legacySelectionRow}) AND EXISTS (
        SELECT 1 FROM window_bindings b WHERE b.peer_id=pair_selections.peer_id AND b.active=1
          AND json_extract(b.data,'$.sessionId')=json_extract(pair_selections.data,'$.draft.actor.sessionId')
          AND json_extract(b.data,'$.epoch')=json_extract(pair_selections.data,'$.draft.actor.binding.epoch')))
      AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.key='implicitPartner:'||pair_selections.peer_id
        AND CASE WHEN json_valid(s.value) THEN COALESCE(json_extract(s.value,'$.creationPending'),1)<>0
          AND json_extract(s.value,'$.sessionId')=json_extract(pair_selections.data,'$.sessionId')
          AND COALESCE(json_type(pair_selections.data,'$.draft'),'')='object'
          AND (json_extract(s.value,'$.callId') IS NULL OR json_extract(s.value,'$.callId')=json_extract(pair_selections.data,'$.draft.actor.callId')) END)`).run(Date.now()-600000);
  }
  invalidate(peerId:string):void{statement(this.db,"UPDATE pair_selections SET status='expired',data=json_set(data,'$.status','expired') WHERE peer_id=? AND status='pending' AND "+legacySelectionRow).run(peerId);}
  rebind(from:string,to:string,continuation?:{sessionId:string;epoch?:string;cooperation?:{id:string;membershipId:string|null}}):void{
    for(const row of statement(this.db,'SELECT data FROM pair_selections WHERE peer_id=? AND '+legacySelectionRow).all(from)){
      const selection=JSON.parse(row.data as string) as Selection;selection.peerId=to;
      if(selection.draft)selection.draft.actor={...selection.draft.actor,memberId:to};
      if(continuation?.cooperation&&selection.reason==='lineage_unverified'&&!selection.lineagePairId&&selection.sessionId===continuation.sessionId&&
        selection.epoch===continuation.epoch){
        selection.lineagePairId=continuation.cooperation.id;
        selection.lineageMembershipId=continuation.cooperation.membershipId??undefined;
      }
      statement(this.db,'UPDATE pair_selections SET peer_id=?,data=? WHERE id=?').run(to,JSON.stringify(selection),selection.id);
    }
  }
  resumeHeld(peerId:string,send:(intent:SendIntent,selectionId:string)=>unknown):void{
    this.store.transaction(()=>{
      for(const row of statement(this.db,"SELECT data FROM pair_selections WHERE peer_id=? AND status IN ('pending','expired') AND "+legacySelectionRow+' ORDER BY rowid').all(peerId)){
        const selection=JSON.parse(row.data as string) as Selection;
        if(!selection.draft||!lineage(selection.reason)||selection.lineageRouteRejection)continue;

        const peer=this.store.getPeer(selection.peerId),binding=peer&&this.store.bindings.current(peer.id);
        if(!peer||peer.sessionId!==selection.sessionId||binding?.epoch!==selection.epoch||binding?.transitioning
          ||this.store.resolve(selection.draft.actor)?.id!==peer.id)continue;
        const cooperation=this.store.cooperationFor(peer.id);
        if(!cooperation||cooperation.id!==selection.lineagePairId||
          (cooperation.kind==='room'&&cooperation.membershipId!==selection.lineageMembershipId))continue;
        try{
          selection.receipt=this.store.transaction(()=>send(selection.draft!,selection.id));
        }catch(error){
          if(!(error instanceof BridgeError)||!['invalid_room_route','unknown_room_member','ambiguous_room_member','ambiguous_reply','unknown_reply',
            'required_responders_not_addressed','room_addressee_required','invalid_reply','reply_recipient_required',
            'legacy_reply_use_resolves','resolution_address_reference','reply_resolution_unavailable','reply_body_required'].includes(error.code))throw error;
          selection.lineageRouteRejection={code:error.code,message:error.message};this.save(selection);
          this.store.event('context.draft.route_rejected',{peerId:peer.id,selectionId:selection.id,code:error.code},[peer.id]);
          continue;
        }
        selection.status='committed';this.save(selection);
      }
    });
  }
  refresh(actor:Actor,id:string,config:BridgeConfig,verified?:ReadonlySet<string>):unknown{
    return this.store.transaction(()=>{
      const s=this.get(id),peer=this.validate(s,actor);
      if(s.status!=='pending')throw new BridgeError('selection_expired','原选择已经结束。');
      s.candidates=this.candidates(peer).filter(candidate=>(!verified||verified.has(candidate.member_id))&&
        (!(s.attachOnly||s.recoveryChoice)||this.liveAttachCandidate(candidate)));
      this.save(s);return this.view(actor,id,config);
    });
  }
  automaticDraft(actor:Actor,id:string,config:BridgeConfig):SendIntent|undefined{
    const selection=this.get(id),peer=this.validate(selection,actor);
    return this.liveAutomaticDraft(selection,peer,config);
  }
  private liveAutomaticDraft(selection:Selection,peer:Peer,config:BridgeConfig):SendIntent|undefined{
    if(config.implicit==='never'||selection.status!=='pending'||!selection.draft||selection.currentPairId||selection.recoveryChoice||selection.reason&&!['bootstrap_required','launch_precondition'].includes(selection.reason)||pairLoss(this.store,peer))return;
    return selection.draft;
  }
  retryLaunchDraft(peer:Peer,actor:Actor,draft:SendIntent,config:BridgeConfig):unknown{
    const epoch=this.store.bindings.current(peer.id)?.epoch,callKey=JSON.stringify([peer.id,epoch??actor.sessionId,actor.callId]);
    const row=statement(this.db,"SELECT data FROM pair_selections WHERE call_key=? AND status='pending' AND expires_at>? AND "+legacySelectionRow).get(callKey,Date.now());
    if(!row)return;
    const selection=JSON.parse(row.data as string) as Selection;
    if(selection.reason!=='launch_precondition'||!selection.draft)return;
    if(selection.draft.message!==draft.message||selection.draft.in_reply_to!==draft.in_reply_to)
      throw new BridgeError('idempotency_conflict','同一次发送不能修改待选消息。');
    return this.view(actor,selection.id,config);
  }
  replayLineageDraft(peer:Peer,input:SendIntent,config:BridgeConfig,requestKey:()=>string):unknown{
    const epoch=this.store.bindings.current(peer.id)?.epoch;
    const row=statement(this.db,"SELECT data FROM pair_selections WHERE peer_id=? AND json_extract(data,'$.sessionId')=? AND COALESCE(json_extract(data,'$.epoch'),'')=? AND json_extract(data,'$.draft.actor.callId')=? AND "+recoverySelection+" AND "+legacySelectionRow)
      .get(peer.id,peer.sessionId!,epoch??'',input.actor.callId);
    if(!row)return;
    const selection=JSON.parse(row.data as string) as Selection;
    if(!selection.draft)return;
    if(selection.draft.roomRequestKey?selection.draft.roomRequestKey!==requestKey():
      selection.draft.message!==input.message||selection.draft.in_reply_to!==input.in_reply_to)
      throw new BridgeError('idempotency_conflict','同一次发送不能修改待选消息。');
    if(selection.receipt)return selection.receipt;
    if(selection.lineageRouteRejection)throw new BridgeError(selection.lineageRouteRejection.code,selection.lineageRouteRejection.message);
    if(this.store.cooperationFor(peer.id))
      throw new BridgeError('selection_expired','选择已过期，请重新发送消息。');
    return this.view(input.actor,selection.id,config);
  }
  private provisional(selection:Selection):Peer|undefined{
    if(selection.recoveryChoice)return;
    const intent=implicitPartner(this.store,selection.peerId);
    if(!intent||intent.sessionId!==selection.sessionId||intent.callId&&selection.draft&&intent.callId!==selection.draft.actor.callId)return;
    const target=this.store.getPeer(intent.peerId);return target?.owner==='nxbridge'&&!this.store.cooperationFor(target.id)?target:undefined;
  }
  provisionalPartner(actor:Actor,id:string):Peer|undefined{const selection=this.get(id);this.validate(selection,actor);return this.provisional(selection);}
  submittedPartner(actor:Actor,id:string,config:BridgeConfig):{target:Peer;draftCreatedAt:number}|undefined{
    const selection=this.get(id),peer=this.validate(selection,actor),draft=this.liveAutomaticDraft(selection,peer,config);
    if(!draft)return;
    const target=this.provisional(selection),reservation=implicitPartner(this.store,selection.peerId);
    if(target&&reservation?.creationPending===true&&reservation.callId===draft.actor.callId)
      return{target,draftCreatedAt:selection.createdAt};
  }
  commitAutomatic(actor:Actor,id:string,config:BridgeConfig,send:(intent:SendIntent)=>{message_id:string}):{message_id:string}{
    return this.store.transaction(()=>{
      const selection=this.get(id),draft=this.liveAutomaticDraft(selection,this.validate(selection,actor),config);
      if(!draft)throw new BridgeError('selection_expired','原发送草稿已结束，未自动提交。');

      const receipt=send(draft);selection.status='committed';selection.receipt={...receipt,status:'paired',persisted:true};this.save(selection);return receipt;
    });
  }
  automaticReceipt(actor:Actor,id:string,receipt:unknown):unknown{
    return this.store.transaction(()=>{
      const selection=this.get(id);this.validate(selection,actor);
      const messageId=(receipt as {message_id?:string})?.message_id;
      if(!messageId||!selection.draft)return receipt;
      const message=this.store.message(messageId);
      if(message.from!==selection.peerId||message.callId!==selection.draft.actor.sessionId+':'+selection.draft.actor.callId)throw new BridgeError('selection_expired','自动配对回执不属于原发送草稿。');
      selection.status='committed';selection.receipt=receipt;this.save(selection);return receipt;
    });
  }
  archivedPartnerInventory(peer:Peer,waiting?:Set<Promise<void>>):Map<string,{state:'resumable'|'unverified';at:number}>{
    const previous=new Map<string,{state:'resumable'|'unverified';at:number}>();
    for(const pair of this.store.pairHistory(peer.id)){
      if(!pair.archived)continue;
      const target=this.store.getPeer(partnerOf(pair,peer.id));
      if(!target||previous.has(target.id))continue;
      const state=ownedPartnerRestoreState(this.store,target,undefined,false,waiting,undefined,'pair');
      if(state==='resumable'||state==='unverified')previous.set(target.id,{state,at:pair.createdAt});
    }
    return previous;
  }

  candidates(peer:Peer,waiting?:Set<Promise<void>>):PairCandidate[]{
    const provisional=this.store.setting<{peerId:string;sessionId:string}>('implicitPartner:'+peer.id);
    const loss=pairLossView(this.store,peer,undefined,false,waiting),former=loss?this.store.getPeer(loss.partner_id):undefined;
    const availableFormer=former&&former.enabled!==false&&['root','fork'].includes(former.kind)&&former.sessionId===loss!.partner_session_id
      &&(former.owner==='user'?!this.store.bindings.current(former.id)?.transitioning:restorableOwnedPartner(this.store,former,partnerConfigHome(this.store,former,loss!.partner_config_home),false,waiting));
    const peers=this.store.candidates(otherHost(peer.host),peer.cwd).filter(candidate=>(provisional?.sessionId!==peer.sessionId||candidate.id!==provisional.peerId)&&!(loss&&candidate.id===loss.partner_id&&(!availableFormer||loss.reason==='session_deleted'&&loss.restore_state==='gone')));

    const conflicts=this.store.faults.map('managed_conflict_scan',this.store.peers(),old=>old.id,old=>{
      const conflict=this.store.setting<{memberId:string;pairId:string}>('managedSessionConflict:'+old.id),pair=this.store.pairFor(old.id);
      return conflict&&pair?.id===conflict.pairId?{old,conflict,pair,
        blocked:windowRecoveryBlocked(this.store,old.id)||windowRecoveryBlocked(this.store,conflict.memberId)}:undefined;
    }).filter(value=>!!value);
    const continuations=new Map<string,string>(),blocked=new Set<string>();
    for(const {old,conflict,pair,blocked:held} of conflicts){
      const partner=partnerOf(pair,old.id);
      const target=conflict.memberId===peer.id?partner:partner===peer.id?conflict.memberId:undefined;
      if(!target)continue;
      if(held){blocked.add(target);continue;}
      continuations.set(target,old.id);
      if(target===partner){const other=this.store.getPeer(partner);if(other&&!peers.some(value=>value.id===partner))peers.unshift(other);}
    }

    const pending=this.store.setting<Record<string,{heldBy?:{peerId:string;membership:{id:string}}}>>('windowRecoveryPending');
    for(const [id,{heldBy}] of Object.entries(pending??{})){
      if(!heldBy)continue;
      const pair=this.store.pairFor(heldBy.peerId);
      if(pair?.id!==heldBy.membership.id||!windowRecoveryBlocked(this.store,heldBy.peerId))continue;
      const partner=partnerOf(pair,heldBy.peerId);
      if(peer.id===partner)blocked.add(id);
      if(peer.id===id)blocked.add(partner);
    }
    const previous=new Map<string,number>();
    for(const [id,{state,at}] of this.archivedPartnerInventory(peer,waiting)){
      if(state!=='resumable')continue;
      previous.set(id,at);if(!peers.some(value=>value.id===id))peers.push(this.store.peer(id));
    }
    if(former&&availableFormer&&!(loss?.reason==='session_deleted'&&loss.restore_state==='gone')&&!this.store.cooperationFor(former.id)&&!peers.some(p=>p.id===former.id))peers.unshift(former);

    return this.present(peers.filter(target=>!blocked.has(target.id)),peer,previous,loss,target=>continuations.get(target.id));
  }
  private present(peers:Peer[],peer?:Peer,previous=new Map<string,number>(),loss?:PairLoss&{restore_state:PairCandidate['restore_state']},continuation?:(target:Peer)=>string|undefined):PairCandidate[]{
    const candidates=peers.map(p=>{
      const binding=this.store.bindings.current(p.id),endpoint=this.store.endpoint(p.id),native=binding??endpoint?.native;
      let opened:number|null=null;
      if(process.platform==='win32'&&native?.procStart&&/^\d{17,19}$/.test(native.procStart))opened=Number(BigInt(native.procStart)/10000n-11644473600000n);
      const value:PairCandidate={key:randomUUID(),member_id:p.id,host:p.host,session_id:p.sessionId,name:p.name,cwd:p.cwd,kind:p.kind,owner:p.owner,state:p.state,observed_at:binding?.observedAt??p.updatedAt,activity_at:p.activityAt??previous.get(p.id)??null,pid:native?.pid??endpoint?.pid??null,generation:native?.procStart??endpoint?.procStart??null,process_kind:binding?'window':endpoint?.mode==='app-server'?'runtime':'unknown',opened_at:opened,binding_epoch:binding?.epoch??null,endpoint_epoch:endpoint?.epoch??null,...(p.model?{model:p.model}:{}),...(endpoint?.daemon?{delivery_mode:'daemon-pull' as const}:{}),...(loss?.partner_id===p.id?{former_partner:true,restore_state:loss.restore_state}:previous.has(p.id)?{former_partner:true,restore_state:'resumable'}:{})};
      if(peer&&peer.host!==p.host){
        const claude=peer.host==='claude'?peer:p,codex=peer.host==='codex'?peer:p;
        const permission=permissionGuidance(codex,claude,claude===p?endpoint:this.store.endpoint(claude.id));
        if(permission)value.permission_guidance=permission;
      }
      value.permission_facts=permissionFacts(p,endpoint);
      const original=continuation?.(p);if(original)value.continuation_of=original;
      return value;
    }).sort((a,b)=>Number(!!b.former_partner)-Number(!!a.former_partner)||(b.activity_at??-1)-(a.activity_at??-1));
    const labels=new Map<string,number>();for(const value of candidates){const label=candidateLabel(value);labels.set(label,(labels.get(label)??0)+1);}
    return candidates.map(value=>{
      const permission=value.permission_guidance;
      return{...value,label:candidateLabel(value,labels.get(candidateLabel(value))!>1),description:(value.continuation_of?'接续同一会话的原配对与消息记录 · ':'')+(value.owner==='user'?'你开的窗口':'nxbridge 后台')+' · '+value.cwd+' · '+candidateDescription(value)+(value.delivery_mode?' · '+daemonCandidateNotice(value.state):'')+(permission?' · '+(permission.state==='class_mismatch'?'两端权限类别不同，Claude 可能需要逐条审核入站':permission.state==='sender_unknown'?'发送方权限类别待核验，Claude 可能暂扣入站':permission.state==='held'?'Claude 当前暂扣所有入站消息':'Claude 当前拒收所有入站消息'):'')};
    });
  }
  private pairRoots(){
    return this.store.peers().filter(peer=>legacyPartnerHost(peer.host)&&['root','fork'].includes(peer.kind));
  }
  inventory():PairCandidate[]{
    const scopes=new Set<string>(),all=new Map<string,Peer>();
    for(const peer of this.pairRoots()){
      const scope=JSON.stringify([peer.host,peer.cwd]);if(scopes.has(scope))continue;scopes.add(scope);
      for(const candidate of this.store.candidates(peer.host,peer.cwd))all.set(candidate.id,candidate);
    }
    return this.present([...all.values()]);
  }
  async verifyCandidateHistories(peer:Peer):Promise<void>{
    const waiting=new Set<Promise<void>>();
    this.candidates(peer,waiting);
    await Promise.all(waiting);
  }
  async previousPartners():Promise<PairCandidate[]>{
    refreshRestoreObservations(this.store);
    const collect=(waiting?:Set<Promise<void>>)=>{
      const all=new Map<string,PairCandidate>();
      for(const peer of this.pairRoots())for(const candidate of this.candidates(peer,waiting))if(candidate.former_partner&&candidate.owner==='nxbridge'&&candidate.restore_state==='resumable')all.set(candidate.member_id,candidate);
      return all;
    };
    const waiting=new Set<Promise<void>>();
    let all=collect(waiting);
    if(waiting.size){await Promise.all(waiting);all=collect();}
    return[...all.values()].sort((a,b)=>(b.activity_at??-1)-(a.activity_at??-1));
  }
  private codeSelection(code:string,expectedId?:string){
    this.sweep();const row=statement(this.db,"SELECT data FROM pair_selections WHERE code=? AND status='pending' AND "+legacySelectionRow).get(code);
    if(!row)throw invalidCode();
    const selection=JSON.parse(row.data as string) as Selection;
    if(publicCode(selection)!==code||selection.expiresAt<=Date.now()||expectedId!==undefined&&selection.id!==expectedId)throw invalidCode();
    const peer=this.store.getPeer(selection.peerId),binding=peer&&this.store.bindings.current(peer.id);
    if(!peer||!['root','fork'].includes(peer.kind)||peer.state==='offline'||!binding||binding.epoch!==selection.epoch||binding.transitioning||binding.sessionId!==selection.sessionId||peer.sessionId!==selection.sessionId||this.store.cooperationFor(peer.id)?.id!==selection.currentPairId)throw new BridgeError('requester_changed','发起配对的窗口或当前搭档已经改变。');
    requireMemberEnabled(this.store,peer);
    return{selection,peer,binding};
  }
  codeRequester(code:string){
    const {selection,peer,binding}=this.codeSelection(code);
    return{selectionId:selection.id,peer,binding,manual:!selection.draft};
  }
  private allocateCode():string{
    const used=new Set(statement(this.db,"SELECT code FROM pair_selections WHERE status='pending' AND length(code)=4").all().map(row=>row.code)),start=randomInt(10000);
    for(let i=0;i<10000;i++){
      const candidate=String((start+i)%10000).padStart(4,'0');
      if(!used.has(candidate))return candidate;
    }
    throw new BridgeError('selection_unavailable','有效配对码已满，请稍后重试。');
  }
  create(peer:Peer,actor:Actor,config:BridgeConfig,draft?:SendIntent,reason?:Selection['reason'],proofDeadline?:number,lineagePairId?:string,lineageMembershipId?:string,recoveryChoice?:string):unknown{
    return this.store.transaction(()=>{
      this.sweep();
      if(draft)validateMessageText(draft.message,!!draft.image_refs?.length);
      const epoch=this.store.bindings.current(peer.id)?.epoch,callKey=JSON.stringify([peer.id,epoch??actor.sessionId,actor.callId]);
      const previous=statement(this.db,'SELECT data FROM pair_selections WHERE call_key=?').get(callKey);
      if(previous){
        const s=JSON.parse(previous.data as string) as Selection;
        if(s.draft?.message!==draft?.message||s.draft?.in_reply_to!==draft?.in_reply_to||
          (lineage(reason)&&JSON.stringify(s.draft?.image_refs??[])!==JSON.stringify(draft?.image_refs??[])))
          throw new BridgeError('idempotency_conflict','同一次发送不能修改待选消息。');
        if(draft&&s.draft&&lineage(reason)&&!lineage(s.reason)&&!s.recoveryChoice&&s.status==='pending'){
          s.reason=reason;s.proofDeadline=proofDeadline;s.lineagePairId=lineagePairId;s.lineageMembershipId=lineageMembershipId;this.save(s);
        }
        return this.view(actor,s.id,config);
      }
      if(!recoveryChoice&&!lineage(reason))statement(this.db,"UPDATE pair_selections SET status='cancelled',data=json_set(data,'$.status','cancelled') WHERE peer_id=? AND status='pending' AND NOT "+recoverySelection+" AND "+legacySelectionRow).run(peer.id);
      const id=randomUUID(),code=!recoveryChoice&&codeEligible(epoch,reason)?this.allocateCode():id;
      const current=!draft&&(!reason||reason==='hosting')?this.store.pairFor(peer.id):undefined,now=Date.now();
      const s:Selection={id,peerId:peer.id,callKey,sessionId:actor.sessionId,epoch,code,createdAt:now,expiresAt:now+600000,status:'pending',
        candidates:this.candidates(peer),currentPairId:current?.id,draft};
      if(recoveryChoice){
        s.recoveryChoice=recoveryChoice;
        s.candidates=s.candidates.filter(candidate=>this.liveAttachCandidate(candidate));
      }else Object.assign(s,{reason,proofDeadline,lineagePairId,lineageMembershipId,lossId:pairLossView(this.store,peer)?.id});
      if(reason==='hosting'&&current){const target=this.store.peer(current.codex),hosting=this.hostingView(target);s.hostingTarget={memberId:target.id,sessionId:target.sessionId,home:hosting?.config_home,cwd:target.cwd};}
      this.save(s);return this.view(actor,s.id,config);
    });
  }
  hosting(peer:Peer,actor:Actor,config:BridgeConfig,messageId?:string):unknown{
    return this.store.transaction(()=>{
      const view=this.create(peer,actor,config,undefined,'hosting') as {selection_id?:string};if(!view.selection_id)return view;const s=this.get(view.selection_id),pair=this.store.pairFor(peer.id);
      if(!pair||peer.host!=='claude')throw new BridgeError('selection_expired','后台托管选择只适用于当前 Codex 搭档。');
      const target=this.store.peer(pair.codex),hosting=this.hostingView(target);
      if(!s.hostingTarget)s.hostingTarget={memberId:target.id,sessionId:target.sessionId,home:hosting?.config_home,cwd:target.cwd};if(messageId&&!s.messageId)s.messageId=messageId;this.save(s);
      return this.view(actor,s.id,config);
    });
  }
  launchBlocked(peer:Peer,actor:Actor,config:BridgeConfig,draft:SendIntent,error:unknown):unknown{
    const value=this.create(peer,actor,config,draft,'launch_precondition') as {selection_id:string},selection=this.get(value.selection_id);
    selection.reason='launch_precondition';selection.candidates=this.candidates(peer);selection.launchPrecondition={code:(error as BridgeError).code??'launch_pending',message:describeError(error)};this.save(selection);
    return this.view(actor,selection.id,config);
  }
  view(actor:Actor,id:string,config:BridgeConfig):unknown{
    const s=this.get(id),peer=this.validate(s,actor);
    if(s.receipt)return s.receipt;
    if(s.reason==='launch_precondition'){
      const work=implicitPartnerWork(this.store,peer.id),held=work&&(work.awaitingIdentity||work.retiring)?implicitPartnerPending():undefined;
      const launchPrecondition=held?{code:held.code,message:held.message}:s.launchPrecondition;
      return{status:s.candidates.length?'selection_required':'launch_precondition',reason:'launch_precondition',selection_id:s.id,
        expires_at:s.expiresAt,host:otherHost(actor.host),candidates:s.candidates,
        allowed_actions:held||config.implicit==='never'?['choose','cancel']:['choose','create','cancel'],launch_precondition:launchPrecondition,
        message:held?held.message:(launchPrecondition?.message??'原生启动前置条件尚未满足。')+' 原发送草稿已保留；完成前置条件后可重试原操作，或选择已有窗口。'};
    }
    if(s.reason==='hosting'){
      const pair=this.store.pairFor(s.peerId),target=pair?this.store.peer(pair.codex):undefined;
      if(!target||target.id!==s.hostingTarget?.memberId||target.sessionId!==s.hostingTarget.sessionId)throw new BridgeError('selection_expired','原会话已改变，请重新打开托管选择。');
      return{status:'selection_required',reason:'hosting',selection_id:s.id,current_pair_id:pair!.id,...(s.messageId?{message_id:s.messageId}:{}),hosting:this.hostingView(target),allowed_actions:config.implicit==='never'?['adopt','wait','unpair','cancel']:['adopt','wait','create','unpair','cancel'],expires_at:s.expiresAt,candidates:[],message:'message saved; user chooses background hosting of the original session, waiting for its window, a new partner, or unpair. Never choose for user; no old message replay.'};
    }
    if(s.currentPairId){
      const pair=this.store.pairById(s.currentPairId)!,partner=this.store.peer(partnerOf(pair,s.peerId));
      return{status:'selection_required',mode:'change',current_pair_id:pair.id,current_partner:{member_id:partner.id,host:partner.host,name:partner.name,owner:partner.owner,state:partner.state,session_id:partner.sessionId},selection_id:s.id,pairing_code:publicCode(s),expires_at:s.expiresAt,host:otherHost(actor.host),candidates:s.candidates,allowed_actions:config.implicit==='never'?['choose','unpair','cancel']:['choose','create','unpair','cancel'],message:'open native partner selection; current pairing stays until user chooses. cancel keeps it; unpair ends it; choose/create replaces it. Never choose for user; do not replay old msgs.'};
    }
    if(s.reason==='pair_lost'){
      const loss=pairLossView(this.store,this.store.peer(s.peerId),config);
      if(!loss||loss.id!==s.lossId)throw new BridgeError('selection_expired','配对解除记录已经改变，请重新选择。');
      return{status:'selection_required',reason:'pair_lost',pair_lost:loss,selection_id:s.id,expires_at:s.expiresAt,candidates:s.candidates,allowed_actions:config.implicit==='never'?['choose','cancel']:['choose','create','cancel'],message:loss.reason==='session_deleted'&&loss.restore_state==='gone'?'former pair ended: partner session history missing, unavailable while missing; user may explicitly choose another partner'+(config.implicit==='never'?'':', create a new one')+', or cancel. Never choose for user.':'former pair ended ('+loss.reason+'); no new partner started; user may restore same session with '+loss.restore_command+', explicitly choose a new partner, or cancel. Never choose for user.'};
    }
    if(s.reason==='lineage_unverified'&&Date.now()<(s.proofDeadline??0))return{status:'lineage_held',selection_id:s.id,persisted:true,allowed_actions:['cancel'],proof_deadline:s.proofDeadline,user_text:LINEAGE_DRAFT_HELD,message:'held: this window has an earlier partner whose state cant be verified yet; nxbridge retries, msg kept; still unverified -> user picks via nxbridge pair'};
    if(lineage(s.reason))return{status:'selection_required',reason:s.reason,selection_id:s.id,expires_at:s.expiresAt,candidates:s.candidates,allowed_actions:['cancel'],message:s.reason==='lineage_choice'?'nothing sent: this conversation still runs in another window paired with your earlier partner (or several match); no new partner started. tell user to pick via nxbridge pair, or close the other window':'这个窗口之前的搭档状态无法确认，请用 nxbridge pair 选择要配对的窗口。'};
    const code=publicCode(s);
    if(s.attachOnly)return{status:'selection_required',selection_id:s.id,pairing_code:code,expires_at:s.expiresAt,host:otherHost(actor.host),
      candidates:s.candidates,allowed_actions:['choose','cancel'],message:'nothing sent: existing unpaired '+otherHost(actor.host)+' window(s) require user confirmation, even a single candidate; show label + description including delivery limits; user may choose an existing window, create a background partner if offered, or cancel; commit only user\'s explicit choice via select_partner (selection_id + key)'+(code?' or user types `nxbridge pair '+code+'` in target window':'')+'. never choose yourself'};
    return{status:s.status==='cancelled'?'selection_declined':s.reason??'selection_required',selection_id:s.id,pairing_code:code,expires_at:s.expiresAt,host:otherHost(actor.host),candidates:s.candidates,allowed_actions:config.implicit==='never'?['choose','cancel']:['choose','create','cancel'],message:s.reason==='bootstrap_required'?'nothing sent/started; original draft kept: AI may attempt `nxbridge bootstrap` once; it verifies independent launch before handover. If refused, tell user in the originating window to run it in ordinary PowerShell outside Claude/Codex. After success, retry select_partner with this same saved selection_id + action=create only if create was already authorized; keep the draft, do not resend. Otherwise show native selection for the user to choose; never choose for user.':'nothing sent: existing unpaired '+otherHost(actor.host)+' window(s) require user confirmation, even a single candidate; show label + description including delivery limits; user may choose an existing window, create a background partner if offered, or cancel; commit only user\'s explicit choice via select_partner (selection_id + key)'+(code?' or user types `nxbridge pair '+code+'` in target window':'')+'. never choose yourself'};
  }
  private liveAttachCandidate(candidate:PairCandidate):boolean{
    return candidate.owner==='user'&&!candidate.former_partner&&!candidate.continuation_of&&!!candidate.binding_epoch&&!!candidate.endpoint_epoch;
  }
  manualAttachment(actor:Actor,id:string):boolean{
    const selection=this.get(id);
    this.validate(selection,actor);
    return !selection.draft;
  }
  recoveryChoice(actor:Actor,id:string):string|undefined{
    const selection=this.get(id);this.validate(selection,actor);
    return selection.recoveryChoice;
  }
  inspectForAttach(peer:Peer,actor:Actor,config:BridgeConfig):unknown{
    return this.store.transaction(()=>{
      const view=this.create(peer,actor,config) as {selection_id:string};
      const selection=this.get(view.selection_id);
      if(!selection.receipt){
        selection.attachOnly=true;selection.candidates=selection.candidates.filter(candidate=>this.liveAttachCandidate(candidate));
        this.save(selection);
      }
      return this.view(actor,selection.id,config);
    });
  }
  commit(actor:Actor,choice:SelectionChoice,config:BridgeConfig,send:(intent:SendIntent)=>unknown,admitContinuation?:(members:Peer[])=>void,admitRecoveryChoice?:(members:Peer[])=>void):unknown{
    return this.store.transaction(()=>{
      const s=this.get(choice.selection_id),peer=this.validate(s,actor);
      if(s.receipt){
        if(s.reason==='hosting'&&!s.hostingApplied&&(s.receipt as {hosting_action?:unknown}).hosting_action)this.hostingMember(s);
        return s.receipt;
      }
      const action=choice.action??'choose';
      if(s.status!=='pending'&&!(lineage(s.reason)&&s.status==='expired'&&action==='cancel'))throw new BridgeError('selection_declined','用户已取消选择，消息未发送。');
      if(action==='adopt'||action==='wait'){
        if(s.reason!=='hosting'||!s.currentPairId||!s.hostingTarget)throw new BridgeError('invalid_action','此选择不支持后台托管操作。');
        const hosting=this.hostingMember(s);
        s.status='committed';s.receipt={status:'paired',pair_id:s.currentPairId,message_id:s.messageId,hosting_action:action,hosting};this.save(s);return s.receipt;
      }
      if(s.reason==='hosting'&&action==='choose')throw new BridgeError('invalid_action','请选择继续后台托管、等待窗口、新搭档或解除配对。');
      if(action==='cancel'){s.status='cancelled';s.receipt=s.reason==='hosting'&&s.messageId?{status:'held',message_id:s.messageId,persisted:true,delivery_state:this.store.message(s.messageId).state,read_confirmed:false,hosting:s.hostingTarget?this.hostingView(this.store.peer(s.hostingTarget.memberId)):undefined,message:'saved; waiting for original session; do not resend'}:{status:'selection_declined',...(s.currentPairId?{pair_unchanged:true}:{}),message:s.currentPairId?'current pairing unchanged; user cancelled selection':'nothing sent: user declined partner selection; dont resend unless user asks'};this.save(s);return s.receipt;}
      if(action==='unpair'){
        if(!s.currentPairId)throw new BridgeError('selection_expired','当前没有可解除的配对。');
        const pair=this.store.pairFor(peer.id)!,changes=settleChangedPair(this.store,pair,peer.id);this.store.unpair(pair.id);
        s.status='committed';s.receipt={status:'unpaired',pair_id:pair.id,...changes,message:'pair ended by user; no new partner started; old msgs not replayed'};this.save(s);return s.receipt;
      }
      if(s.reason==='lineage_unverified'&&Date.now()<(s.proofDeadline??0))throw new BridgeError('lineage_unverified',LINEAGE_DRAFT_HELD);
      if(lineage(s.reason))throw new BridgeError('lineage_choice','这个窗口之前的搭档状态无法确认，请用 nxbridge pair 选择要配对的窗口。');
      if(s.recoveryChoice&&!admitRecoveryChoice)throw new BridgeError('selection_expired','需要重新核验续接选择。');
      if(s.attachOnly&&action!=='choose')throw new BridgeError('lineage_choice','这个窗口之前的搭档状态无法确认，请用 nxbridge pair 选择要配对的窗口。');
      if(this.store.cooperationFor(peer.id)&&!s.currentPairId)throw new BridgeError('selection_expired','当前窗口已有搭档，原选择失效。');
      let target:Peer;
      if(action==='create'){
        if(config.implicit==='never')throw new BridgeError('partner_missing','隐式创建已关闭。');
        if(formationLaunchPending(this.store,peer.id,otherHost(peer.host)))throw implicitPartnerPending();
        const provisional=this.provisional(s);
        const pending=implicitPartnerWork(this.store,peer.id),custom=choice.model!==undefined||choice.effort!==undefined||choice.serviceTier!==undefined;

        const handoff=pending&&provisional?.id===pending.reservation.peerId&&!custom&&deletedReplacementFor(this.store,peer.id,pending.reservation);
        if(pending&&(pending.retiring||pending.awaitingIdentity&&!handoff))throw implicitPartnerPending();

        target=provisional&&!custom?provisional:this.store.placeholder(otherHost(peer.host),peer.cwd);
      }else{
        const candidate=s.candidates.find(c=>c.key===choice.key);
        if(!candidate)throw new BridgeError('selection_expired','候选标识无效。');
        if(candidate.continuation_of){
          const old=this.store.getPeer(candidate.continuation_of);
          if(!old)throw new BridgeError('selection_expired','原会话已移除，请重新选择。');
          const key='managedSessionConflict:'+old.id,conflict=this.store.setting<{memberId:string;sessionId:string;pairId:string;input:import('../../types.js').RegisterInput;detached:boolean}>(key),pair=this.store.pairFor(old.id),fresh=this.candidates(peer).find(value=>value.member_id===candidate.member_id);
          const continuation=conflict&&this.store.getPeer(conflict.memberId),partner=pair&&this.store.getPeer(partnerOf(pair,old.id));
          if(!conflict?.detached||!pair||pair.id!==conflict.pairId||!partner||!continuation||fresh?.continuation_of!==old.id||
            !(peer.id===continuation.id&&candidate.member_id===partner.id||peer.id===partner.id&&candidate.member_id===continuation.id)||
            fresh.binding_epoch!==candidate.binding_epoch||fresh.endpoint_epoch!==candidate.endpoint_epoch||fresh.pid!==candidate.pid||fresh.generation!==candidate.generation||
            old.sessionId!==conflict.sessionId||continuation.sessionId!==old.sessionId||this.store.cooperationFor(continuation.id))throw new BridgeError('selection_expired','原会话或恢复窗口已改变，请重新选择。');
          admitContinuation?.([peer,this.store.peer(candidate.member_id)]);
          const original=this.store.endpoints(old.id).filter(ep=>ep.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0];this.store.deactivate(old.id);const binding=this.store.bindings.current(old.id);if(binding)this.store.bindings.save({...binding,active:false});this.store.updatePeer(old.id,{owner:'user',state:'offline'});
          const adopted=this.store.adopt(old.id,conflict.input,conflict.memberId);this.store.setSetting(key,null);if(old.owner==='nxbridge'||hostingRecord(this.store,old)?.background)recordManagedAdoption(this.store,adopted,conflict.input,original);else if(hostingRecord(this.store,adopted))writeHosting(this.store,adopted,{phase:undefined,reason:undefined,verified:true});
          const incident=this.store.setting<Record<string,unknown>>('managedRecovery:'+old.id);if(incident)this.store.setSetting('managedRecovery:'+old.id,{...incident,state:'closed'});
          if(peer.id===conflict.memberId){s.peerId=adopted.id;if(s.draft)s.draft.actor={...s.draft.actor,memberId:adopted.id};}
          const result=s.draft?send(s.draft):{},saved=(result as {message_id?:string}).message_id;
          s.status='committed';s.receipt={...(result as object),...(saved?{persisted:true}:{}),status:'paired',pair_id:pair.id,partner_name:this.store.peer(partnerOf(pair,s.peerId)).name,continued_same_session:true,message:'same session + original pair continued; held msgs kept; unknown msgs not replayed'};this.save(s);this.store.event('context.managed.selected',{peerId:old.id,pairId:pair.id});return s.receipt;
        }
        const loss=candidate.former_partner&&s.lossId?pairLossView(this.store,peer,config,true):undefined;
        if(loss?.partner_id===candidate.member_id&&(loss.id!==s.lossId||loss.restore_state==='gone'))throw new BridgeError('pair_restore_unavailable','原搭档会话已不存在或配对记录已改变，未创建新会话。');
        const current=candidate.former_partner?this.store.getPeer(candidate.member_id):this.store.candidates(otherHost(peer.host),peer.cwd).find(p=>p.id===candidate.member_id&&p.sessionId===candidate.session_id);
        if(!current||current.sessionId!==candidate.session_id)throw new BridgeError('selection_expired','候选窗口已经改变，请重新选择。');
        if(candidate.former_partner&&current.owner==='nxbridge'&&!restorableOwnedPartner(this.store,current,partnerConfigHome(this.store,current,loss?.partner_id===current.id?loss.partner_config_home:undefined),true))throw new BridgeError('pair_restore_unavailable','无法核验原会话历史，未新建搭档。请确认原配置目录和会话文件。');
        const fresh=this.candidates(peer).find(c=>c.member_id===current.id);
        if(!fresh||s.recoveryChoice&&!this.liveAttachCandidate(fresh)||fresh.binding_epoch!==candidate.binding_epoch||fresh.endpoint_epoch!==candidate.endpoint_epoch||fresh.pid!==candidate.pid||fresh.generation!==candidate.generation)throw new BridgeError('selection_expired','候选窗口或对话代次已经改变，请重新选择。');
        target=current;
      }
      if(s.recoveryChoice)admitRecoveryChoice!([peer,...(action==='create'?[]:[target])]);
      return this.complete(s,peer,target,send,'user choice');
    });
  }
  private hostingMember(selection:Selection){
    const pair=this.store.pairFor(selection.peerId),snapshot=selection.hostingTarget,target=pair&&this.store.getPeer(pair.codex),hosting=target?this.hostingView(target):undefined;
    if(!snapshot||!target||pair?.id!==selection.currentPairId||target.id!==snapshot.memberId||target.sessionId!==snapshot.sessionId||target.cwd!==snapshot.cwd||hosting?.config_home!==snapshot.home)throw new BridgeError('selection_expired','原配对、会话或配置目录已改变。');
    return hosting;
  }
  private complete(s:Selection,peer:Peer,target:Peer,send:(intent:SendIntent)=>unknown,source:string):unknown{
    const loss=pairLossView(this.store,peer),former=loss?.id===s.lossId&&loss?.partner_id===target.id;
    const old=s.currentPairId?this.store.pairFor(peer.id):undefined,changes=old?settleChangedPair(this.store,old,peer.id):undefined;
    const pair=former?this.store.restorePair(loss!.pair_id):this.store.pair(peer.host==='claude'?peer.id:target.id,peer.host==='codex'?peer.id:target.id,!!old);
    if(s.recoveryChoice)this.store.setSetting(explicitPairChoiceKey(pair.id),true);
    const reservation=implicitPartner(this.store,peer.id);
    if(target.sessionId&&reservation?.peerId===target.id&&reservation.sessionId===peer.sessionId)clearImplicitPartner(this.store,peer.id,reservation);
    authorizeDaemonWake(this.store,pair,source==='code in target window'?'code':'selection');
    const result=s.draft?send(s.draft):{};
    const endpoint=this.store.endpoint(target.id),pending=this.store.pendingCount(target.id);
    const guidance={...daemonDelivery(target,endpoint,pending,this.store.bindings.current(target.id)?.transitioning),...nativeDeliveryWait(target,endpoint,pending)};
    const permission=permissionGuidance(this.store.peer(pair.codex),this.store.peer(pair.claude),this.store.endpoint(pair.claude));
    s.status='committed';s.receipt={...(result as object),...(s.draft?{persisted:true,delivery_state:'accepted',read_confirmed:false}:{}),...guidance,...(permission?{permission_guidance:permission}:{}),...changes,status:'paired',selection_id:s.id,pair_id:pair.id,partner_name:target.name,...(target.owner==='nxbridge'&&s.candidates.some(candidate=>candidate.member_id===target.id&&candidate.former_partner)?{restored_previous_partner:true}:{}),message:'paired w/ '+target.name+' ('+source+')'+(guidance.delivery_wait?'; '+guidance.delivery_wait.message:'')};this.save(s);
    this.store.event('pair.selection.committed',{selectionId:s.id,pairId:pair.id,source});return s.receipt;
  }
  commitCode(actor:Actor,code:string,send:(intent:SendIntent)=>unknown,expectedId?:string):unknown{
    return this.store.transaction(()=>{
      const target=actor.binding&&!actor.via?this.store.resolve(actor):undefined;
      if(!target||!['root','fork'].includes(target.kind)||target.state==='offline')throw new BridgeError('unverified_identity','配对码只接受已核验的原生主窗口输入。');
      requireMemberEnabled(this.store,target);
      if(this.store.cooperationFor(target.id))throw new BridgeError('target_paired','这个窗口已有搭档，配对没有改变。');
      const {selection,peer}=this.codeSelection(code,expectedId);
      if(peer.host===target.host)throw new BridgeError('pairing_code_host','配对码要在 '+hostLabel(otherHost(peer.host))+' 窗口里输入。');
      if(selection.attachOnly){
        const candidate=selection.candidates.find(item=>item.member_id===target.id),endpoint=this.store.endpoint(target.id),binding=this.store.bindings.current(target.id);
        if(!candidate||!this.liveAttachCandidate(candidate)||target.owner!=='user'||target.sessionId!==candidate.session_id||
          binding?.epoch!==candidate.binding_epoch||endpoint?.epoch!==candidate.endpoint_epoch||binding?.pid!==candidate.pid||
          binding?.procStart!==candidate.generation)throw invalidCode();
      }
      return this.complete(selection,peer,target,send,'code in target window');
    });
  }
}
