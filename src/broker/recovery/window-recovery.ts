import type { Store } from '../../storage/store.js';
import {windowRecoveryBlocked} from '../../storage/membership-effects.js';
import { codexIsAppServer, generationFormat, processIdentity, probeProcesses } from '../../process/process.js';
import { normalizedHome, registrationWindow, windowKey } from '../../integration/hooks/session-bindings.js';
import {BridgeError,describeError,RegistrationRace} from '../../shared/errors.js';
import {type BridgeConfig,type Endpoint,type Peer,type RegisterInput,type SessionBinding} from '../../types.js';
import {LINEAGE_DRAFT_HELD,type SendIntent} from '../pairing/pair-selection.js';
import {ModMergeBusy} from '../health/mod-inbox.js';
import { pairLoss } from '../pairing/pair-loss.js';
import { managedRecoveryKey, type ManagedIncident } from './managed-recovery.js';
import { codexRecycleFenced } from './codex-recycle.js';
import { recordManagedAdoption } from './takeover.js';
import { hostingRecord, reconcileUserRestart, writeHosting } from './session-hosting.js';
import {sameDirectory} from '../../shared/files.js';
import {memberEnabled} from '../member-control.js';
import path from 'node:path';
import {ClaudeLineage} from '../../hosts/claude/claude-lineage.js';
import {codexRolloutForkParent} from '../../hosts/codex/codex-lineage.js';
import {explicitPairChoiceKey} from '../../storage/settings.js';

interface PendingWindow {
  peerId:string;input:RegisterInput;state:'unverified'|'choice'|'coexisting';deadline:number;nextAt:number;continuation?:true;modWait?:true;
  heldBy?:{peerId:string;membership:NonNullable<ReturnType<Store['cooperationFor']>>;bindingEpoch?:string};
}
interface WindowSource {peer:Peer;membership?:ReturnType<Store['cooperationFor']>;endpoints:Endpoint[];binding?:string;hostingHome?:string}
interface ManagedConflict {memberId:string;sessionId:string;pairId:string;membershipId?:string|null;input:RegisterInput;detached:boolean;reason?:string}
interface NativeContinuation {sessionId:string;home:string;parents:string[]}
interface EstablishedWindow {
  binding:SessionBinding;
  peer:Peer;
  membership:NonNullable<ReturnType<Store['cooperationFor']>>;
  pending:boolean;
}
export interface WindowRegistrationOptions {
  afterReturn?:()=>void;
  managedCodexChecked?:boolean;
  daemonForkParent?:string;
  established?:EstablishedWindow|null;
}
export interface ContinuationRepair {repair_command:string;previous_member:string;current_member:string;original_partner:string}
export type RelationshipOperation=
  | {kind:'inspect'|'establish'|'restore'}
  | {kind:'attach';windows:ReadonlyMap<string,string>}
  | {kind:'recovery-choice';origin:string;windows:ReadonlyMap<string,string>}
  | {kind:'explicit-pair';sources:ReadonlySet<string>;windows:ReadonlyMap<string,string>}
  | {kind:'repair';repair:ContinuationRepair};
export function continuationRepairText(repair:ContinuationRepair){
  const zh='这个窗口接着原来的会话，但现在配着的是后来新建的 Codex；原来的 Codex 搭档还在。要换回原来的搭档，可以直接让 AI 帮你换，或者自己运行 '+repair.repair_command+'。换回后，后来新建的那个 Codex 会解除配对，随后停止后台运行，会话和消息记录都保留；和它之间确认还没送到的消息、还没答复的提问会取消。';
  const en="This window continues an earlier session but is paired with a Codex created later; the original Codex partner is still kept. To switch back, ask the AI or run: "+repair.repair_command+". After switching, nxbridge unpairs the later Codex and schedules its background process to stop. Session and message history is kept. Messages with it confirmed undelivered and pending questions with it are cancelled. AI: ask the user once whether to switch back; run the command only after they agree, never on your own; meanwhile don't create, pair or restore members with other tools.";
  return{zh,en};
}
function recoveryWindow(input:RegisterInput){

  const endpoint=input.endpoint,window=registrationWindow(input);
  if(window)return{...window,configHome:normalizedHome(window.configHome)};
  return endpoint.mode==='app-server'&&endpoint.pid&&endpoint.procStart&&endpoint.configHome?{host:input.host,configHome:normalizedHome(endpoint.configHome),pid:endpoint.pid,procStart:endpoint.procStart}:undefined;
}
const stateKey='windowRecoveryPending';
const proofWindowMs=60000,proofRetryMs=5000;
const continuationProofMs=300000;
const continuationKey=(id:string)=>'nativeContinuation:'+id;
const repairKey=(id:string)=>'continuationRepair:'+id;
const nativeForkSession=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const verifying=(value:PendingWindow|undefined)=>value?.state==='unverified'&&Date.now()<value.deadline;
const endpointIdentity=(endpoints:Endpoint[])=>JSON.stringify(endpoints.map(e=>JSON.stringify([e.epoch,e.mode,e.processKind,e.address,e.pid,e.procStart,e.generationFormat,e.configHome,e.configHomeExplicit,e.runtimeId,e.active,e.bindingEpoch,e.pendingContext,e.native?.pid,e.native?.procStart,e.native?.generationFormat,e.daemon?.rootSessionId])).sort());


