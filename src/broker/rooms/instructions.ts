import {randomUUID} from 'node:crypto';
import {readFileSync,readdirSync,statSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Host,Peer} from '../../types.js';
import type {AgyRoute} from '../../hosts/agy/contracts.js';
import type {CodexModelSampling} from '../../hosts/codex/codex-turn-evidence.js';
import {codexResumeCommand} from '../../hosts/codex/codex-hook-text.js';
import {AGY_ROOM_INSTRUCTIONS,CODEX_ROOM_INSTRUCTIONS} from '../../integration/room-instructions.js';
import type {ModelFamily} from '../../shared/model-family.js';
import {neutralRuleCapability,type MemberRulesComposer} from '../../shared/member-rule-capability.js';
import {memberFamilyReplacementNotice,memberRulesHeader} from '../../shared/member-rule-text.js';
import {memberRulesPullFingerprint,type MemberRulesFile,type MemberRulesPull,type MemberRulesPullProof} from '../../shared/member-rule-pull.js';
import {codexRuleSessionStartText} from '../../shared/room-formation.js';
import {atomicWriteText} from '../../storage/atomic-file.js';
import {stateDirectory} from '../../storage/state-directory.js';
import {currentMemberEndpoint,observedMemberFacts} from './member-facts.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {hookContextMatches} from '../../integration/hooks/session-bindings.js';

export type {MemberRulesComposer} from '../../shared/member-rule-capability.js';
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
  pull?:{receipt:MemberRuleAdoption & MemberRulesPullProof;offeredAt:number};
  pullHint?:Pick<MemberRuleAdoption,'revision'|'family'>&{at:number};
  uncertain?:true;
}
const stateKey=(id:string)=>'memberRuleDelivery:'+id;
const ruleContext=(peer:Peer,endpoint:Endpoint)=>peer.host==='agy'?endpoint.runtimeId:JSON.stringify([endpoint.bindingEpoch??null,
  endpoint.native?.pid??endpoint.pid,endpoint.native?.procStart??endpoint.procStart,endpoint.runtimeId??null]);

const CODEX_RULES_STATUS_BYTES=36000;
const CODEX_RULES_HINT_MS=10000;
type CodexRulePacket=MemberRulesPull|(MemberRulesFile & {reason:'tool_output_budget'|'hookless_reference'|'sampling_unavailable';instruction?:string;
  reason_code?:'rules_codex_session_start_required';owner?:'user';status_text?:{zh:string;en:string}});


export class RoomInstructions {
  private codexSampling=new Map<string,{scope:string;value:CodexModelSampling}>();
  constructor(private store:Store,private rules?:MemberRulesComposer,
    private family:(peer:Peer)=>ModelFamily=peer=>observedMemberFacts(store,peer).model_family,
    private home?:string){}

  get revision():string|undefined{return this.rules?.MEMBER_RULES_REVISION;}

  private snapshot(peer:Peer,endpoint=currentMemberEndpoint(this.store,peer)):MemberRuleAdoption|undefined{
    if(!this.rules||!peer.sessionId||peer.enabled===false)return;
    if(!endpoint)return;
    const context=ruleContext(peer,endpoint);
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
    return this.confirmed(next,this.state(next));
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
    return !this.codexNeedsSessionStart(peer,endpoint)&&(current||state.carrierRevision===next.revision)?endpoint:undefined;
  }

  private samplingScope(peer:Peer,endpoint:Endpoint):string{
    const native=endpoint.native??endpoint;
    return JSON.stringify([peer.sessionId,endpoint.epoch,endpoint.bindingEpoch,endpoint.address,
      endpoint.configHome,endpoint.runtimeId,native.pid,native.procStart,endpoint.neutralRulesEpoch]);
  }

  observeCodexSampling(peer:Peer,endpoint:Endpoint,value:CodexModelSampling):void{
    const current=this.store.getPeer(peer.id),active=current&&currentMemberEndpoint(this.store,current),native=endpoint.native??endpoint;
    if(!current||current.host!=='codex'||!active||!native.pid||!native.procStart)return;
    const scope=this.samplingScope(peer,endpoint);
    if(this.samplingScope(current,active)!==scope)return;
    this.codexSampling.set(peer.id,{scope,value});
  }

  private codexSamplingAbsent(peer:Peer,endpoint:Endpoint):boolean{
    const witness=this.codexSampling.get(peer.id);
    return witness?.value==='absent'&&witness.scope===this.samplingScope(peer,endpoint);
  }

  needsCodexSampling(peer:Peer):boolean{
    const context=this.codexPullContext(peer);
    if(!context||context.adopted||context.state.carrierRevision!==context.next.revision)return false;
    return this.codexSampling.get(peer.id)?.scope!==this.samplingScope(peer,context.endpoint);
  }

  codexNeedsSessionStart(peer:Peer,endpoint=currentMemberEndpoint(this.store,peer)):boolean{
    return !!this.rules&&!!endpoint&&this.codexSamplingAbsent(peer,endpoint)&&!this.adopted(peer);
  }

