import {z} from 'zod';
import type {Store} from '../../storage/store.js';
import {otherHost,type Actor,type BridgeConfig,type Peer} from '../../types.js';
import type {RuntimeAvailability} from '../health/contracts.js';
import {selectionMessageId,type SendIntent} from './pair-selection.js';
import {actorSchema,text} from '../requests/contracts.js';
import {implicitPartnerWork} from './implicit-partner.js';
import {RuntimeRecoveryHold,BridgeError} from '../../shared/errors.js';
import {pairOnlyRoomError} from '../../integration/mcp/room-error.js';
import {formationHoldText} from '../../integration/room-formation-view.js';

const inventoryUnverified=()=>{
  const zh=formationHoldText('inventory_unverified','zh'),en=formationHoldText('inventory_unverified','en');
  return Object.assign(new BridgeError('inventory_unverified',zh),{user_text:zh,model_message:en});
};

interface SelectionPorts {
  actor(input:Actor):Peer;
  syncPendingWindows():Promise<void>;
  probeRuntime(peer:Peer,fresh?:boolean):Promise<RuntimeAvailability>;
  sendWithHealth(input:SendIntent,selection:string):Promise<unknown>;
  applySelection(raw:unknown):Promise<unknown>;
  reconcileCreation(peer:Peer,authorize:()=>void):Promise<void>;
  retireImplicitPartner(sender:Peer,expected?:string):void;
  admitDraft(peer:Peer,actor:Actor,selection:string):void;
}


export class SelectionResolver {
  private resolvingSelections=new Map<string,Promise<unknown>>();
  constructor(private readonly store:Store,private readonly config:BridgeConfig,private readonly ports:SelectionPorts){}
  async commitSelection(raw:unknown):Promise<unknown>{
      const input=z.object({actor:actorSchema,selection_id:text,action:z.string().optional()}).parse(raw);
      const caller=this.store.resolve(input.actor);
      const cooperation=caller&&this.store.cooperationFor(caller.id);
      if(cooperation?.kind==='room'&&!this.store.selections.lineageControl(input.actor,input.selection_id,input.action))
        throw pairOnlyRoomError(cooperation.id,caller!.id,true);
      if(input.action==='create')await this.resolvingSelections.get(input.selection_id)?.catch(()=>{});
      const provisional=this.store.selections.provisionalPartner(input.actor,input.selection_id),root=caller!;
      const result=await this.ports.applySelection(raw);
      if(provisional)try{this.ports.retireImplicitPartner(root,provisional.id);}
      catch(error){
        if(!selectionMessageId(result))throw error;
        this.store.faults.failed('after_commit:selection_retirement',error);
      }
      return result;
    }
  
  async probeCandidate(peer:Peer):Promise<boolean>{
    const observe=()=>{
      const current=this.store.getPeer(peer.id),endpoint=current&&this.store.endpoint(peer.id),native=endpoint?.native??endpoint;
      const scope=JSON.stringify([current?.sessionId,current?.owner,current?.updatedAt,endpoint?.epoch,endpoint?.address,
        endpoint?.bindingEpoch,endpoint?.runtimeId,native?.pid,native?.procStart]);
      return{current,endpoint,scope};
    };
    const before=observe();
    if(!before.current||before.current.sessionId!==peer.sessionId||before.current.owner!==peer.owner)return false;
    const value=await this.ports.probeRuntime(before.current,true),{endpoint,scope}=observe();
    if(scope!==before.scope)return false;
    if(value.nativeState==='dead'){
      if(endpoint)this.store.updatePeer(peer.id,{state:'offline'});
      return false;
    }
    return value.nativeState==='alive'||value.state==='reachable'||value.state==='starting'&&endpoint?.pendingContext===true;
  }
  
  private provisionalId(peer:Peer):string|undefined{
    const provisional=implicitPartnerWork(this.store,peer.id)?.reservation;
    if(provisional?.sessionId===peer.sessionId)return provisional?.peerId;
  }