export class WindowRecovery {
  acquireSwitch?:(id:string,register:()=>Peer)=>Promise<Peer>;
  constructor(private store:Store,private probe=probeProcesses,private managedConflict?:(peer:Peer,guard:()=>void)=>Promise<void>,private sessionState?:(peer:Peer)=>Promise<'alive'|'dead'|'unknown'>,private managedRejoin?:(input:RegisterInput,guard?:()=>void)=>Peer|undefined|Promise<Peer|undefined>,private claudeLineage=new ClaudeLineage()){}
  private source(peer:Peer):WindowSource{
    const endpoints=this.store.endpoints(peer.id);
    return{peer,membership:this.store.cooperationFor(peer.id),endpoints,binding:this.binding(peer.id),hostingHome:this.sourceHome(peer,endpoints)};
  }
  private sourceHome(peer:Peer,endpoints:Endpoint[]):string|undefined{
    return hostingRecord(this.store,peer)?.configHome||endpoints.find(ep=>ep.configHome)?.configHome;
  }
  private binding(id:string):string|undefined{
    const binding=this.store.bindings.current(id);
    return binding?JSON.stringify([binding.key,binding.epoch,binding.sessionId,binding.transitioning]):undefined;
  }
  private currentSource(source:WindowSource,checkEndpoints=true):Peer|undefined{
    const before=source.peer,current=this.store.getPeer(before.id);
    if(!current||current.owner!==before.owner||current.sessionId!==before.sessionId||current.cwd!==before.cwd||!memberEnabled(this.store,current)||!this.store.membershipMatches(before.id,source.membership)||this.binding(before.id)!==source.binding)return;
    const endpoints=this.store.endpoints(before.id);
    if(this.sourceHome(current,endpoints)!==source.hostingHome||checkEndpoints&&endpointIdentity(endpoints)!==endpointIdentity(source.endpoints))return;
    return current;
  }
  private checkSource(source:WindowSource,checkEndpoints=true):Peer{
    const current=this.currentSource(source,checkEndpoints);
    if(!current)throw new RegistrationRace('context_changed','恢复核验期间原成员、配对或原生端点已经改变。');
    return current;
  }
  private blockedSource(peer:Peer):boolean{
    const incident=this.store.setting<ManagedIncident>(managedRecoveryKey(peer.id));
    const phase=hostingRecord(this.store,peer)?.phase;
    return !!this.store.claudeRetirement(peer.id)||phase==='adopting'||phase==='releasing'||codexRecycleFenced(incident)||incident?.state==='recovering'||incident?.state==='unknown'||windowRecoveryBlocked(this.store,peer.id);
  }
  async reconcileBindingsAtStartup():Promise<void>{
    const {store}=this;
    await store.faults.run('startup_bindings',async()=>{
      for(const peer of store.peers()){
        const current=store.getPeer(peer.id);if(!current||!memberEnabled(store,current))continue;
        if(peer.owner!=='user'||!peer.sessionId||!['root','fork'].includes(peer.kind)||store.bindings.current(peer.id))continue;
        const endpoints=store.endpoints(peer.id).filter(e=>e.active&&e.mode!=='app-server'&&e.processKind!=='app-server'&&e.configHome&&e.pid&&e.procStart);
        if(endpoints.length!==1)continue;
        const endpoint=endpoints[0]!,source=this.source(current);
        try{
          const identity=await processIdentity(endpoint.pid!);
          if(identity.startedAt!==endpoint.procStart||!new RegExp('^'+peer.host+'(?:\\.exe)?$','i').test(identity.name)||peer.host==='codex'&&await codexIsAppServer(identity))continue;
          store.transaction(()=>{const latest=this.checkSource(source),binding=store.bindings.activate({host:latest.host,configHome:endpoint.configHome!,configHomeExplicit:endpoint.configHomeExplicit,pid:identity.pid,procStart:identity.startedAt,generationFormat},latest.id,latest.sessionId!,'legacy verified window');store.saveEndpoint({...endpoint,generationFormat,bindingEpoch:binding.epoch,manualReload:undefined});});
        }catch(error){store.event('context.backfill.unverified',{peerId:peer.id,error:describeError(error)});}
      }
      for(const {id} of store.peers()){
        const peer=store.getPeer(id);
        if(!peer||peer.owner!=='user'||!peer.sessionId||!['claude','codex'].includes(peer.host)||!memberEnabled(store,peer))continue;

        if(peer.pauseReason==='restart_incomplete')store.faults.sync('startup_restart:'+id,()=>reconcileUserRestart(store,peer));
        const binding=store.bindings.current(peer.id),endpoint=store.endpoint(peer.id);
        if(!binding?.active||binding.transitioning||!endpoint?.active||endpoint.daemon||endpoint.bindingEpoch!==binding.epoch||endpoint.pendingContext)continue;
        const home=normalizedHome(binding.configHome);
        if(!this.scope(peer.host,peer.cwd,home).some(candidate=>candidate.id!==peer.id&&candidate.sessionId!==peer.sessionId&&store.cooperationFor(candidate.id)))continue;
        await store.faults.run('startup_continuation:'+peer.id,async()=>{
          const input={host:peer.host,sessionId:peer.sessionId!,cwd:peer.cwd,name:peer.name,kind:peer.kind,endpoint,expectedBinding:{key:binding.key,epoch:binding.epoch}};
          const established=this.establishedWindow(input);
          if((await this.probe([binding]))[0]!=='alive')return;
          await this.register(input,{established});
        });
      }
    });
  }
  private pending():Record<string,PendingWindow>{return this.store.setting(stateKey)??{};}
  private forget(id:string):void{const all=this.pending();if(all[id]){delete all[id];this.store.setSetting(stateKey,all);}}
  private remember(peer:Peer,input:RegisterInput,state:PendingWindow['state'],continuation=false,source?:WindowSource):void{
    const all=this.pending(),prior=all[peer.id],now=Date.now();
    const same=prior?.input.sessionId===input.sessionId&&!!prior.continuation===continuation;
    const heldBy=same&&prior.heldBy?prior.heldBy:source?.membership&&windowRecoveryBlocked(this.store,source.peer.id)?
      {peerId:source.peer.id,membership:source.membership,bindingEpoch:this.store.bindings.current(peer.id)?.epoch}:undefined;
    all[peer.id]={peerId:peer.id,input,state:heldBy?'unverified':state,heldBy,deadline:same?prior.deadline:now+(continuation?continuationProofMs:proofWindowMs),nextAt:now+proofRetryMs,...(continuation?{continuation:true}:{})};
    this.store.setSetting(stateKey,all);
  }

