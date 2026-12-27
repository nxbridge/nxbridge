import {type Endpoint,type Peer,codexUserWindow} from '../../types.js';
import type {Store} from '../../storage/store.js';
import {effectEndpoint} from '../../storage/effect-scope.js';
import type {CodexAdapter} from '../../hosts/codex/adapter.js';
import {runtimeFor} from '../../hosts/managed-runtimes.js';
import {closeHostedWindow,codexForegroundEnd,codexForegroundEndKey,type CodexForegroundEnd} from '../recovery/session-hosting.js';
import {sameNativeEndpoint} from './closed-generation.js';

interface SubscriptionPolicy {
  blocked(peerId:string):boolean;
  pending(peer:Peer,endpoint:Endpoint,selector?:boolean):boolean;
}


export class CodexSubscriptionChecks {
  private readonly checks=new Map<string,{work:Promise<unknown>;guard:{reopened:boolean}}>();
  private readonly opening=new Map<string,number>();
  constructor(private store:Store,private home:string,private adapter:CodexAdapter,private policy:SubscriptionPolicy){}
  get size(){return this.checks.size+this.opening.size;}
  has(key:string){return this.checks.has(key)||this.opening.has(key);}
  *values(){for(const check of this.checks.values())yield check.work;}

  async reopening(address:string,sessionId:string|undefined,work:()=>Promise<void>):Promise<void>{
    if(!sessionId)return work();
    const key=address+'|'+sessionId,check=this.checks.get(key);
    if(check)check.guard.reopened=true;
    this.store.setSetting(codexForegroundEndKey(address,sessionId),null);
    this.opening.set(key,(this.opening.get(key)??0)+1);
    try{await work();}
    finally{
      const remaining=this.opening.get(key)!-1;
      if(remaining)this.opening.set(key,remaining);
      else this.opening.delete(key);
    }
  }

  private targets(address?:string){
    const {adapter}=this;

    const targets=new Map<string,{peer:Peer;endpoint:Endpoint}>();
    this.store.withObservation(()=>{

      const addresses=address?new Set([address]):adapter.subscriptionAddresses?.();
      const {peers,endpoints}=addresses?this.store.codexSubscriptionRoutes(addresses,!address):this.store.codexPatrolRoutes('window');
      const windows=new Map(peers.map(peer=>[peer.id,peer]));
      for(const endpoint of endpoints){
        if(endpoint.mode!=='app-server'||endpoint.daemon||address&&endpoint.address!==address)continue;
        const peer=windows.get(endpoint.peerId);

        if(peer&&(endpoint.active||adapter.hasSubscription(peer,endpoint)))
          targets.set(endpoint.address+'|'+peer.sessionId,{peer,endpoint});
      }
    });
    for(const target of adapter.userSubscriptions())targets.set(target.endpoint.address+'|'+target.peer.sessionId,target);
    return targets.values();
  }

  private route(current:Peer,sessionId:Peer['sessionId'],address:string){
    if(current.sessionId!==sessionId)return;
    const active=effectEndpoint(this.store,current,this.store.bindings.current(current.id));
    if(active===null)return null;
    if(active?.mode==='app-server'&&!active.daemon&&active.address===address)return active;
  }

  async sweep(address?:string,legacySessionId?:string,wait=true):Promise<void>{
    const {adapter}=this;
    const pending:Promise<unknown>[]=[];
    const runtime=address?runtimeFor(this.home,{endpoint:address})?.value:undefined;
    for(const {peer,endpoint} of this.targets(address)){
      if(!codexUserWindow(peer)||endpoint.mode!=='app-server'||endpoint.daemon||address&&endpoint.address!==address)continue;
      const observed=this.store.peer(peer.id);
      if(!codexUserWindow(observed))continue;

      const route=this.route(observed,peer.sessionId,endpoint.address);
      if(route===null)continue;
      const key=endpoint.address+'|'+peer.sessionId,fenceKey=codexForegroundEndKey(endpoint.address,peer.sessionId!);
      const opening=this.opening.has(key);

      if(!opening&&address&&route&&(legacySessionId?legacySessionId===peer.sessionId:
        runtime?.threadUnloadDelaySecs===0&&(adapter.hasSubscription(peer,endpoint)||this.policy.pending(observed,route,true))))
        this.store.setSetting(fenceKey,{runtimeId:runtime?.id,pid:runtime?.pid,procStart:runtime?.procStart,epoch:route.epoch,exact:!!legacySessionId} satisfies CodexForegroundEnd);
      const checking=this.checks.get(key);
      if(checking){pending.push(checking.work);continue;}
      if(opening)continue;
      const guard={reopened:false};
      const canRelease=()=>{
        const current=this.store.peer(peer.id);
        if(guard.reopened||!codexUserWindow(current)||current.sessionId!==observed.sessionId||this.policy.blocked(peer.id))return false;
        const active=this.route(current,peer.sessionId,endpoint.address);
        if(!route)return active===undefined;
        if(!active||active.deliveryRevision!==route.deliveryRevision||!sameNativeEndpoint(active,route))return false;
        return !!codexForegroundEnd(this.store,current,route)||current.state!=='needsHuman'&&!this.policy.pending(current,route);
      };
      if(!canRelease())continue;
      const work=this.store.faults.run('codex_subscription:'+key,async()=>{
        const result=await adapter.releaseIdle(peer,endpoint,canRelease,!!route&&!!codexForegroundEnd(this.store,peer,route));
        if(!route)return;
        const ended=codexForegroundEnd(this.store,peer,route);
        if(result!=='unloaded'&&!ended||!canRelease())return;

        const currentRuntime=ended?runtimeFor(this.home,{endpoint:endpoint.address})?.value:undefined;

        const sameRuntime=currentRuntime?.id===ended?.runtimeId&&currentRuntime?.pid===ended?.pid&&currentRuntime?.procStart===ended?.procStart;
        const legacyClosed=sameRuntime&&currentRuntime?.kind==='owned'&&currentRuntime.threadUnloadDelaySecs!==0&&ended?.exact&&(result==='released'||result==='idle');
        if(result==='unloaded'||legacyClosed){closeHostedWindow(this.store,this.store.peer(peer.id),route.epoch);if(ended)this.store.setSetting(fenceKey,null);}
        else if(ended){
          if(currentRuntime&&!sameRuntime){this.store.setSetting(fenceKey,null);return;}

          if(sameRuntime&&currentRuntime?.threadUnloadDelaySecs===0&&ended.released&&result==='idle')this.store.setSetting(fenceKey,null);
          else if(result==='released'||result==='idle')this.store.setSetting(fenceKey,{...ended,released:true});
        }
      }).finally(()=>this.checks.delete(key));
      this.checks.set(key,{work,guard});
      pending.push(work);
    }
    if(wait)await Promise.all(pending);
  }
}
