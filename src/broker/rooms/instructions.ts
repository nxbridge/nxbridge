import {randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Host,Peer} from '../../types.js';
import type {AgyRoute} from '../../hosts/agy/contracts.js';
import {AGY_ROOM_INSTRUCTIONS,CODEX_ROOM_INSTRUCTIONS} from '../../integration/room-instructions.js';
import type {ModelFamily} from '../../shared/model-family.js';
import {neutralRuleCapability,type MemberRulesComposer} from '../../shared/member-rule-capability.js';
import {memberFamilyReplacementNotice,memberRulesHeader} from '../../shared/member-rule-text.js';
import {currentMemberEndpoint,observedMemberFacts} from './member-facts.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {hookContextMatches} from '../../integration/hooks/session-bindings.js';

export type {MemberRulesComposer} from '../../shared/member-rule-capability.js';
interface CodexLatch {session:string;membership:string;binding?:string;members:string[]}
export interface MemberRuleAdoption {memberId:string;sessionId:string;context:string;revision:string;family:ModelFamily;producerEpoch?:string}
export interface MemberRuleDelivery extends MemberRuleAdoption {id:string;until?:number;full?:true;suspended?:true}
export interface PreparedMemberRules {text:string;adoption?:MemberRuleAdoption}
interface RuleState {
  context:string;
  sessionId:string;
  producerEpoch?:string;
  boundary?:number;
  carrierRevision?:string;
  confirmed?:MemberRuleAdoption;
  suspendedFamily?:ModelFamily;
  pending?:MemberRuleDelivery;
  uncertain?:true;
}
const stateKey=(id:string)=>'memberRuleDelivery:'+id;


export class RoomInstructions {
  constructor(private store:Store,private rules?:MemberRulesComposer,
    private family:(peer:Peer)=>ModelFamily=peer=>observedMemberFacts(store,peer).model_family){}

  get revision():string|undefined{return this.rules?.MEMBER_RULES_REVISION;}

  private snapshot(peer:Peer,endpoint=currentMemberEndpoint(this.store,peer)):MemberRuleAdoption|undefined{
    if(!this.rules||!peer.sessionId||peer.enabled===false)return;
    if(!endpoint)return;
    const context=peer.host==='agy'?endpoint.runtimeId:JSON.stringify([endpoint.bindingEpoch??null,
      endpoint.native?.pid??endpoint.pid,endpoint.native?.procStart??endpoint.procStart,endpoint.runtimeId??null]);
    if(context)return{memberId:peer.id,sessionId:peer.sessionId,context,revision:this.rules.MEMBER_RULES_REVISION,
      family:this.family(peer),producerEpoch:endpoint.neutralRulesEpoch};
  }

  private state({memberId,sessionId,context,producerEpoch}:MemberRuleAdoption):RuleState{
    const state=this.store.setting<RuleState>(stateKey(memberId));
    if(state?.sessionId!==sessionId||state.context!==context)return{context,sessionId,producerEpoch};
    return state.producerEpoch===producerEpoch?state:{context,sessionId,producerEpoch,boundary:state.boundary};
  }

  adopted(peer:Peer):boolean{
    if(!this.rules||!peer.sessionId||peer.enabled===false)return false;
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(endpoint?.neutralRulesCapability!==1||endpoint.neutralRulesRevision!==this.revision)return false;
    if(peer.host==='claude')return true;
    const next=this.snapshot(peer);if(!next)return false;
    const state=this.state(next);
    return !state.pending&&!state.uncertain&&!state.suspendedFamily&&state.confirmed?.revision===next.revision&&state.confirmed.family===next.family;
  }

  ruleReceiptPending(peer:Peer):boolean{
    const next=this.snapshot(peer);if(!next)return false;
    const state=this.state(next),pending=state.pending;
    return !!pending&&!state.uncertain&&pending.revision===next.revision&&pending.family===next.family&&
      (pending.until===undefined?peer.host==='agy'&&peer.state==='busy':pending.until>Date.now());
  }


