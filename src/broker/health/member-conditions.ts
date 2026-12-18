import {permissionGuidance} from '../../integration/mcp/permission-guidance.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {effectEndpoint,memberStamp} from '../../storage/effect-scope.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer,SessionBinding} from '../../types.js';
import {ConditionClock,conditionSince,nextCondition,type ClockSample,type ConditionFact,type ConditionSlot} from './condition-clock.js';
import {readMcpCleanup,type McpCleanupRecord} from './mcp-cleanup.js';
import {refreshHealth} from './refresh.js';
import type {TurnHealth} from './turn-health.js';

const family='conditionOnset';
const key=(id:string)=>family+':'+id;
type Kind=`sender:${string}`|'retry'|'network'|'tool'|'silent'|'sender'|'integration'|'offline'|'exit';
export type ConditionSince=Partial<Record<Kind,number>>;
export interface StatusWork {wake_pending?:boolean;carrier_exit?:import('./status-carrier.js').CarrierStatus}
type Facts=Partial<Record<Kind,ConditionFact|undefined>>;
interface Saved {scope:string;floor:number;slots:Partial<Record<Kind,ConditionSlot>>}
interface MemberContext {peer:Peer;member:CooperationMembership;endpoint:Endpoint;scope:string}
interface WorkMark {cause:string;since:number}
type Work=Partial<Record<'offline'|'exit',WorkMark>>;
const workFamily='conditionWork';
const workKey=(id:string)=>workFamily+':'+id;


export function memberConditionScope(store:Store,peer:Peer,member:CooperationMembership,endpoint?:Endpoint){
  return scopeAt(store,peer,member,store.bindings.current(peer.id),endpoint);
}
function scopeAt(store:Store,peer:Peer,member:CooperationMembership,binding:SessionBinding|undefined,endpoint?:Endpoint){
  return JSON.stringify([memberStamp(peer,member,binding,endpoint),
    peer.owner,endpoint?.mode,endpoint?.address,endpoint?.daemon?.address,endpoint?.pid,endpoint?.procStart,
    store.rawSetting('memberHookBoundary:'+peer.id)]);
}

function cleanupFact(record:McpCleanupRecord):ConditionFact{
  const native=record.since??record.at;
  return{cause:String(native),native};
}


export function turnConditions(health:TurnHealth,baseline=false):Facts{
  const {turnId:turn,state,retry,toolWait,modelRequest:request,tools}=health;
  if(!turn||state==='ready'||state==='failed'||state==='needsHuman')
    return{retry:undefined,network:undefined,tool:undefined,silent:undefined};
  const progress=health.observedProgressAt??(!baseline&&health.progressEvidence!==false?health.lastProgressAt:undefined);
  const waiting=state==='waitingTool',network=state==='networkRetrying';
  const provider=request?.state==='retrying'&&request.blocking;

  const gap=!waiting&&(!request||baseline&&request.state==='failed'&&request.at<health.lastProgressAt);
  const missing=!waiting&&!network&&(baseline||health.progressEvidence===false);
  return{
    retry:provider||gap?{cause:'retry',turn,progress,native:request?.since,uncertain:gap}:undefined,
    network:network||missing?{cause:'network',turn,progress,native:retry?.since,uncertain:!network}:undefined,
    tool:waiting?{cause:JSON.stringify(tools.toSorted()),turn,progress,
      native:toolWait?.since??(tools.length?progress:undefined)}:missing?{turn,progress,uncertain:true}:undefined,
    silent:state==='silent'||state==='running'&&missing?
      {cause:'silent',turn,progress,native:health.lastProgressAt,uncertain:state!=='silent'}:undefined,
  };
}


export class MemberConditions {
  readonly clock:ConditionClock;
  constructor(private readonly store:Store,private readonly enabled:(id:string)=>boolean,clock?:ConditionClock){
    this.clock=clock??new ConditionClock(store);
  }
  private current(id:string,observed?:Peer):MemberContext|null|undefined{
    const member=this.store.cooperationFor(id),peer=member&&this.store.getPeer(id);
    if(!member||!peer?.sessionId||!this.enabled(id))return;
    if(observed&&(observed.sessionId!==peer.sessionId||observed.owner!==peer.owner))return null;
    const binding=this.store.bindings.current(id),endpoint=effectEndpoint(this.store,peer,binding);
    if(!endpoint)return null;
    return {peer:observed??peer,member,endpoint,scope:scopeAt(this.store,peer,member,binding,endpoint)};
  }
  private senderFacts({peer,member,endpoint}:MemberContext):Facts{

    const permission=endpoint.nativePermission?.permission??endpoint.nativeInbound?.permission??peer.permission;
    if(permission!=='bypass')return{};
    const facts:Facts={};

    for(const id of this.store.cooperationMembers(member.id)){
      if(id===peer.id)continue;
      const sender=this.store.getPeer(id);
      if(sender?.permission!=='unknown'||permissionGuidance(sender,peer,endpoint)?.state!=='sender_unknown')continue;
      const source=this.current(id);
      const slot:Kind=member.kind==='pair'?'sender':`sender:${id}`;
      if(source!==undefined)facts[slot]=source===null?{uncertain:true}:{cause:source.scope};
    }
    return facts;
  }
  private facts(current:MemberContext,health?:TurnHealth,baseline=false):Facts{
    const facts:Facts=health?turnConditions(health,baseline):{};
    if(current.peer.host==='claude')Object.assign(facts,this.senderFacts(current));
    return facts;
  }
  view(peer:Peer,health?:TurnHealth,baseline=false,time=this.clock.read()):ConditionSince{
    if(!health&&peer.host!=='claude')return{};
    const current=this.current(peer.id,peer);
    if(!current)return{};
    const saved=this.store.setting<Saved>(key(peer.id));
    if(saved&&saved.scope!==current.scope)return{};
    const facts=this.facts(current,health,baseline);
    const result:ConditionSince={};
    for(const kind of Object.keys(facts) as Kind[]){
      const since=conditionSince(saved?.slots[kind],facts[kind],time,saved?.floor);
      if(since!==undefined)result[kind]=since;
    }
    return result;
  }
  cleanupSince(peer:Peer,record:McpCleanupRecord){
    const scope=this.current(peer.id,peer)?.scope;
    if(!scope)return;
    const saved=this.store.setting<Saved>(key(peer.id));
    if(saved&&saved.scope!==scope)return;
    return conditionSince(saved?.slots.integration,cleanupFact(record),this.clock.read(),saved?.floor);
  }