  private adoptOrWait(input:RegisterInput,work:()=>Peer,continuation=false):Peer{
    try{return this.store.transaction(work);}
    catch(error){
      if(!(error instanceof ModMergeBusy))throw error;
      return this.store.transaction(()=>{
        const peer=this.store.register(input),all=this.pending(),prior=all[peer.id],now=Date.now();
        const same=prior?.modWait&&prior.input.sessionId===input.sessionId&&!!prior.continuation===continuation;
        all[peer.id]={peerId:peer.id,input,state:'unverified',modWait:true,deadline:same?prior.deadline:now+continuationProofMs,
          nextAt:now+proofRetryMs,...(continuation?{continuation:true}:{})};
        this.store.setSetting(stateKey,all);
        return peer;
      });
    }
  }
  private continuation(peer:Peer,home:string):NativeContinuation|undefined{
    const link=this.store.setting<NativeContinuation>(continuationKey(peer.id));
    return link?.sessionId===peer.sessionId&&link.home===home?link:undefined;
  }
  private scope(host:Peer['host'],cwd:string,home:string):Peer[]{
    return this.store.peers(peer=>peer?.host===host&&(host==='claude'||peer.owner==='user')&&!!peer.sessionId&&['root','fork'].includes(peer.kind))
      .filter(peer=>sameDirectory(peer.cwd,cwd)&&
      this.store.endpoints(peer.id).some(ep=>ep.configHome&&normalizedHome(ep.configHome)===home));
  }
  private predecessors(parents:readonly string[],scope:readonly Peer[],home:string):Peer[]{
    const seen=new Set<string>(),sources=new Map<string,Peer>(),queue=[...parents];
    while(queue.length){
      const id=queue.pop()!;if(seen.has(id))continue;seen.add(id);
      for(const peer of scope)if(peer.sessionId===id){
        if(this.store.cooperationFor(peer.id)||pairLoss(this.store,peer))sources.set(peer.id,peer);
        else queue.push(...(this.continuation(peer,home)?.parents??[]));
      }
    }
    return [...sources.values()];
  }
  private continuationSources(peer:Peer):Peer[]{
    const chosen=this.store.pairFor(peer.id);
    if(chosen&&this.store.setting(explicitPairChoiceKey(chosen.id))===true)return[];
    const binding=this.store.bindings.current(peer.id);
    if(!binding)return[];
    const home=normalizedHome(binding.configHome);
    const link=this.continuation(peer,home);
    return link?this.predecessors(link.parents,this.scope(peer.host,peer.cwd,home),home).filter(old=>old.id!==peer.id):[];
  }
  private recordedBinding(peer:Peer):SessionBinding|undefined{
    return this.store.bindings.current(peer.id)??this.store.bindings.all().filter(b=>b.peerId===peer.id&&b.sessionId===peer.sessionId).sort((a,b)=>b.observedAt-a.observedAt)[0];
  }
  private recordedHolders(source:WindowSource){
    const holders=new Map<string,{pid:number;procStart:string;generationFormat?:Endpoint['generationFormat']}>();
    const add=(pid:number,procStart:string,generationFormat?:Endpoint['generationFormat'])=>holders.set(JSON.stringify([pid,procStart,generationFormat]),{pid,procStart,generationFormat});
    for(const b of this.store.bindings.all())if(b.peerId===source.peer.id&&b.sessionId===source.peer.sessionId)add(b.pid,b.procStart,b.generationFormat);
    let unknown=false;
    for(const ep of source.endpoints){
      const holder=ep.native??ep;
      if(holder.pid&&holder.procStart)add(holder.pid,holder.procStart,holder.generationFormat);
      else if(ep.active)unknown=true;
    }
    return{holders:[...holders.values()],unknown};
  }
  continuationRepair(peerId:string):ContinuationRepair|undefined{
    const repair=this.store.setting<ContinuationRepair>(repairKey(peerId));if(!repair)return;
    const previous=this.store.getPeer(repair.previous_member),current=this.store.getPeer(repair.current_member);
    const binding=current&&this.store.bindings.current(current.id);
    if(!previous||!current||current.host!=='claude'||!binding?.active||binding.transitioning||
      !this.continuationSources(current).some(peer=>peer.id===previous.id))return;
    const original=this.store.pairFor(previous.id),later=this.store.pairFor(current.id);
    const displaced=later&&this.store.getPeer(later.codex);
    if(original?.codex===repair.original_partner&&later&&later.createdAt>=original.createdAt&&displaced?.owner==='nxbridge'&&later.codex!==original.codex)return repair;
  }
  assertNoContinuationConflict(peerId:string):void{
    const repair=this.continuationRepair(peerId);
    if(repair){
      const {zh,en}=continuationRepairText(repair);
      throw Object.assign(new BridgeError('continuation_pair_conflict',zh),{...repair,model_message:en,user_text:zh});
    }
  }
  attachWindow(peer:Peer):string|undefined{
    const binding=this.store.bindings.current(peer.id),endpoint=this.store.endpoint(peer.id);
    if(peer.owner!=='user'||!['root','fork'].includes(peer.kind)||!peer.sessionId||!memberEnabled(this.store,peer)||!['ready','busy','needsHuman','paused'].includes(peer.state)||
      !binding?.active||binding.transitioning||binding.sessionId!==peer.sessionId||!endpoint?.active||endpoint.bindingEpoch!==binding.epoch)return;
    return JSON.stringify([peer.id,peer.sessionId,binding.key,binding.epoch,endpoint.epoch,endpoint.pid,endpoint.procStart,this.store.cooperationFor(peer.id)]);
  }
  async verifyAttach(windows:ReadonlyMap<string,string>):Promise<boolean>{
    const before=[...windows].map(([id,stamp])=>{const peer=this.store.getPeer(id);return peer&&this.attachWindow(peer)===stamp?this.store.bindings.current(id):undefined;});
    if(before.some(binding=>!binding))return false;
    const states=await this.probe(before as SessionBinding[]);
    return states.length===before.length&&states.every(state=>state==='alive')&&[...windows].every(([id,stamp])=>{
      const peer=this.store.getPeer(id);return peer&&this.attachWindow(peer)===stamp;
    });
  }
  async attachment(sources:readonly Peer[],targets:readonly Peer[]):Promise<RelationshipOperation>{
    if(!sources.some(peer=>this.blocksAutomaticRelationship(peer)))return{kind:'establish'};
    for(const target of targets){
      this.assertCurrentRelationship(target);
      if(this.store.cooperationFor(target.id))return{kind:'establish'};
      this.assertUnbound(target);
    }
    const windows=new Map<string,string>();
    for(const peer of [...sources,...targets]){
      const stamp=this.attachWindow(peer);
      if(!stamp)return{kind:'establish'};
      windows.set(peer.id,stamp);
    }
    return await this.verifyAttach(windows)?{kind:'attach',windows}:{kind:'establish'};
  }
  async explicitPair(peers:readonly Peer[]):Promise<RelationshipOperation>{
    const sources=new Set(peers.filter(peer=>this.blocksAutomaticRelationship(peer)).map(peer=>peer.id));
    if(!sources.size)return{kind:'restore'};
    const windows=new Map<string,string>();
    for(const peer of peers)if(peer.owner==='user'||sources.has(peer.id)){
      const stamp=this.attachWindow(peer);
      if(!stamp)return{kind:'restore'};
      windows.set(peer.id,stamp);
    }
    return await this.verifyAttach(windows)?{kind:'explicit-pair',sources,windows}:{kind:'restore'};
  }
  recoveryChoice(peer:Peer):string|undefined{
    if(!this.store.cooperationFor(peer.id)&&this.status(peer.id)?.state==='needs_choice')return this.attachWindow(peer);
  }
  async confirmRecoveryChoice(peer:Peer,stamp:string,targets:readonly Peer[]):Promise<RelationshipOperation>{
    const changed=()=>new BridgeError('context_changed','原生窗口或续接状态已改变，请重新选择。');
    if(this.recoveryChoice(peer)!==stamp)throw changed();
    const windows=new Map([[peer.id,stamp]]);
    for(const target of targets){
      this.assertCurrentRelationship(target);
      this.assertUnbound(target);
      const current=this.attachWindow(target);
      if(!current||this.store.cooperationFor(target.id))throw changed();
      windows.set(target.id,current);
    }
    if(!await this.verifyAttach(windows))throw changed();
    return{kind:'recovery-choice',origin:peer.id,windows};
  }
  assertRelationship(peer:Peer,operation:RelationshipOperation={kind:'establish'}):void{
    if(operation.kind==='repair'&&this.continuationRepair(peer.id)?.repair_command===operation.repair.repair_command)return;
    this.assertNoContinuationConflict(peer.id);
    if(operation.kind==='inspect')return;
    if(operation.kind==='restore')this.assertCurrentRelationship(peer);
    if(operation.kind==='explicit-pair'){
      const stamp=operation.windows.get(peer.id);
      if(stamp!==undefined&&this.attachWindow(peer)!==stamp)
        throw new BridgeError('context_changed','原生窗口或当前协作关系已改变，请重新选择。');
      if(operation.sources.has(peer.id))return;
      this.assertCurrentRelationship(peer);
    }
    if(operation.kind==='recovery-choice'&&operation.windows.has(peer.id)){
      const source=operation.origin===peer.id;
      if((source?this.recoveryChoice(peer):this.attachWindow(peer))!==operation.windows.get(peer.id))
        throw new BridgeError('context_changed','原生窗口或续接状态已改变，请重新选择。');
      if(!source){this.assertCurrentRelationship(peer);this.assertUnbound(peer);}
      return;
    }
    if(operation.kind==='attach'&&operation.windows.has(peer.id)){
      if(this.attachWindow(peer)!==operation.windows.get(peer.id))
        throw new BridgeError('context_changed','原生窗口或当前协作关系已改变，请重新选择。');
      return;
    }
    if(!this.store.cooperationFor(peer.id))this.assertUnbound(peer);
  }
  blocksAutomaticRelationship(peer:Peer):boolean{
    return !this.store.cooperationFor(peer.id)&&(this.hasContinuationHold(peer)||!!this.unresolvedManaged(peer).length||!!this.related(peer).length);
  }
  hasContinuationHold(peer:Peer):boolean{
    const pending=this.pending()[peer.id];
    return !!(pending?.continuation&&pending.input.sessionId===peer.sessionId||this.continuationSources(peer).length);
  }
  assertCurrentRelationship(peer:Peer):void{
    this.assertNoContinuationConflict(peer.id);
    for(const current of this.store.peers()){
      const binding=this.store.bindings.current(current.id);
      if(current.id!==peer.id&&binding?.active&&!binding.transitioning&&this.continuationSources(current).some(previous=>previous.id===peer.id))
        throw new BridgeError('lineage_choice','这个窗口之前的搭档状态无法确认，请用 nxbridge pair 选择要配对的窗口。');
    }
  }
  private async registerContinuation(input:RegisterInput,window:NonNullable<ReturnType<typeof registrationWindow>>,existing:string|undefined,sources:Map<string,WindowSource>,checkDestination:(sources:Iterable<WindowSource>)=>Peer|undefined):Promise<Peer|undefined>{
    const {store}=this,home=window.configHome;
    const scope=()=>this.scope(input.host,input.cwd,home).filter(peer=>peer.id!==existing);
    const peers=scope(),before=existing?this.store.getPeer(existing):undefined,saved=before&&this.continuation(before,home);
    if(!peers.length&&!saved&&input.contextReason!=='fork')return;
    if(saved&&before?.sessionId===input.sessionId&&before.kind==='fork'&&!this.pending()[before.id]&&
      (input.host!=='codex'||saved.parents.length===1&&input.contextReason!=='fork')&&
      !this.predecessors(saved.parents,peers,home).length)
      return store.register({...input,kind:'fork',parentId:before.parentId??undefined});
    for(const peer of peers)sources.set(peer.id,this.source(peer));
    const observation=input.host==='claude'?await this.claudeLineage.observe(input,[...sources.values()].map(({peer,endpoints})=>{
      const oldPaths=endpoints.flatMap(ep=>ep.configHome&&normalizedHome(ep.configHome)===home&&ep.nativeSession?.transcriptPath?[ep.nativeSession.transcriptPath]:[]);
      const file=input.endpoint.nativeSession?.transcriptPath;
      if(file)oldPaths.push(path.join(path.dirname(file),peer.sessionId+'.jsonl'));
      return{sessionId:peer.sessionId!,transcripts:[...new Set(oldPaths)]};
    })):await codexRolloutForkParent(input);
    const joined=checkDestination(sources.values());if(joined)return joined;
    const parents=[...new Set([...(saved?.parents??[]),...observation.parents])];

    if(before&&before.sessionId!==input.sessionId&&store.hasPairHistory(before.id))return;
    if(!parents.length&&!observation.pending&&!observation.pathUnverified)return;
    const scoped=parents.length?scope():[];
    const relevant=this.predecessors(parents,scoped.filter(peer=>peer.sessionId!==input.sessionId),home);
    const candidates=relevant.flatMap(peer=>sources.get(peer.id)??[]);
    if(!relevant.length&&!observation.pending&&!observation.pathUnverified){

      if(scoped.some(peer=>peer.sessionId===input.sessionId&&store.cooperationFor(peer.id)))return;
      const peer=store.register(parents.length===1?{...input,kind:'fork',parentId:parents[0]}:input);
      store.setSetting(continuationKey(peer.id),{sessionId:input.sessionId,home,parents});
      if(existing)this.forget(existing);
      return peer;
    }
    const provisional=parents.length===1?{...input,kind:'fork' as const,parentId:parents[0]}:input;
    const chosen=before&&this.store.pairFor(before.id);
    if(chosen&&store.setting(explicitPairChoiceKey(chosen.id))===true){
      return store.transaction(()=>{
        const peer=store.register(provisional);this.forget(peer.id);
        return peer;
      });
    }
    const defer=(state:PendingWindow['state'])=>store.transaction(()=>{
      const peer=store.register(provisional);
      if(parents.length)store.setSetting(continuationKey(peer.id),{sessionId:input.sessionId,home,parents});
      this.remember(peer,provisional,state,true);
      return peer;
    });
    if(relevant.length!==1||candidates.length!==1||parents.length!==1||observation.pending||observation.pathUnverified)
      return defer(observation.pending||candidates.length!==relevant.length?'unverified':'choice');
    const source=candidates[0]!,original=this.checkSource(source),recorded=this.recordedHolders(source),oldBinding=this.recordedBinding(original);
    const others=scoped.filter(peer=>peer.sessionId===input.sessionId||this.predecessors(this.continuation(peer,home)?.parents??[],scoped,home).some(ancestor=>ancestor.id===original.id))
      .map(peer=>this.source(peer));
    const competitors=others.map(other=>this.recordedHolders(other));
    const targets=[window,...recorded.holders,...competitors.flatMap(other=>other.holders)];
    const states=await this.probe(targets);
    const restored=checkDestination(candidates);if(restored)return restored;
    this.checkSource(source);
    for(const other of others)this.checkSource(other);
    const current=scope(),matches=this.predecessors(parents,current.filter(peer=>peer.sessionId!==input.sessionId),home);
    if(matches.length!==1||matches[0]!.id!==original.id||current.some(peer=>!scoped.some(prior=>prior.id===peer.id)&&
      (peer.sessionId===input.sessionId||this.predecessors(this.continuation(peer,home)?.parents??[],current,home).some(candidate=>candidate.id===original.id))))return defer('unverified');

    if(states.length===targets.length&&states[0]==='alive'&&!states.includes('unknown')&&states.slice(1).includes('alive'))
      return defer('coexisting');
    if(this.blockedSource(original)||!oldBinding||!recorded.holders.length||recorded.unknown||competitors.some(other=>other.unknown||!other.holders.length)||
      states.length!==targets.length||states[0]!=='alive'||states.slice(1).some(state=>state!=='dead')){
      return defer('unverified');
    }

    if(original.owner==='nxbridge')return defer('choice');
    if(before&&store.hasPairHistory(before.id)){
      const peer=store.register(provisional),originalPair=store.pairFor(original.id),later=store.pairFor(peer.id);
      if(peer.host==='claude'&&originalPair&&later&&later.createdAt>=originalPair.createdAt&&store.getPeer(later.codex)?.owner==='nxbridge'&&later.codex!==originalPair.codex){
        const repair={previous_member:original.id,current_member:peer.id,original_partner:originalPair.codex,
          repair_command:'nxbridge pair --claude '+peer.id+' --codex '+originalPair.codex+' --replace'};
        store.transaction(()=>{
          store.setSetting(continuationKey(peer.id),{sessionId:input.sessionId,home,parents});
          for(const id of [original.id,peer.id,originalPair.codex])store.setSetting(repairKey(id),repair);
          this.forget(peer.id);
        });
        return peer;
      }
      return defer('choice');
    }
    return this.adoptOrWait(provisional,()=>{
      store.deactivate(original.id);store.updatePeer(original.id,{state:'offline'});
      const peer=store.adopt(original.id,provisional,existing,{continuation:true});
      store.rotateContext(peer.id,oldBinding,'fork',{continuation:true});
      store.setSetting(continuationKey(peer.id),{sessionId:input.sessionId,home,parents});
      this.forget(peer.id);
      if(existing)this.forget(existing);
      store.event('context.rejoined',{peerId:peer.id,sessionId:input.sessionId,previousSessionId:original.sessionId,mode:input.endpoint.mode});
      return peer;
    },true);
  }
  private managedSources(host:Peer['host'],sessionId:string,home:string,excluded?:string):Peer[]{
    return this.store.peersForSession(host,sessionId).filter(peer=>peer.id!==excluded&&peer.owner==='nxbridge'&&['root','fork'].includes(peer.kind)&&this.store.cooperationFor(peer.id)&&this.store.endpoints(peer.id).some(ep=>ep.configHome&&normalizedHome(ep.configHome)===home));
  }
  private adoptManaged(old:WindowSource,input:RegisterInput,existing?:string,markDaemonParent=(peer:Peer)=>peer):Peer{
    return this.adoptOrWait(input,()=>{
      this.store.deactivate(old.peer.id);this.store.updatePeer(old.peer.id,{owner:'user',state:'offline'});
      const binding=this.store.bindings.current(old.peer.id);if(binding)this.store.bindings.save({...binding,active:false});
      const peer=markDaemonParent(this.store.adopt(old.peer.id,input,existing));recordManagedAdoption(this.store,peer,input,old.endpoints.filter(ep=>ep.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0]);
      const incident=this.store.setting<any>(managedRecoveryKey(peer.id));if(incident)this.store.setSetting(managedRecoveryKey(peer.id),{...incident,state:'closed'});
      this.store.setSetting('managedSessionConflict:'+peer.id,null);if(existing)this.forget(existing);this.store.event('context.managed.rejoined',{peerId:peer.id,sessionId:input.sessionId});return peer;
    });
  }