  codexSessionStartHold(peer:Peer,endpoint=currentMemberEndpoint(this.store,peer)){
    if(peer.host!=='codex'||peer.owner!=='user'||!this.codexNeedsSessionStart(peer,endpoint))return;
    const command=peer.sessionId?codexResumeCommand(peer.sessionId,endpoint?.configHome,process.platform,peer.cwd):undefined;
    return{code:'rules_codex_session_start_required' as const,status_text:codexRuleSessionStartText(command)};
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

  private confirmed(next:MemberRuleAdoption,state:RuleState):boolean{
    return !state.pending&&!state.uncertain&&!state.suspendedFamily&&state.confirmed?.revision===next.revision&&state.confirmed.family===next.family;
  }

  private codexPullContext(peer:Peer){
    if(!this.home||peer.host!=='codex'||!['root','fork'].includes(peer.kind))return;
    const endpoint=currentMemberEndpoint(this.store,peer),next=endpoint&&this.snapshot(peer,endpoint);
    if(endpoint&&next){
      const state=this.state(next),adopted=endpoint.neutralRulesCapability===1&&
        endpoint.neutralRulesRevision===next.revision&&this.confirmed(next,state);
      return{next,state,endpoint,adopted};
    }
  }

  private ruleDirectory():string{return path.join(this.home!,'member-rules');}
  private rulePrefix(revision:string):string{return 'codex-'+revision.replace(/[^a-z0-9_-]/gi,'-')+'-';}
  private ruleFile(next:MemberRuleAdoption,text:string):string{
    const directory=this.ruleDirectory(),file=path.join(directory,this.rulePrefix(next.revision)+next.family+'.md');
    try{if(readFileSync(file,'utf8')===text)return file;}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    stateDirectory(directory,0o700);
    atomicWriteText(file,text);
    return file;
  }

  pruneCodexPullFiles(cutoff:number):void{
    if(!this.home||!this.revision)return;
    const directory=this.ruleDirectory(),prefix=this.rulePrefix(this.revision);
    let files:string[];
    try{files=readdirSync(directory);}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
    for(const name of files){
      if(!/^codex-mr-[\w-]+-(claude|gpt|gemini|unknown)\.md$/.test(name)||name.startsWith(prefix))continue;
      const file=path.join(directory,name),info=statSync(file,{throwIfNoEntry:false});
      if(info?.isFile()&&info.mtimeMs<cutoff)unlinkSync(file);
    }
  }


  codexPull(peer:Peer,status:Record<string,unknown>):CodexRulePacket|undefined{
    return this.codexPullResult(peer,status,false).rules;
  }

  codexStatus(peer:Peer,status:Record<string,unknown>):Record<string,unknown>{
    const result=this.codexPullResult(peer,status,true);
    return result.rules?{member_rules:result.rules,...result.status}:result.status;
  }

  private codexPullResult(peer:Peer,status:Record<string,unknown>,shorten:boolean):{rules?:CodexRulePacket;status:Record<string,unknown>}{
    const context=this.codexPullContext(peer);
    if(!context||context.adopted)return{status};
    const {next,state,endpoint}=context,saved=state.pull?.receipt;
    const text=this.full('codex',next),file=this.ruleFile(next,text);
    const source={revision:next.revision,model_family:next.family,path:file};
    if(this.codexSamplingAbsent(peer,endpoint)){
      const hold=this.codexSessionStartHold(peer,endpoint);
      return{status,rules:{...source,reason:'sampling_unavailable',...(hold?{reason_code:hold.code,owner:'user',status_text:hold.status_text}:{}),
        instruction:'Read '+JSON.stringify(file)+' in full before more room work. The full SessionStart hook is needed to confirm rule adoption.'}};
    }
    if(state.carrierRevision!==next.revision&&saved?.revision===next.revision&&saved.family===next.family)return{status,rules:{
      ...source,reason:'hookless_reference',
      instruction:'If the full rules section starting with '+JSON.stringify(memberRulesHeader(next.revision).trim())+
        ' is not present in your context (for example after compaction), read '+JSON.stringify(file)+' in full now before more room work.',
    }};
    const packet={...source,receipt_id:saved?.revision===next.revision&&saved.family===next.family?saved.id:randomUUID(),text};
    const size=(view:Record<string,unknown>)=>Buffer.byteLength(JSON.stringify({type:'input_text',text:JSON.stringify({member_rules:packet,...view})}));
    let view=status;
    if(shorten&&size(status)>CODEX_RULES_STATUS_BYTES){

      const problems=Array.isArray(status.problems)?status.problems.filter(problem=>problem?.owner==='user'):undefined;
      const shortened={notice:'Status is shortened this time because the full member rules come first. Read the rules, then call status again for the full status.',
        ...(problems?.length?{problems}:{}),...(status.native_requests?{native_requests:status.native_requests}:{}),
        ...(status.questions?{questions:status.questions}:{}),...(status.continuation_repair?{continuation_repair:status.continuation_repair}:{}),
        ...Object.fromEntries(['room_id','roster_revision','self_member_id','pair_id','pair_lost','window_recovery',
          'formation_plan','promotion_hold','outageLedger','self','partner','integrationIssues']
          .filter(key=>status[key]!==undefined).map(key=>[key,status[key]]))};
      if(size(shortened)<=CODEX_RULES_STATUS_BYTES)view=shortened;
    }
    if(size(view)>CODEX_RULES_STATUS_BYTES)return{status,rules:{...source,reason:'tool_output_budget'}};
    const receipt={...next,id:packet.receipt_id,fingerprint:memberRulesPullFingerprint(packet)};
    this.store.setSetting(stateKey(peer.id),{...state,pull:{receipt,offeredAt:Date.now()}} satisfies RuleState);
    return{status:view,rules:packet};
  }

  codexPullHint(peer:Peer,event:string,byteBudget:number):string|undefined{
    if(byteBudget<=0||!['PostToolUse','UserPromptSubmit'].includes(event))return;
    const context=this.codexPullContext(peer);
    if(!context||context.adopted||this.codexSamplingAbsent(peer,context.endpoint))return;
    const {next,state}=context,now=Date.now(),cutoff=now-CODEX_RULES_HINT_MS;
    const {revision,family}=next;
    const matches=(value:Pick<MemberRuleAdoption,'revision'|'family'>|undefined)=>value?.revision===revision&&value.family===family;
    if(matches(state.pending)&&(state.pending?.until??0)>now||
      matches(state.pull?.receipt)&&(state.pull?.offeredAt??0)>cutoff||
      matches(state.pullHint)&&(state.pullHint?.at??0)>cutoff)return;
    const file=this.ruleFile(next,this.full('codex',next));
    const hint='nxbridge: current member rules not loaded in this session -> now, before more room work: call claude.status + read member_rules in full; output truncated -> read '+JSON.stringify(file)+' in parts (a preview is not the rules)';
    if(Buffer.byteLength(hint)>byteBudget)return;
    this.store.setSetting(stateKey(peer.id),{...state,pullHint:{revision,family,at:now}} satisfies RuleState);
    return hint;
  }

  hasCodexPull(peer:Peer):boolean{
    const state=this.store.setting<RuleState>(stateKey(peer.id));
    if(!state?.pull||state.sessionId!==peer.sessionId||state.carrierRevision!==this.revision)return false;
    const endpoint=currentMemberEndpoint(this.store,peer);
    return !!endpoint&&state.context===ruleContext(peer,endpoint)&&state.producerEpoch===endpoint.neutralRulesEpoch&&
      !this.codexSamplingAbsent(peer,endpoint);
  }

  confirmCodexPull(peer:Peer,proofs:readonly MemberRulesPullProof[]):void{
    const context=this.codexPullContext(peer);
    const receipt=context?.state.pull?.receipt;

    if(!context||!receipt||this.codexSamplingAbsent(peer,context.endpoint)||context.state.carrierRevision!==receipt.revision||
      receipt.revision!==context.next.revision||receipt.family!==context.next.family||
      !proofs.some(proof=>proof.id===receipt.id&&proof.fingerprint===receipt.fingerprint))return;
    const {pending,uncertain,suspendedFamily,pull,...stable}=context.state;
    this.store.transaction(()=>{
      this.store.setSetting(stateKey(peer.id),{...stable,confirmed:receipt} satisfies RuleState);
      this.setCodexCapability(context.endpoint,receipt.revision);
    });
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
      if(this.settle(next,delivery,true)&&delivery.full)this.setCodexCapability(currentMemberEndpoint(this.store,peer)!,delivery.revision);
    });
  }

  private setCodexCapability(endpoint:Endpoint,revision:string):void{
    if(endpoint.neutralRulesRevision!==revision||endpoint.neutralRulesCapability!==1)
      this.store.saveEndpoint({...endpoint,...neutralRuleCapability(revision),neutralRulesSource:'hook'});
  }

  private settle(next:MemberRuleAdoption,delivery:MemberRuleDelivery,observed:boolean):boolean{
    const state=this.state(next);
    if(state.pending?.id!==delivery.id)return false;
    const {pending,uncertain,suspendedFamily,pull,...stable}=state;
    this.store.setSetting(stateKey(delivery.memberId),observed?
      pending.suspended?{...stable,pull,suspendedFamily:pending.family}:{...stable,confirmed:pending}
      :{...stable,pull,suspendedFamily,uncertain});
    return true;
  }

  codex(peer:Peer,event:string):string|undefined{
    if(peer.host!=='codex'||!peer.sessionId||event!=='SessionStart')return;
    const canonical=this.snapshot(peer),state=canonical&&this.state(canonical);
    if(state&&(state.confirmed||state.pending))return;
    const cooperation=this.store.cooperationFor(peer.id);
    if(cooperation?.kind!=='room'||!cooperation.membershipId)return;
    const members=this.store.rooms.members(cooperation.id).map(member=>member.id);
    if(members.length<3)return;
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