  private workFacts(peer:Peer,work:StatusWork):Partial<Record<keyof Work,ConditionFact>>{
    if(!work.wake_pending&&!work.carrier_exit?.work)return{};
    const member=this.store.cooperationFor(peer.id);
    if(!member||!peer.sessionId||!this.enabled(peer.id))return{};
    const binding=this.store.bindings.current(peer.id),endpoint=effectEndpoint(this.store,peer,binding);
    if(endpoint===null)return{};
    const scope=scopeAt(this.store,peer,member,binding,endpoint);
    return{
      ...(work.wake_pending?{offline:{cause:JSON.stringify([scope,peer.stateSince])}}:{}),
      ...(work.carrier_exit?.work?{exit:{cause:JSON.stringify([scope,work.carrier_exit.at])}}:{}),
    };
  }
  viewWork(peer:Peer,work:StatusWork,time=this.clock.read()):ConditionSince{
    if(!work.wake_pending&&!work.carrier_exit?.work)return{};
    const before=this.store.setting<Work>(workKey(peer.id)),facts=this.workFacts(peer,work);
    return{offline:conditionSince(before?.offline,facts.offline,time),exit:conditionSince(before?.exit,facts.exit,time)};
  }
  observeWork(id:string,read:(peer:Peer)=>StatusWork){
    const name=workKey(id);
    refreshHealth(this.store,apply=>{
      const before=this.store.setting<Work>(name);
      const peer=this.store.getPeer(id),facts=peer?this.workFacts(peer,read(peer)):{};
      const time=this.clock.read();
      const mark=(kind:keyof Work)=>facts[kind]?nextCondition(before?.[kind],facts[kind],time):undefined;
      const offline=mark('offline'),exit=mark('exit');
      if(offline===before?.offline&&exit===before?.exit)return;
      apply(()=>{
        if(!offline&&!exit)this.store.deleteSetting(name);
        else{
          this.store.setSetting(name,{offline,exit});
          this.clock.save(time.now);
        }
      });
    });
  }
  observe(peer:Peer,health?:TurnHealth,baseline=false){
    if(!health&&peer.host!=='claude')return;
    const current=this.current(peer.id,peer);
    if(!current)return;
    const facts=this.facts(current,health,baseline);
    this.commit(peer.id,current.scope,facts,this.clock.read());
  }

  changed(id:string){
    const time=this.clock.read();
    this.update(id,time);

    const member=this.store.cooperationFor(id);
    if(member)for(const receiver of this.store.cooperationMembers(member.id))
      if(receiver!==id&&this.store.getPeer(receiver)?.host==='claude')this.update(receiver,time);
  }
  private update(id:string,time:ClockSample){
    const current=this.current(id);
    if(current!==null){
      const facts:Facts={};
      if(current?.peer.host==='claude')Object.assign(facts,this.senderFacts(current));
      if(current?.peer.host==='codex'){
        const cleanup=readMcpCleanup(this.store,current.peer);
        facts.integration=cleanup?.survivors.length?cleanupFact(cleanup):undefined;
      }
      this.commit(id,current?.scope,facts,time,true);
    }
  }
  restore(read?:(peer:Peer)=>StatusWork){
    for(const name of this.store.settingKeys(family))this.changed(name.slice(family.length+1));
    if(read)for(const name of this.store.settingKeys(workFamily))this.observeWork(name.slice(workFamily.length+1),read);
  }
  private commit(id:string,scope:string|undefined,facts:Facts,time:ClockSample,entered=false){
    const name=key(id);
    refreshHealth(this.store,apply=>{
      const before=this.store.setting<Saved>(name);
      if(!scope){
        if(before)apply(()=>{if(this.current(id)===undefined)this.store.deleteSetting(name);});
        return;
      }
      const same=before?.scope===scope;

      const floor=same?before.floor:!before&&!entered?0:time.now;
      const slots:Saved['slots']=same?{...before.slots}:{};
      let changed=!same;

      for(const key of Object.keys(slots) as Kind[]){
        if((key==='sender'||key.startsWith('sender:'))&&!(key in facts)){delete slots[key];changed=true;}
      }
      for(const kind of Object.keys(facts) as Kind[]){
        const prior=slots[kind],next=nextCondition(prior,facts[kind],time,floor);
        if(next!==prior){slots[kind]=next;changed=true;}
      }
      if(changed)apply(()=>{
        if(this.current(id)?.scope!==scope)return;
        this.store.setSetting(name,{scope,floor,slots});
        this.clock.save(time.now);
      });
    });
  }
}