  private async retryHeld(value:PendingWindow,current:Peer,binding?:SessionBinding):Promise<Peer|undefined>{
    const {heldBy,input}=value,window=recoveryWindow(input);
    if(!heldBy||!window||binding?.transitioning||binding?.epoch!==heldBy.bindingEpoch||current.owner!=='user'||current.state==='offline'||
      this.store.hasPairHistory(current.id)||this.blockedSource(current))return;
    const original=this.store.getPeer(heldBy.peerId);
    if(!original||original.owner!=='nxbridge'||original.sessionId!==input.sessionId||this.blockedSource(original))return;
    const old=this.source(original),target=this.source(current),ep=input.endpoint,active=target.endpoints.filter(e=>e.active);
    if(old.membership?.id!==heldBy.membership.id||old.membership.membershipId!==heldBy.membership.membershipId||
      old.membership.kind!==heldBy.membership.kind||!sameDirectory(current.cwd,input.cwd)||!sameDirectory(original.cwd,input.cwd)||
      !old.endpoints.some(e=>e.configHome&&normalizedHome(e.configHome)===window.configHome))return;
    const route=active[0];
    if(!route||active.length!==1||route.pendingContext||route.bindingEpoch!==binding?.epoch||route.epoch!==ep.epoch||
      route.mode!==ep.mode||route.address!==ep.address||route.runtimeId!==ep.runtimeId||route.pid!==window.pid||route.procStart!==window.procStart||
      !route.configHome||normalizedHome(route.configHome)!==window.configHome)return;
    const {holders,unknown}=this.recordedHolders(old);
    if(unknown||!holders.length)return;
    const [requester,...others]=await this.probe([{...window,generationFormat:route.generationFormat},...holders]);
    if(requester!=='alive'||others.length!==holders.length||others.some(state=>state!=='dead'))return;
    const source=this.currentSource(old),destination=this.currentSource(target),membership=this.store.cooperationFor(original.id);
    if(!source||!destination||source.state==='paused'&&source.pauseReason!=='restart_incomplete'||destination.state==='offline'||destination.state==='paused'||membership?.paused||
      membership?.kind!==heldBy.membership.kind||this.blockedSource(source)||this.blockedSource(destination)||!verifying(value)||
      this.pending()[current.id]?.nextAt!==value.nextAt||this.store.peersForSession(input.host,input.sessionId).some(peer=>
        peer.id!==source.id&&peer.id!==current.id&&(this.store.activeEndpoints(peer.id).length||this.store.cooperationFor(peer.id))))return;
    return this.adoptManaged(old,binding?{...input,expectedBinding:{key:binding.key,epoch:binding.epoch}}:input,current.id);
  }
  private userSources(sessionId:string,home:string,excluded?:string):Peer[]{
    return this.store.peersForSession('codex',sessionId).filter(peer=>peer.id!==excluded&&peer.owner==='user'&&['root','fork'].includes(peer.kind)&&(
      this.store.endpoints(peer.id).some(ep=>ep.configHome&&normalizedHome(ep.configHome)===home)||this.hostingHomeMatches(peer,home)));
  }
  private hostingHomeMatches(peer:Peer,home:string):boolean{
    const recorded=hostingRecord(this.store,peer)?.configHome;
    return !!recorded&&normalizedHome(recorded)===home;
  }
  private managedConflicts(peer:Peer):Peer[]{
    if(!peer.sessionId)return[];
    return this.store.faults.map('managed_conflict_scan',this.store.peersForSession(peer.host,peer.sessionId),source=>source.id,source=>this.store.setting<{memberId:string}>('managedSessionConflict:'+source.id)?.memberId===peer.id?source:undefined).filter((source):source is Peer=>!!source);
  }
  private unresolvedManaged(peer:Peer):Peer[]{
    const actual=this.managedConflicts(peer),home=this.store.endpoint(peer.id)?.configHome;
    if(actual.length||!peer.sessionId||!home)return actual;
    const normalized=normalizedHome(home),managed=this.managedSources(peer.host,peer.sessionId,normalized,peer.id);
    return peer.host==='codex'?managed.concat(this.userSources(peer.sessionId,normalized,peer.id).filter(candidate=>this.store.cooperationFor(candidate.id))):managed;
  }
  private async detach(source:WindowSource,conflict:ManagedConflict):Promise<void>{
    const id=source.peer.id,key='managedSessionConflict:'+id;
    const guard=(checkEndpoints=true)=>{
      const current=this.checkSource(source,checkEndpoints),saved=this.store.setting<ManagedConflict>(key),target=this.store.getPeer(conflict.memberId);
      if(this.blockedSource(current)||saved?.memberId!==conflict.memberId||saved.pairId!==conflict.pairId||saved.membershipId!==conflict.membershipId||saved.sessionId!==conflict.sessionId||target?.sessionId!==conflict.sessionId||this.store.cooperationFor(conflict.memberId)||windowRecoveryBlocked(this.store,conflict.memberId))
        throw new BridgeError('context_changed','停用旧观察通道前，原成员或冲突窗口已经改变。');
    };
    await this.managedConflict?.(source.peer,guard);
    guard(false);this.store.setSetting(key,{...conflict,detached:true});
  }
  status(peerId:string){
    const value=this.pending()[peerId],peer=this.store.getPeer(peerId);
    if(!peer)return;
    const proofDeadline=value?.input.sessionId===peer.sessionId?value.deadline:undefined;
    const continuation=value?.continuation===true&&value.input.sessionId===peer.sessionId;
    if(proofDeadline!==undefined&&verifying(value))return{state:'verifying' as const,proofDeadline,continuation};
    if(continuation||this.continuationSources(peer).length||this.related(peer).length||this.unresolvedManaged(peer).length)
      return{state:'needs_choice' as const,proofDeadline,continuation};
  }
  related(peer:Peer){return peer.sessionId?this.store.bindings.related(peer.host,peer.sessionId,peer.id,{inactive:peer.host==='claude'}):[];}

