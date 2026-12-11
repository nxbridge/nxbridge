import type { Store } from '../../storage/store.js';
import { codexIsAppServer, processIdentity, probeProcesses } from '../../process/process.js';
import { normalizedHome, registrationWindow, windowKey } from '../../integration/hooks/session-bindings.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {type BridgeConfig,type Endpoint,type Peer,type RegisterInput} from '../../types.js';
import type { SendIntent } from '../pairing/pair-selection.js';
import { pairLoss } from '../pairing/pair-loss.js';
import { managedRecoveryKey, type ManagedIncident } from './managed-recovery.js';
import { codexRecycleFenced } from './codex-recycle.js';
import { recordManagedAdoption } from './takeover.js';
import { hostingRecord, writeHosting } from './session-hosting.js';
import {sameDirectory} from '../../shared/files.js';
import {memberEnabled} from '../member-control.js';

interface PendingWindow {peerId:string;input:RegisterInput;state:'unverified'|'choice';deadline:number;nextAt:number}
interface WindowSource {peer:Peer;membership?:ReturnType<Store['cooperationFor']>;endpoints:Endpoint[];binding?:string;hostingHome?:string}
interface ManagedConflict {memberId:string;sessionId:string;pairId:string;input:RegisterInput;detached:boolean;reason?:string}
function recoveryWindow(input:RegisterInput){
  const endpoint=input.endpoint;
  return registrationWindow(input)??(endpoint.mode==='app-server'&&endpoint.pid&&endpoint.procStart&&endpoint.configHome?{host:input.host,configHome:normalizedHome(endpoint.configHome),pid:endpoint.pid,procStart:endpoint.procStart}:undefined);
}
const stateKey='windowRecoveryPending';
const proofWindowMs=60000,proofRetryMs=5000;
const verifying=(value:PendingWindow|undefined)=>value?.state==='unverified'&&Date.now()<value.deadline;
const endpointIdentity=(endpoints:Endpoint[])=>JSON.stringify(endpoints.map(e=>JSON.stringify([e.epoch,e.mode,e.processKind,e.address,e.pid,e.procStart,e.configHome,e.runtimeId,e.active,e.bindingEpoch,e.pendingContext,e.native?.pid,e.native?.procStart,e.daemon?.rootSessionId])).sort());