  naturalRuleCarrier(peer:Peer):Endpoint|undefined{
    const endpoint=currentMemberEndpoint(this.store,peer),native=endpoint?.native??endpoint;
    if(!endpoint||endpoint.neutralRulesGap||!native?.pid||!native.procStart||
      !['ready','busy','needsHuman'].includes(peer.state))return;
    const next=this.snapshot(peer,endpoint);if(!next)return;
    if(peer.host==='claude')return endpoint.mode==='claude-inbox'&&endpoint.bindingEpoch&&endpoint.modRevision===MOD_REVISION?endpoint:undefined;
    const state=this.state(next);
    if(state.uncertain)return;
    const current=endpoint.neutralRulesCapability===1&&endpoint.neutralRulesRevision===next.revision;
    if(peer.host==='agy')return current&&endpoint.mode==='agy-acp'?endpoint:undefined;
    return current||state.carrierRevision===next.revision?endpoint:undefined;
  }

  observeCodexCarrier(peer:Peer,contextKey:string):void{
    if(peer.host!=='codex')return;
    const endpoint=currentMemberEndpoint(this.store,peer),native=endpoint?.native??endpoint;
    if(!native?.pid||!native.procStart)return;
    const next=this.snapshot(peer,endpoint);
    if(!next||!hookContextMatches(contextKey,next.sessionId,{pid:native.pid,procStart:native.procStart}))return;
    const state=this.state(next);
    if(state.carrierRevision!==next.revision)this.store.setSetting(stateKey(peer.id),{...state,carrierRevision:next.revision});
  }

  private full(host:Host,next:MemberRuleAdoption):string{
    return memberRulesHeader(next.revision)+
      this.rules!.composeMemberRules(host,next.family);
  }

  private familyUpdate(next:MemberRuleAdoption):string{
    return memberFamilyReplacementNotice(next.family,this.rules!.familySection(next.family));
  }


  codexBoundary(peer:Peer,startedAt:number):void{
    if(peer.host!=='codex')return;
    const next=this.snapshot(peer);if(!next)return;
    const state=this.state(next);
    if(state.boundary===undefined||state.boundary<startedAt)
      this.store.setSetting(stateKey(peer.id),{context:next.context,sessionId:next.sessionId,producerEpoch:next.producerEpoch,boundary:startedAt} satisfies RuleState);
  }

  prepareCodex(peer:Peer,event:string,startedAt:number,until:number,byteBudget:number):{text:string;delivery:MemberRuleDelivery}|undefined{
    if(peer.host!=='codex'||!['SessionStart','PostToolUse','UserPromptSubmit'].includes(event))return;
    if(until<=Date.now())return;
    const next=this.snapshot(peer);if(!next)return;
    const state=this.state(next),full=event==='SessionStart';
    if(full?state.boundary!==startedAt||!!state.confirmed:state.boundary!==undefined&&startedAt<state.boundary)return;
    if((state.pending?.until??0)>Date.now())return;
    if(!full&&(state.confirmed?.revision!==next.revision||
      (state.suspendedFamily??state.confirmed.family)===next.family&&!state.pending&&!state.uncertain))return;
    let text=full?this.full(peer.host,next):this.familyUpdate(next),suspended=false;
    if(!full&&Buffer.byteLength(text)>byteBudget){

      text=`nxbridge: your model family is now ${next.family}; your earlier family section no longer applies; the new one loads at your next session start (meanwhile follow the shared rules)`;
      suspended=true;
    }
    if(Buffer.byteLength(text)>byteBudget)return;
    const delivery=this.reserve(next,state,until,full,suspended);
    return{text,delivery};
  }

  private reserve(next:MemberRuleAdoption,state:RuleState,until?:number,full=false,suspended=false):MemberRuleDelivery{
    const pending:MemberRuleDelivery={...next,id:randomUUID(),until,...(full&&{full:true as const}),...(suspended&&{suspended:true as const})};
    this.store.setSetting(stateKey(next.memberId),{...state,pending,...(state.pending&&{uncertain:true})});
    return pending;
  }


  confirmCodex(delivery:MemberRuleDelivery):void{
    const peer=this.store.getPeer(delivery.memberId);
    if(!peer||peer.enabled===false)return;
    const next=this.snapshot(peer);if(!next||next.revision!==delivery.revision)return;
    this.store.transaction(()=>{
      if(this.settle(next,delivery,true)&&delivery.full){
        const endpoint=currentMemberEndpoint(this.store,peer)!;
        if(endpoint.neutralRulesRevision!==delivery.revision||endpoint.neutralRulesCapability!==1)
          this.store.saveEndpoint({...endpoint,...neutralRuleCapability(delivery.revision),neutralRulesSource:'hook'});
      }
    });
  }