  establishedWindow(input:RegisterInput):EstablishedWindow|null{
    if(input.host!=='codex'||input.endpoint.mode!=='embedded'||input.endpoint.daemon)return null;
    const window=registrationWindow(input),binding=window&&this.store.bindings.get(windowKey(window));
    if(!binding?.active)return null;
    const peer=this.store.getPeer(binding.peerId),membership=this.store.cooperationFor(binding.peerId);
    if(peer?.owner!=='user'||!membership)return null;
    return{binding,peer,membership,pending:!!this.pending()[peer.id]};
  }
  async register(input:RegisterInput,options:WindowRegistrationOptions={}):Promise<Peer>{
    const established=options.established===undefined?this.establishedWindow(input):options.established;
    let managedUnverified=false;

    const checkManaged=input.host==='codex'&&options.managedCodexChecked?undefined:this.managedRejoin;
    options.afterReturn?.();
    if(checkManaged){
      try{const rejoined=await checkManaged(input,options.afterReturn);if(rejoined)return rejoined;}
      catch(error){if(!(error instanceof BridgeError)||error.code!=='managed_proof_unverified')throw error;managedUnverified=true;}
      options.afterReturn?.();
    }
    if(input.kind==='subagent'||input.kind==='unknown')return this.store.register(input);
    const endpoint=input.endpoint,window=recoveryWindow(input);if(!window)return this.store.register(input);
    const key=windowKey(window),known=established?.binding??this.store.bindings.get(key),provisional=this.store.setting<{peerId:string;confirmed?:boolean}>('pendingCodex:'+key);
    if(known&&!known.active&&known.sessionId===input.sessionId){
      const inherited=this.store.getPeer(known.peerId);
      if(inherited&&inherited.sessionId!==input.sessionId&&this.continuation(inherited,window.configHome))
        throw new BridgeError('stale_context','原操作所属上下文已经改变。');
    }
    const existing=known?.active?known.peerId:provisional?.peerId??this.store.peersForSession(input.host,input.sessionId).find(peer=>
      this.store.endpoints(peer.id).some(ep=>ep.pid===window.pid&&ep.procStart===window.procStart&&ep.configHome&&normalizedHome(ep.configHome)===window.configHome&&ep.address===endpoint.address))?.id;
    const membership=established?.membership??(existing?this.store.cooperationFor(existing):undefined);
    const destination=established?.peer??(existing?this.store.getPeer(existing):undefined);
    const changedContext=()=>new RegistrationRace('context_changed','恢复核验期间新窗口上下文已经改变。');
    const checkDestination=(sources:Iterable<WindowSource>)=>{
      options.afterReturn?.();
      const current=this.store.bindings.get(key);
      const changed=current?.active!==known?.active||current?.epoch!==known?.epoch||current?.peerId!==known?.peerId||current?.sessionId!==known?.sessionId||current?.transitioning!==known?.transitioning;


      if(!established&&changed&&current?.active&&!current.transitioning&&current.sessionId===input.sessionId&&!input.expectedBinding&&
        (input.boundaryStartedAt===undefined||this.store.bindings.acceptsBoundary(current,input.sessionId,input.boundaryStartedAt,input.contextStart))&&
        (!known?.active||known.peerId!==current.peerId&&known.sessionId===input.sessionId)){
        const source=Array.from(sources).find(row=>row.peer.id===current.peerId),joined=this.store.getPeer(current.peerId);
        const sameMember=source?source.peer.sessionId===input.sessionId||joined&&this.continuation(joined,window.configHome)?.parents.includes(source.peer.sessionId!):
          destination?destination.id===current.peerId&&destination.owner==='user'&&sameDirectory(destination.cwd,input.cwd)&&
            (destination.sessionId===input.sessionId||destination.sessionId===null&&provisional?.peerId===destination.id):
            current.firstInWindow&&!this.store.hasPairHistory(current.peerId)&&this.pending()[current.peerId]?.input.sessionId===input.sessionId;
        if(sameMember&&joined&&joined.host===input.host&&joined.owner==='user'&&joined.sessionId===input.sessionId&&
          sameDirectory(joined.cwd,input.cwd)&&memberEnabled(this.store,joined)&&this.store.membershipMatches(joined.id,source?source.membership:membership)&&
          this.store.activeEndpoints(joined.id).some(ep=>ep.bindingEpoch===current.epoch&&ep.mode===endpoint.mode&&ep.address===endpoint.address&&ep.pid===window.pid&&ep.procStart===window.procStart))
          return joined;
      }
      const peer=existing?this.store.getPeer(existing):undefined;
      if((known?.active||current?.active)&&changed||existing&&(!peer||peer.sessionId!==destination?.sessionId||
        peer.owner!==destination?.owner||!memberEnabled(this.store,peer)||!this.store.membershipMatches(existing,membership)))throw changedContext();
      const older=established&&input.boundaryStartedAt!==undefined&&input.boundaryStartedAt<(current?.codexRegistrationAt??0);
      if(peer&&(peer.cwd!==destination?.cwd||established&&(older||peer.name!==destination?.name||peer.permission!==destination?.permission))){

        if(established&&!established.pending&&!this.pending()[peer.id]&&(!provisional||provisional.confirmed)&&
          current?.active&&!current.transitioning&&current.key===key&&current.sessionId===input.sessionId&&peer.sessionId===input.sessionId&&
          peer.host===input.host&&(peer.kind==='root'||peer.kind==='fork')&&
          (input.kind!=='fork'||peer.kind==='fork'&&(!input.parentId||input.parentId===peer.parentId))&&
          !input.contextStart&&(!input.contextReason||input.contextReason==='unknown')&&!input.expectedContextRecovery&&
          (!input.expectedBinding||input.expectedBinding.key===key&&input.expectedBinding.epoch===current.epoch)&&
          (input.boundaryStartedAt===undefined||this.store.bindings.acceptsBoundary(current,input.sessionId,input.boundaryStartedAt))&&
          this.store.activeEndpoints(peer.id).some(ep=>!ep.pendingContext&&ep.bindingEpoch===current.epoch&&ep.mode===endpoint.mode&&
            ep.address===endpoint.address&&ep.pid===window.pid&&ep.procStart===window.procStart))return peer;
        throw changedContext();
      }
    };
    if(established&&(options.established||checkManaged)){
      const current=checkDestination([]);if(current)return current;
    }
    const waiting=existing?this.pending()[existing]:undefined;
    const daemonParent=input.host==='codex'&&endpoint.daemon&&options.daemonForkParent!==input.sessionId?options.daemonForkParent:undefined;
    const markDaemonParent=(peer:Peer)=>{
      if(!daemonParent)return peer;
      const link=this.continuation(peer,window.configHome);
      if(!link||link.parents.length!==1||link.parents[0]!==daemonParent)
        this.store.setSetting(continuationKey(peer.id),{sessionId:input.sessionId,home:window.configHome,parents:[daemonParent]});
      return peer;
    };
    if(daemonParent)input={...input,kind:'fork',parentId:daemonParent};
    const registerCurrent=()=>!daemonParent&&destination?.pauseReason!=='restart_incomplete'?this.store.register(input):this.store.transaction(()=>{
      const peer=markDaemonParent(this.store.register(input));
      return reconcileUserRestart(this.store,peer,input.state);
    });
    if(waiting?.heldBy&&waiting.input.sessionId===input.sessionId&&verifying(waiting)&&!membership){
      const peer=registerCurrent();
      const all=this.pending();all[peer.id]={...waiting,input,state:managedUnverified?'choice':'unverified'};this.store.setSetting(stateKey,all);
      return peer;
    }
    if(waiting?.continuation&&waiting.input.sessionId===input.sessionId&&waiting.nextAt>Date.now())return this.store.register({...input,kind:destination?.kind,parentId:destination?.parentId??undefined});
    if(nativeForkSession.test(input.sessionId)&&(input.host==='claude'||input.host==='codex'&&!endpoint.daemon&&endpoint.mode==='embedded'&&endpoint.processKind!=='app-server')&&
      (!destination||destination.sessionId===input.sessionId||!this.store.hasPairHistory(destination.id))){
      const sources=new Map<string,WindowSource>();
      const continued=await this.registerContinuation(input,window,existing,sources,checkDestination);
      if(continued)return continued;
      const joined=checkDestination(sources.values());if(joined)return joined;
    }
    if(existing&&this.store.cooperationFor(existing))return registerCurrent();

    if(existing&&this.store.hasPairHistory(existing)){
      if(known?.active&&known.sessionId!==input.sessionId&&input.contextStart&&input.contextReason==='switch'&&
        this.acquireSwitch&&this.store.setting('takeover:'+existing)){
        return this.acquireSwitch(existing,()=>{
          const joined=checkDestination([]);if(joined)return joined;
          this.forget(existing);return registerCurrent();
        });
      }
      this.forget(existing);return registerCurrent();
    }
    if(input.host==='codex'){

      let prior=this.userSources(input.sessionId,window.configHome,existing);
      const paired=prior.filter(peer=>this.store.cooperationFor(peer.id));if(paired.length)prior=paired;
      if(prior.length===1){
        const old=prior[0]!,source=this.source(old),holder=this.sessionState?await this.sessionState(old):undefined,newState=(await this.probe([window]))[0];
        const joined=checkDestination([source]);if(joined)return joined;
        this.checkSource(source);
        const ended=!this.store.bindings.current(old.id)&&this.store.bindings.all().some(b=>b.peerId===old.id&&!b.active&&b.sessionId===input.sessionId);
        if(!this.blockedSource(old)&&sameDirectory(old.cwd,input.cwd)&&newState==='alive'&&(holder==='dead'||!this.sessionState&&ended)){
          return this.store.transaction(()=>{
            this.store.deactivate(old.id);const binding=this.store.bindings.current(old.id);if(binding)this.store.bindings.save({...binding,active:false});
            this.store.updatePeer(old.id,{state:'offline'});
            const peer=this.store.adopt(old.id,input,existing),record=hostingRecord(this.store,peer);if(record)writeHosting(this.store,peer,{released:false,phase:undefined,reason:undefined,userStep:undefined,verified:true});
            this.rejoinedContext(peer,binding??this.recordedBinding(old));
            this.store.event('context.rejoined',{peerId:peer.id,sessionId:input.sessionId,mode:input.endpoint.mode});return markDaemonParent(peer);
          });
        }
        if(source.membership){
          const peer=registerCurrent(),reason=sameDirectory(old.cwd,input.cwd)?'holder_unknown':'cwd_mismatch';
          const blocked=this.blockedSource(old);
          if(!blocked)this.store.setSetting('managedSessionConflict:'+old.id,{memberId:peer.id,sessionId:input.sessionId,pairId:source.membership.id,membershipId:source.membership.membershipId,input,detached:true,reason,previousCwd:old.cwd,cwd:input.cwd});
          this.remember(peer,input,blocked&&!managedUnverified?'unverified':'choice',false,managedUnverified?undefined:source);return peer;
        }
      }
    }
    const managed=this.managedSources(input.host,input.sessionId,window.configHome,existing);
    if(managed.length){
      const candidates=managed.map(peer=>this.source(peer)),recorded=candidates.map(row=>this.recordedHolders(row));

      const holders=recorded.flatMap(row=>row.holders);
      const states=await this.probe([{...window,generationFormat:endpoint.generationFormat},...holders]),native=states.slice(1);
      const joined=checkDestination(candidates);if(joined)return joined;
      for(const candidate of candidates)this.checkSource(candidate);
      const blocked=managedUnverified||candidates.some(row=>this.blockedSource(row.peer));
      const unknown=native.length!==holders.length||recorded.some(row=>row.unknown||!row.holders.length)||states.includes('unknown');
      if(candidates.length===1&&!blocked&&!unknown&&states[0]==='alive'&&native.every(state=>state==='dead'))
        return this.adoptManaged(candidates[0]!,input,existing,markDaemonParent);
      const peer=registerCurrent();
      const held=blocked&&candidates.some(row=>windowRecoveryBlocked(this.store,row.peer.id));
      this.remember(peer,input,held&&(managedUnverified||candidates.length!==1)?'choice':unknown||blocked?'unverified':'choice',
        false,!managedUnverified&&candidates.length===1?candidates[0]:undefined);
      if(!blocked)for(const old of candidates){
        this.checkSource(old);if(this.blockedSource(old.peer))continue;
        const previous=this.store.setting<ManagedConflict>('managedSessionConflict:'+old.peer.id),priorWindow=previous?.detached===true?recoveryWindow(previous.input):undefined;
        const detached=previous?.detached===true&&previous.memberId===peer.id&&previous.sessionId===input.sessionId&&previous.pairId===old.membership?.id&&previous.membershipId===old.membership?.membershipId&&priorWindow!==undefined&&windowKey(priorWindow)===key;
        const conflict:ManagedConflict={memberId:peer.id,sessionId:input.sessionId,pairId:old.membership!.id,membershipId:old.membership!.membershipId,input,detached};
        this.store.setSetting('managedSessionConflict:'+old.peer.id,conflict);
        if(!detached)await this.detach(old,conflict);
      }
      return peer;
    }
    if(input.endpoint.daemon){

      const ended=[...new Set(this.store.bindings.all().filter(value=>!value.active&&value.threadId===input.sessionId&&value.host===input.host&&normalizedHome(value.configHome)===window.configHome).map(value=>value.peerId))]
        .filter(id=>!this.store.bindings.current(id)&&this.store.getPeer(id)?.sessionId===input.sessionId&&!this.blockedSource(this.store.peer(id)));
      const active=this.store.bindings.related(input.host,input.sessionId,existing).filter(binding=>normalizedHome(binding.configHome)===window.configHome);
      if(ended.length===1&&!active.length)return this.store.transaction(()=>{
        const old=this.recordedBinding(this.store.peer(ended[0]!)),peer=this.store.adopt(ended[0]!,input,existing);
        this.rejoinedContext(peer,old);return markDaemonParent(peer);
      });
      if(!active.length)return registerCurrent();
    }
    const related=this.store.bindings.related(input.host,input.sessionId,existing,{inactive:input.host==='claude'}).filter(binding=>input.host!=='codex'&&!input.endpoint.daemon||normalizedHome(binding.configHome)===window.configHome);
    if(!related.length){if(existing)this.forget(existing);return registerCurrent();}
    const prior=existing?this.pending()[existing]:undefined;
    if(prior&&prior.input.sessionId===input.sessionId&&prior.nextAt>Date.now())return registerCurrent();
    const sources=related.map(binding=>this.source(this.store.peer(binding.peerId))),losses=sources.map(source=>pairLoss(this.store,source.peer)?.id);
    const holders=related.length===1&&!related[0]!.active?this.recordedHolders(sources[0]!):undefined;
    const targets=[{...window,generationFormat:endpoint.generationFormat},...(holders?.holders??related)];
    const states=await this.probe(targets);
    const joined=checkDestination(sources);if(joined)return joined;
    const unknown=holders?.unknown||states.length!==targets.length||states.includes('unknown');
    if(related.length===1&&!unknown&&states[0]==='alive'&&states.length>1&&states.slice(1).every(state=>state==='dead')){
      const old=related[0]!;
      return this.adoptOrWait(input,()=>{
        const current=this.checkSource(sources[0]!);
        if(this.store.claudeRetirement(current.id)||windowRecoveryBlocked(this.store,current.id)){
          const peer=this.store.register(input);this.remember(peer,input,'unverified',false,sources[0]);return peer;
        }
        if(this.blockedSource(current)||pairLoss(this.store,current)?.id!==losses[0])throw new RegistrationRace('context_changed','恢复核验期间会话或配对已改变，未迁移成员。');
        this.store.updatePeer(old.peerId,{state:'offline'});

        this.store.deactivate(old.peerId);
        const peer=this.store.adopt(old.peerId,input,existing);
        this.rejoinedContext(peer,old);
        if(existing)this.forget(existing);
        this.store.event('context.rejoined',{peerId:peer.id,sessionId:input.sessionId,oldWindow:old.key,window:key,configHomeChanged:normalizedHome(old.configHome)!==window.configHome});
        return markDaemonParent(peer);
      });
    }
    const peer=registerCurrent();
    this.remember(peer,input,related.length===1&&unknown?'unverified':'choice',false,sources.length===1?sources[0]:undefined);
    return peer;
  }
  private rejoinedContext(peer:Peer,old:SessionBinding|undefined):void{
    const current=this.store.bindings.current(peer.id);
    if(!old||!current||old.epoch===current.epoch)return;
    if(old.sessionId===peer.sessionId)this.store.rotateContext(peer.id,old,'unknown',{continuation:true});
    else this.store.rotateContext(peer.id,old,'switch');
  }
  hold(input:SendIntent,config:BridgeConfig,allowChoice=false):unknown|undefined{
    const peer=this.store.resolve(input.actor);if(!peer||this.store.cooperationFor(peer.id))return;
    const managed=this.unresolvedManaged(peer),pending=this.pending()[peer.id];
    const reason=pending?.input.sessionId===peer.sessionId&&verifying(pending)?'lineage_unverified':'lineage_choice';
    const recoveryChoice=allowChoice&&input.actor.binding&&!input.actor.via?this.recoveryChoice(peer):undefined;
    const hold=(predecessor?:Peer)=>{
      const cooperation=predecessor?this.store.cooperationFor(predecessor.id):undefined;
      const id=cooperation?.id??(predecessor?pairLoss(this.store,predecessor)?.pair_id:undefined);
      return this.store.selections.create(peer,input.actor,config,input,reason,pending?.deadline,id,cooperation?.membershipId??undefined,recoveryChoice);
    };
    const lineage=this.continuationSources(peer);
    if(lineage.length||pending?.continuation&&pending.input.sessionId===peer.sessionId)return hold(lineage.length===1?lineage[0]:undefined);
    if(managed.length)return hold(managed.length===1?managed[0]:undefined);
    const related=this.related(peer);if(!related.length)return;
    return hold(related.length===1?this.store.peer(related[0]!.peerId):undefined);
  }
  assertUnbound(peer:Peer):void{
    const pending=this.pending()[peer.id];
    if(pending?.continuation&&pending.input.sessionId===peer.sessionId&&verifying(pending))
      throw new BridgeError('lineage_unverified',LINEAGE_DRAFT_HELD);
    if(this.unresolvedManaged(peer).length)throw new BridgeError('lineage_choice','原后台仍有同一会话，请先选择继续使用哪个窗口。');
    if(pending?.continuation&&pending.input.sessionId===peer.sessionId||this.continuationSources(peer).length||this.related(peer).length)
      throw new BridgeError('lineage_choice','这个窗口之前的搭档状态无法确认，请用 nxbridge pair 选择要配对的窗口。');
  }
  async retry(send:(input:SendIntent,selectionId:string)=>unknown):Promise<void>{
    const conflictFamily='managedSessionConflict',stagePrefix='managed_conflict:';
    const conflictKeys=new Set(this.store.settingKeys(conflictFamily));

    for(const {stage} of this.store.faults.status())if(stage.startsWith(stagePrefix))
      conflictKeys.add(conflictFamily+':'+stage.slice(stagePrefix.length));
    for(const key of conflictKeys){
      const id=key.slice(conflictFamily.length+1);
      await this.store.faults.run(stagePrefix+id,async()=>{
      const conflict=this.store.setting<ManagedConflict>(key),peer=conflict&&this.store.getPeer(id);if(!conflict||!peer)return;
      const room=this.store.cooperationFor(peer.id);
      if(room?.id!==conflict.pairId||conflict.membershipId!==undefined&&room?.membershipId!==conflict.membershipId){this.store.setSetting(key,null);return;}
      const member=this.store.getPeer(conflict.memberId);
      if(!member){if(!this.store.hasPeer(conflict.memberId)){this.store.setSetting(key,null);this.store.event('context.managed.conflict_forgotten',{peerId:peer.id,memberId:conflict.memberId,reason:'peer_missing'});}return;}
      const source=this.source(peer),target=this.source(member),endpoints=target.endpoints.filter(ep=>ep.active||ep.pid&&ep.procStart);
      const states=this.sessionState?[await this.sessionState(member)]:await this.probe(endpoints.map(ep=>({pid:ep.pid??0,procStart:ep.procStart??'',generationFormat:ep.generationFormat})));
      const latest=this.store.setting<ManagedConflict>(key),current=this.currentSource(source);
      if(states.length&&states.every(state=>state==='dead')&&current&&!this.blockedSource(current)&&this.currentSource(target)&&latest?.memberId===conflict.memberId&&latest.pairId===conflict.pairId&&latest.membershipId===conflict.membershipId&&latest.sessionId===conflict.sessionId){
        this.store.setSetting(key,null);this.store.updatePeer(peer.id,{state:'offline'});this.store.event('context.managed.conflict_ended',{peerId:peer.id,memberId:conflict.memberId});
      }
      });
    }
    for(const id of Object.keys(this.pending())){
      await this.store.faults.run('window_recovery:'+id,async()=>{
      const value=this.pending()[id];if(!value)return;
      const current=this.store.getPeer(value.peerId);
      if(!current){if(!this.store.hasPeer(value.peerId))this.forget(value.peerId);return;}
      if(current.sessionId!==value.input.sessionId||!value.continuation&&this.store.cooperationFor(value.peerId)){this.forget(value.peerId);return;}
      if(!memberEnabled(this.store,current))return;
      const window=registrationWindow(value.input),binding=window&&this.store.bindings.get(windowKey(window));
      if(window&&(!binding?.active||binding.peerId!==value.peerId||binding.sessionId!==value.input.sessionId)){this.forget(value.peerId);return;}

      if(!verifying(value)&&(value.modWait||!value.continuation||value.state==='choice')||value.nextAt>Date.now())return;
        if(value.heldBy){
          value.nextAt=Date.now()+proofRetryMs;
          this.store.setSetting(stateKey,{...this.pending(),[id]:value});
        }
        const peer=value.heldBy?await this.retryHeld(value,current,binding):await this.register({...value.input,...(binding?{expectedBinding:{key:binding.key,epoch:binding.epoch}}:{})});

        if(value.modWait&&peer?.id===id){
          const pending=this.pending()[id];
          if(pending?.modWait&&pending.nextAt===value.nextAt&&pending.deadline===value.deadline)this.forget(id);
        }
        if(peer&&peer.id!==value.peerId){this.forget(value.peerId);this.store.selections.resumeHeld(peer.id,send);}
      });
    }
  }
}