export class WindowRecovery {
  constructor(private store:Store,private probe=probeProcesses,private managedConflict?:(peer:Peer,guard:()=>void)=>Promise<void>,private sessionState?:(peer:Peer)=>Promise<'alive'|'dead'|'unknown'>,private managedRejoin?:(input:RegisterInput)=>Peer|undefined|Promise<Peer|undefined>){}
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
    if(!current)throw new BridgeError('context_changed','恢复核验期间原成员、配对或原生端点已经改变。');
    return current;
  }
  private blockedSource(peer:Peer):boolean{
    const incident=this.store.setting<ManagedIncident>(managedRecoveryKey(peer.id)),lease=this.store.setting<{adopted?:unknown}>('takeover:'+peer.id);
    const phase=hostingRecord(this.store,peer)?.phase;
    return !!this.store.claudeRetirement(peer.id)||phase==='adopting'||phase==='releasing'||codexRecycleFenced(incident)||incident?.state==='recovering'||incident?.state==='unknown'||!!lease&&!lease.adopted;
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
          store.transaction(()=>{const latest=this.checkSource(source),binding=store.bindings.activate({host:latest.host,configHome:endpoint.configHome!,pid:identity.pid,procStart:identity.startedAt},latest.id,latest.sessionId!,'legacy verified window');store.saveEndpoint({...endpoint,bindingEpoch:binding.epoch});});
        }catch(error){store.event('context.backfill.unverified',{peerId:peer.id,error:describeError(error)});}
      }
    });
  }
  private pending():Record<string,PendingWindow>{return this.store.setting(stateKey)??{};}
  private forget(id:string):void{const all=this.pending();if(all[id]){delete all[id];this.store.setSetting(stateKey,all);}}
  private remember(peer:Peer,input:RegisterInput,state:PendingWindow['state']):void{
    const all=this.pending(),prior=all[peer.id],now=Date.now();
    all[peer.id]={peerId:peer.id,input,state,deadline:prior?.input.sessionId===input.sessionId?prior.deadline:now+proofWindowMs,nextAt:now+proofRetryMs};
    this.store.setSetting(stateKey,all);
  }
  private managedSources(host:Peer['host'],sessionId:string,home:string,excluded?:string):Peer[]{
    return this.store.peersForSession(host,sessionId).filter(peer=>peer.id!==excluded&&peer.owner==='nxbridge'&&['root','fork'].includes(peer.kind)&&this.store.cooperationFor(peer.id)&&this.store.endpoints(peer.id).some(ep=>ep.configHome&&normalizedHome(ep.configHome)===home));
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
      if(this.blockedSource(current)||saved?.memberId!==conflict.memberId||saved.pairId!==conflict.pairId||saved.sessionId!==conflict.sessionId||target?.sessionId!==conflict.sessionId||this.store.cooperationFor(conflict.memberId))
        throw new BridgeError('context_changed','停用旧观察通道前，原成员或冲突窗口已经改变。');
    };
    await this.managedConflict?.(source.peer,guard);
    guard(false);this.store.setSetting(key,{...conflict,detached:true});
  }
  status(peerId:string):unknown{
    const value=this.pending()[peerId],peer=this.store.getPeer(peerId);
    if(!peer)return;
    const proofDeadline=value?.input.sessionId===peer.sessionId?value.deadline:undefined;
    if(proofDeadline!==undefined&&verifying(value))return{state:'verifying',proofDeadline};
    if(this.related(peer).length||this.unresolvedManaged(peer).length)return{state:'needs_choice',proofDeadline};
  }
  related(peer:Peer){return peer.sessionId?this.store.bindings.related(peer.host,peer.sessionId,peer.id):[];}
  async register(input:RegisterInput,options:{managedCodexChecked?:boolean}={}):Promise<Peer>{
    let managedUnverified=false;

    if(this.managedRejoin&&!(input.host==='codex'&&options.managedCodexChecked)){try{const rejoined=await this.managedRejoin(input);if(rejoined)return rejoined;}catch(error){if(!(error instanceof BridgeError)||error.code!=='managed_proof_unverified')throw error;managedUnverified=true;}}
    if(input.kind==='subagent'||input.kind==='unknown')return this.store.register(input);
    const endpoint=input.endpoint,window=recoveryWindow(input);if(!window)return this.store.register(input);
    const key=windowKey(window),known=this.store.bindings.get(key),provisional=this.store.setting<{peerId:string}>('pendingCodex:'+key);
    const exact=this.store.peers().find(peer=>peer.host===input.host&&peer.sessionId===input.sessionId&&this.store.endpoints(peer.id).some(ep=>ep.pid===window.pid&&ep.procStart===window.procStart&&ep.configHome&&normalizedHome(ep.configHome)===window.configHome&&ep.address===endpoint.address));
    const existing=known?.active?known.peerId:provisional?.peerId??exact?.id;
    const checkDestination=()=>{
      const current=this.store.bindings.get(key);
      const changed=current?.active!==known?.active||current?.epoch!==known?.epoch||current?.peerId!==known?.peerId||current?.transitioning!==known?.transitioning;
      if((known?.active||current?.active)&&changed||existing&&this.store.cooperationFor(existing))
        throw new BridgeError('context_changed','恢复核验期间新窗口上下文已经改变。');
    };
    if(existing&&this.store.cooperationFor(existing))return this.store.register(input);

    if(existing&&this.store.hasPairHistory(existing)){this.forget(existing);return this.store.register(input);}
    if(input.host==='codex'){

      let prior=this.userSources(input.sessionId,window.configHome,existing);
      const paired=prior.filter(peer=>this.store.cooperationFor(peer.id));if(paired.length)prior=paired;
      if(prior.length===1){
        const old=prior[0]!,source=this.source(old),holder=this.sessionState?await this.sessionState(old):undefined,newState=(await this.probe([window]))[0];
        checkDestination();this.checkSource(source);
        const ended=!this.store.bindings.current(old.id)&&this.store.bindings.all().some(b=>b.peerId===old.id&&!b.active&&b.sessionId===input.sessionId);
        if(!this.blockedSource(old)&&sameDirectory(old.cwd,input.cwd)&&newState==='alive'&&(holder==='dead'||!this.sessionState&&ended)){
          return this.store.transaction(()=>{
            this.store.deactivate(old.id);const binding=this.store.bindings.current(old.id);if(binding)this.store.bindings.save({...binding,active:false});
            this.store.updatePeer(old.id,{state:'offline'});
            const peer=this.store.adopt(old.id,input,existing),record=hostingRecord(this.store,peer);if(record)writeHosting(this.store,peer,{released:false,phase:undefined,reason:undefined,userStep:undefined,verified:true});
            this.store.event('context.rejoined',{peerId:peer.id,sessionId:input.sessionId,mode:input.endpoint.mode});return peer;
          });
        }
        if(source.membership){
          const peer=this.store.register(input),reason=sameDirectory(old.cwd,input.cwd)?'holder_unknown':'cwd_mismatch';
          const blocked=this.blockedSource(old);
          if(!blocked)this.store.setSetting('managedSessionConflict:'+old.id,{memberId:peer.id,sessionId:input.sessionId,pairId:source.membership.id,input,detached:true,reason,previousCwd:old.cwd,cwd:input.cwd});
          this.remember(peer,input,blocked?'unverified':'choice');return peer;
        }
      }
    }
    const managed=this.managedSources(input.host,input.sessionId,window.configHome,existing);
    if(managed.length){
      const candidates=managed.map(peer=>this.source(peer)),endpoints=candidates.flatMap(row=>row.endpoints);

      const holders=endpoints.filter(ep=>ep.pid&&ep.procStart).map(ep=>({pid:ep.pid!,procStart:ep.procStart!}));
      const states=await this.probe([window,...holders]),native=states.slice(1);
      checkDestination();for(const candidate of candidates)this.checkSource(candidate);
      const blocked=managedUnverified||candidates.some(row=>this.blockedSource(row.peer));
      const unknown=!native.length||endpoints.some(ep=>ep.active&&(!ep.pid||!ep.procStart))||states.includes('unknown');
      if(candidates.length===1&&!blocked&&!unknown&&states[0]==='alive'&&native.every(state=>state==='dead')){
        const old=candidates[0]!;
        return this.store.transaction(()=>{
          this.store.deactivate(old.peer.id);this.store.updatePeer(old.peer.id,{owner:'user',state:'offline'});
          const binding=this.store.bindings.current(old.peer.id);if(binding)this.store.bindings.save({...binding,active:false});
          const peer=this.store.adopt(old.peer.id,input,existing);recordManagedAdoption(this.store,peer,input,old.endpoints.filter(ep=>ep.mode==='app-server').sort((a,b)=>b.seenAt-a.seenAt)[0]);
          const incident=this.store.setting<any>(managedRecoveryKey(peer.id));if(incident)this.store.setSetting(managedRecoveryKey(peer.id),{...incident,state:'closed'});
          this.store.setSetting('managedSessionConflict:'+peer.id,null);if(existing)this.forget(existing);this.store.event('context.managed.rejoined',{peerId:peer.id,sessionId:input.sessionId});return peer;
        });
      }
      const peer=this.store.register(input);this.remember(peer,input,unknown||blocked?'unverified':'choice');
      if(!blocked)for(const old of candidates){
        this.checkSource(old);if(this.blockedSource(old.peer))continue;
        const previous=this.store.setting<ManagedConflict>('managedSessionConflict:'+old.peer.id),priorWindow=previous?.detached===true?recoveryWindow(previous.input):undefined;
        const detached=previous?.detached===true&&previous.memberId===peer.id&&previous.sessionId===input.sessionId&&previous.pairId===old.membership?.id&&priorWindow!==undefined&&windowKey(priorWindow)===key;
        const conflict:ManagedConflict={memberId:peer.id,sessionId:input.sessionId,pairId:old.membership!.id,input,detached};
        this.store.setSetting('managedSessionConflict:'+old.peer.id,conflict);
        if(!detached)await this.detach(old,conflict);
      }
      return peer;
    }
    if(input.endpoint.daemon){

      const ended=[...new Set(this.store.bindings.all().filter(value=>!value.active&&value.threadId===input.sessionId&&value.host===input.host&&normalizedHome(value.configHome)===window.configHome).map(value=>value.peerId))]
        .filter(id=>!this.store.bindings.current(id)&&this.store.getPeer(id)?.sessionId===input.sessionId&&!this.blockedSource(this.store.peer(id)));
      const active=this.store.bindings.related(input.host,input.sessionId,existing).filter(binding=>normalizedHome(binding.configHome)===window.configHome);
      if(ended.length===1&&!active.length)return this.store.adopt(ended[0]!,input,existing);
      if(!active.length)return this.store.register(input);
    }
    const related=this.store.bindings.related(input.host,input.sessionId,existing).filter(binding=>input.host!=='codex'&&!input.endpoint.daemon||normalizedHome(binding.configHome)===window.configHome);
    if(!related.length){if(existing)this.forget(existing);return this.store.register(input);}
    const prior=existing?this.pending()[existing]:undefined;
    if(prior&&prior.input.sessionId===input.sessionId&&prior.nextAt>Date.now())return this.store.register(input);
    const sources=related.map(binding=>this.source(this.store.peer(binding.peerId))),losses=sources.map(source=>pairLoss(this.store,source.peer)?.id),states=await this.probe([window,...related]);
    if(related.length===1&&states[0]==='alive'&&states[1]==='dead'){
      const old=related[0]!;
      return this.store.transaction(()=>{
        const now=this.store.bindings.get(key);
        if(now?.active&&now.peerId===old.peerId&&now.sessionId===input.sessionId)return this.store.register(input);
        checkDestination();
        const current=this.checkSource(sources[0]!);
        if(this.store.claudeRetirement(current.id)){
          const peer=this.store.register(input);this.remember(peer,input,'unverified');return peer;
        }
        if(this.blockedSource(current)||pairLoss(this.store,current)?.id!==losses[0])throw new BridgeError('context_changed','恢复核验期间会话或配对已改变，未迁移成员。');
        this.store.updatePeer(old.peerId,{state:'offline'});

        this.store.deactivate(old.peerId);
        const peer=this.store.adopt(old.peerId,input,existing);
        if(existing)this.forget(existing);
        this.store.event('context.rejoined',{peerId:peer.id,sessionId:input.sessionId,oldWindow:old.key,window:key,configHomeChanged:old.configHome!==window.configHome});
        return peer;
      });
    }
    checkDestination();
    const peer=this.store.register(input);
    this.remember(peer,input,related.length===1&&(states[0]==='unknown'||states[1]==='unknown')?'unverified':'choice');
    return peer;
  }
  hold(input:SendIntent,config:BridgeConfig):unknown|undefined{
    const peer=this.store.resolve(input.actor);if(!peer||this.store.cooperationFor(peer.id))return;
    const managed=this.unresolvedManaged(peer),pending=this.pending()[peer.id];
    const reason=pending?.input.sessionId===peer.sessionId&&verifying(pending)?'lineage_unverified':'lineage_choice';
    if(managed.length)return this.store.selections.create(peer,input.actor,config,input,reason,pending?.deadline,managed.length===1?this.store.pairFor(managed[0]!.id)?.id:undefined);
    const related=this.related(peer);if(!related.length)return;
    return this.store.selections.create(peer,input.actor,config,input,reason,pending?.deadline,related.length===1?this.store.pairFor(related[0]!.peerId)?.id??pairLoss(this.store,this.store.peer(related[0]!.peerId))?.pair_id:undefined);
  }
  assertUnbound(peer:Peer):void{
    if(this.unresolvedManaged(peer).length)throw new BridgeError('lineage_choice','原后台仍有同一会话，请先选择继续使用哪个窗口。');
    if(this.related(peer).length)throw new BridgeError('lineage_choice','这个窗口之前的搭档状态无法确认，请用 nxbridge pair 选择要配对的窗口。');
  }
  async retry(send:(input:SendIntent)=>unknown):Promise<void>{
    for(const peer of this.store.peers()){
      await this.store.faults.run('managed_conflict:'+peer.id,async()=>{
      const key='managedSessionConflict:'+peer.id,conflict=this.store.setting<ManagedConflict>(key);if(!conflict)return;
      if(this.store.cooperationFor(peer.id)?.id!==conflict.pairId){this.store.setSetting(key,null);return;}
      const member=this.store.getPeer(conflict.memberId);
      if(!member){if(!this.store.hasPeer(conflict.memberId)){this.store.setSetting(key,null);this.store.event('context.managed.conflict_forgotten',{peerId:peer.id,memberId:conflict.memberId,reason:'peer_missing'});}return;}
      const source=this.source(peer),target=this.source(member),endpoints=target.endpoints.filter(ep=>ep.active||ep.pid&&ep.procStart);
      const states=this.sessionState?[await this.sessionState(member)]:await this.probe(endpoints.map(ep=>({pid:ep.pid??0,procStart:ep.procStart??''})));
      const latest=this.store.setting<ManagedConflict>(key),current=this.currentSource(source);
      if(states.length&&states.every(state=>state==='dead')&&current&&!this.blockedSource(current)&&this.currentSource(target)&&latest?.memberId===conflict.memberId&&latest.pairId===conflict.pairId&&latest.sessionId===conflict.sessionId){
        this.store.setSetting(key,null);this.store.updatePeer(peer.id,{state:'offline'});this.store.event('context.managed.conflict_ended',{peerId:peer.id,memberId:conflict.memberId});
      }
      });
    }
    for(const id of Object.keys(this.pending())){
      await this.store.faults.run('window_recovery:'+id,async()=>{
      const value=this.pending()[id];if(!value)return;
      const current=this.store.getPeer(value.peerId);
      if(!current){if(!this.store.hasPeer(value.peerId))this.forget(value.peerId);return;}
      if(current.sessionId!==value.input.sessionId||this.store.cooperationFor(value.peerId)){this.forget(value.peerId);return;}
      if(!memberEnabled(this.store,current))return;
      const window=registrationWindow(value.input),binding=window&&this.store.bindings.get(windowKey(window));
      if(window&&(!binding?.active||binding.peerId!==value.peerId||binding.sessionId!==value.input.sessionId)){this.forget(value.peerId);return;}

      if(!verifying(value)||value.nextAt>Date.now())return;
        const peer=await this.register({...value.input,...(binding?{expectedBinding:{key:binding.key,epoch:binding.epoch}}:{})});
        if(peer.id!==value.peerId){this.forget(value.peerId);this.store.selections.resumeHeld(peer.id,send);}
      });
    }
  }
}