  pairingCandidates(peer:Peer,waiting?:Set<Promise<void>>):Peer[]{
      const provisional=this.provisionalId(peer);
      const previous=this.store.selections.candidates(peer,waiting).filter(candidate=>candidate.former_partner&&candidate.restore_state==='resumable').map(candidate=>this.store.peer(candidate.member_id));
      return[...new Map([...this.store.candidates(otherHost(peer.host),peer.cwd),...previous].map(candidate=>[candidate.id,candidate])).values()].filter(candidate=>candidate.id!==provisional);
    }

  assertCandidateInventory(root:Peer):void{
    const host=otherHost(root.host),visible=new Set(this.store.candidates(host,root.cwd).map(peer=>peer.id)),provisional=this.provisionalId(root);
    const historical=this.store.selections.archivedPartnerInventory(root);
    if(this.store.candidateWindows(host,root.cwd).some(peer=>peer.id!==provisional&&!visible.has(peer.id))||
      [...historical].some(([id,value])=>id!==provisional&&value.state==='unverified'))
      throw inventoryUnverified();
  }

  async probeCandidates(root:Peer):Promise<void>{
    const waiting=new Set<Promise<void>>();
    this.pairingCandidates(root,waiting);

    if(waiting.size)await Promise.all(waiting);
    const provisional=this.provisionalId(root),host=otherHost(root.host);
    const candidates=this.store.candidateWindows(host,root.cwd).filter(peer=>peer.id!==provisional);
    const available=await Promise.all(candidates.map(peer=>this.probeCandidate(peer)));
    const current=new Set(this.store.candidateWindows(host,root.cwd).map(peer=>peer.id));
    if(candidates.some((peer,index)=>!available[index]&&current.has(peer.id)))
      throw inventoryUnverified();
    this.assertCandidateInventory(root);
  }
  
  async resolveSelection(raw:unknown):Promise<unknown>{
      const input=z.object({actor:actorSchema,selection_id:text}).parse(raw),root=this.ports.actor(input.actor);
      const current=this.store.selections.view(input.actor,input.selection_id,this.config);
      if(!this.store.selections.automaticDraft(input.actor,input.selection_id,this.config))return current;
      const pending=this.resolvingSelections.get(input.selection_id);if(pending)return pending;
      const provisional=implicitPartnerWork(this.store,root.id);
      if(provisional?.retiring||provisional?.awaitingIdentity&&!provisional.target)return current;
      const work=(async()=>{
        this.ports.admitDraft(root,input.actor,input.selection_id);
        if(provisional?.awaitingIdentity&&provisional.target){
          const authorize=()=>{
            if(!this.store.selections.automaticDraft(input.actor,input.selection_id,this.config))
              throw new BridgeError('selection_expired','原发送草稿已结束。');
            this.ports.admitDraft(this.ports.actor(input.actor),input.actor,input.selection_id);
          };
          try{await this.ports.reconcileCreation(provisional.target,authorize);}
          catch(error){if(error instanceof RuntimeRecoveryHold)return this.store.selections.view(input.actor,input.selection_id,this.config);throw error;}
        }
        await this.ports.syncPendingWindows();

        if(this.store.selections.automaticDraft(input.actor,input.selection_id,this.config))
          await this.probeCandidates(this.ports.actor(input.actor));
        const view=this.store.selections.refresh(input.actor,input.selection_id,this.config) as {candidates?:unknown[]};
        const draft=this.store.selections.automaticDraft(input.actor,input.selection_id,this.config);
        if(!draft||view.candidates?.length)return view;
        const result=await this.ports.sendWithHealth(draft,input.selection_id);return this.store.selections.automaticReceipt(input.actor,input.selection_id,result);
      })();
      this.resolvingSelections.set(input.selection_id,work);try{return await work;}finally{this.resolvingSelections.delete(input.selection_id);}
    }
}