  private settle(next:MemberRuleAdoption,delivery:MemberRuleDelivery,observed:boolean):boolean{
    const state=this.state(next);
    if(state.pending?.id!==delivery.id)return false;
    const {pending,uncertain,suspendedFamily,...stable}=state;
    this.store.setSetting(stateKey(delivery.memberId),observed?
      pending.suspended?{...stable,suspendedFamily:pending.family}:{...stable,confirmed:pending}
      :{...stable,suspendedFamily,uncertain});
    return true;
  }

  codex(peer:Peer,event:string):string|undefined{
    if(peer.host!=='codex'||!peer.sessionId||!['SessionStart','PostToolUse','UserPromptSubmit'].includes(event))return;
    const canonical=this.snapshot(peer),state=canonical&&this.state(canonical);
    if(state&&(state.confirmed||state.pending))return;
    const cooperation=this.store.cooperationFor(peer.id),key='codexRoomInstructions:'+peer.id;
    if(cooperation?.kind!=='room'||!cooperation.membershipId)return;
    const members=this.store.rooms.members(cooperation.id).map(member=>member.id);
    if(members.length<3)return;
    const next:CodexLatch={session:peer.sessionId,membership:cooperation.membershipId,binding:this.store.bindings.current(peer.id)?.epoch,members};
    const previous=this.store.setting<CodexLatch>(key);
    if(event!=='SessionStart'&&previous?.session===next.session&&previous.membership===next.membership&&previous.binding===next.binding
      &&members.every(id=>previous.members.includes(id)))return;
    this.store.setSetting(key,next);
    return CODEX_ROOM_INSTRUCTIONS;
  }

  private agyKey(route:AgyRoute):string{return'agyRoomInstructions:v1:'+JSON.stringify([route.roomId,route.membershipId,route.sessionId]);}

  prepareAgy(route:AgyRoute,contextRecovery=false):PreparedMemberRules|undefined{
    if(this.rules){
      const next=this.agySnapshot(route);if(!next)return;
      const state=this.state(next);
      if(contextRecovery||state.confirmed?.revision!==next.revision)return{text:this.full('agy',next),adoption:next};
      if(state.confirmed.family!==next.family||state.pending||state.uncertain)return{text:this.familyUpdate(next),adoption:next};
      return;
    }
    return !contextRecovery&&this.store.setting<boolean>(this.agyKey(route))?undefined:{text:AGY_ROOM_INSTRUCTIONS};
  }

  agyReadyWithoutRules(route:AgyRoute):true|undefined{
    if(!this.rules)return true;
    const next=this.agySnapshot(route);if(!next)return;
    const state=this.state(next);
    if(!state.pending&&!state.uncertain&&state.confirmed?.revision===next.revision&&state.confirmed.family===next.family)return true;
  }

  private agyPeer(route:AgyRoute):Peer|undefined{
    const peer=this.store.getPeer(route.memberId),membership=this.store.cooperationFor(route.memberId);
    if(peer?.host==='agy'&&peer.enabled!==false&&peer.sessionId===route.sessionId&&membership?.id===route.roomId
      &&membership.membershipId===route.membershipId)return peer;
  }

  private agySnapshot(route:AgyRoute):MemberRuleAdoption|undefined{
    const peer=this.agyPeer(route),next=peer&&this.snapshot(peer);
    if(next?.context===route.generation)return next;
  }

  submitAgy(route:AgyRoute,adoption:MemberRuleAdoption):MemberRuleDelivery|undefined{
    const next=this.agySnapshot(route);
    if(next&&next.memberId===adoption.memberId&&next.sessionId===adoption.sessionId&&next.context===adoption.context
      &&next.revision===adoption.revision&&next.family===adoption.family&&next.producerEpoch===adoption.producerEpoch)
      return this.reserve(adoption,this.state(next));
  }

  settleAgy(route:AgyRoute,delivery:MemberRuleDelivery|undefined,observed:boolean):void{
    if(!this.rules){
      if(observed&&this.agyPeer(route))this.store.setSetting(this.agyKey(route),true);
      return;
    }
    const next=this.agySnapshot(route);
    if(next&&delivery)this.settle(next,delivery,observed);
  }
}
