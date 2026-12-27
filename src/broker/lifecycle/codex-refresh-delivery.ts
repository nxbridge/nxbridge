import {isDeepStrictEqual} from 'node:util';
import type {Store,PairAttempt} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {BridgeError,RuntimeRecoveryHold} from '../../shared/errors.js';
import type {CodexThread,ConfirmCodexTailTurn} from '../../hosts/codex/adapter.js';
import type {CodexTurnEvidence} from '../../hosts/codex/codex-turn-evidence.js';
import {uncertainContinuation,type CodexDirectDelivery} from '../../hosts/codex/codex-direct.js';
import {codexWakeScope,type CodexWakeSignals} from '../../hosts/codex/codex-wake.js';
import {injectionSourceId,pairCallId} from '../../hosts/codex/pair-call.js';
import {verifyWakeTurn} from '../../hosts/codex/codex-runtime-work.js';
import {readVerifiedRoomBatch,type BatchReceipt} from '../rooms/batch-receipt.js';
import type {DeliveryHealth} from '../health/delivery.js';
import type {ChildRefreshProof,SubagentCompletions} from '../subagent-completions.js';

type Reservation=ReturnType<CodexDirectDelivery['restartReservation']>;
type Wakes=ReturnType<CodexWakeSignals['refreshReservations']>;
export type PriorWakeProof=(wake:Wakes[number])=>boolean;

export function priorWakeScope(peer:Peer,endpoint:Endpoint,member:CooperationMembership,old:Endpoint):string|undefined{
  const native=old.native??old;
  if(!old.active&&old.mode==='app-server'&&!old.daemon&&old.bindingEpoch===endpoint.bindingEpoch&&
    old.managedSessionId===peer.sessionId&&native.pid&&native.procStart)return codexWakeScope(peer,old,member);
}
function directRisk(record:NonNullable<Reservation>['value']|undefined){
  if(!record||!record.attempts.length&&!record.continuation)return;

  const attempts=record.attempts.map(({id,callId,notice,noticeAttempt,roomReceipt,expected,at})=>({id,callId,notice,noticeAttempt,roomReceipt,expected,at}));
  const item=record.continuation;
  const continuation=item?{anchor:item.anchor,attempts:item.attempts,uncertain:uncertainContinuation(item),
    at:item.at,notice:item.notice,baseline:item.baseline,sources:item.sources,imageScopes:item.imageScopes}:undefined;
  return{scope:record.scope,attempts,continuation};
}
interface Proof {
  sessionId:string|null;member?:CooperationMembership;
  copies:Map<string,PairAttempt>;direct:Reservation;wakes:Wakes;retired:Wakes;wakeCurrent?:()=>boolean;
}
export interface RefreshRisk {
  peerId:string;sessionId:string;member:CooperationMembership;
  copies:PairAttempt[];direct?:NonNullable<Reservation>['value'];wakes:Wakes;missingWakeScopes?:string[];
  sources:ReturnType<Store['refreshSources']>;
  notices?:NonNullable<ReturnType<DeliveryHealth['noticeProof']>>[];
}
interface Ports {
  direct:CodexDirectDelivery;wake:CodexWakeSignals;
  delivering(id:string):boolean;
  children(peer:Peer):boolean;
  wakeScope(peer:Peer,endpoint:Endpoint):string|undefined;
  wakeSettled(peer:Peer,wake:Wakes[number]):boolean;
  pendingNotice(peer:Peer):boolean;
  notices?:Pick<DeliveryHealth,'noticeProof'|'submissionOpen'>;
  history(peer:Peer,thread:CodexThread,guard:()=>void,tail:ConfirmCodexTailTurn|undefined,copies:Map<string,PairAttempt>):Promise<Set<string>>;
}
const held=(message:string):never=>{throw new BridgeError('delivery_unsettled',message+'，未自动重启。');};


export class CodexRefreshDelivery {
  private proofs=new Map<string,Proof>();
  private children=new Map<string,ChildRefreshProof>();
  constructor(private store:Store,private ports:Ports,private priorWake?:PriorWakeProof,private accepted=false,
    private maintenance?:SubagentCompletions){}

  private pendingWakes(peer:Peer){
    const wakes=this.ports.wake.refreshReservations(peer.id);
    return peer.kind==='subagent'||!this.priorWake?wakes:wakes.filter(item=>!this.priorWake!(item));
  }

  private missingWakeScopes(peer:Peer,endpoint:Endpoint|undefined,member:CooperationMembership|undefined,wakes:Wakes){
    if(!wakes.length||!endpoint||!member)return;
    const scope=this.ports.wakeScope(peer,endpoint);
    if(!scope)return;
    const missing=new Set(wakes.map(wake=>wake.scope));
    missing.delete(scope);
    if(!missing.size)return;
    for(const old of this.store.endpoints(peer.id)){
      const key=priorWakeScope(peer,endpoint,member,old);
      if(key)missing.delete(key);
    }
    if(missing.size)return [...missing];
  }


  risk(family:readonly Peer[],identity?:Endpoint):RefreshRisk[]|undefined{
    const risks:RefreshRisk[]=[],questions=this.store.questions(true);
    for(const peer of family){
      if(this.inFlight(peer)||this.ports.children(peer)||this.ports.pendingNotice(peer)||questions.some(q=>q.from===peer.id||q.to===peer.id))return;
      const copies=this.store.refreshCopies(peer).sort((a,b)=>a.id.localeCompare(b.id)),record=this.ports.direct.status(peer.id);
      const direct=directRisk(record),wakes=this.ports.wake.refreshReservations(peer.id);
      if(!copies.length&&!direct&&!wakes.length)continue;
      const member=this.store.cooperationFor(peer.id),sessionId=peer.sessionId,continuation=direct?.continuation;
      if(!sessionId||!member?.membershipId||copies.some(copy=>copy.state!=='unknown')||
        continuation&&!uncertainContinuation(continuation)||wakes.some(wake=>!wake.attempts))return;
      const notices:NonNullable<RefreshRisk['notices']>=[];
      if(identity&&(this.ports.notices?.submissionOpen(member.id,peer.id)||direct&&!this.ports.direct.restartReservation(peer,identity,member)?.matches||
        wakes.some(wake=>wake.scope!==this.ports.wakeScope(peer,identity))))return;
      for(const item of direct?.attempts??[]){
        if(!item.notice){
          const copy=copies.find(value=>value.id===item.id);
          if(!copy||identity&&(copy.attempts!==item.expected?.attempts||copy.epoch!==item.expected.epoch))return;
          continue;
        }
        if(!identity||!item.noticeAttempt)return;
        const notice=this.ports.notices?.noticeProof(member.id,peer.id,item.id,item.noticeAttempt);
        if(!notice)return;
        if(member.kind==='room'){
          const token=item.roomReceipt;
          if(!token||item.callId!=='nxbridge-room-'+token.id)return;
          const batch=readVerifiedRoomBatch(this.store,{membershipId:member.membershipId,sessionId,epoch:identity.epoch,transport:'codex'},token);
          if(batch?.noticeAttempts?.[item.id]!==item.noticeAttempt||batch.observedNotices?.includes(item.id))return;
        }else if(item.roomReceipt||item.callId!==pairCallId(item.id,notice.ordinal))return;
        notices.push(notice);
      }
      if(identity&&!notices.length&&!continuation&&!wakes.length)return;
      const sources=this.sources(member.membershipId,wakes,continuation,notices,identity?[]:copies);

      const missingWakeScopes=wakes.length?this.missingWakeScopes(peer,this.store.endpoint(peer.id),member,wakes):undefined;
      risks.push({peerId:peer.id,sessionId,member,copies,...(direct?{direct}:{}),wakes,...(notices.length?{notices}:{}),...(missingWakeScopes?{missingWakeScopes}:{}),sources});
    }
    return risks.length?risks:undefined;
  }

  private sources(membershipId:string,wakes:Wakes,continuation:NonNullable<RefreshRisk['direct']>['continuation'],
    notices:NonNullable<RefreshRisk['notices']>,copies:PairAttempt[]=[]){
    const ids=new Set(copies.map(copy=>copy.id));
    if(continuation){
      if(continuation.sources){for(const source of continuation.sources)if(!source.notice)ids.add(source.id);}
      else if(!continuation.notice)ids.add(injectionSourceId(continuation.anchor));
    }
    for(const notice of notices)for(const id of notice.messages)ids.add(id);
    for(const wake of wakes)ids.add(wake.anchor);
    const ranges=wakes.flatMap(wake=>wake.through===undefined?[]:[{after:wake.after??0,through:wake.through}]);
    return this.store.refreshSources(membershipId,[...ids],ranges);
  }

  private inFlight(peer:Peer):boolean{
    return this.ports.delivering(peer.id)||this.ports.direct.inFlight(peer.id)||this.ports.wake.inFlight(peer.id);
  }


  retireIdentity(risk:RefreshRisk,notify:(peerId:string,ids:string[])=>void){
    const {peerId,member,direct}=risk;
    const wakes=this.ports.wake.refreshReservations(peerId),record=this.ports.direct.status(peerId),live=directRisk(record);
    const approved=directRisk(direct);
    if(wakes.some(wake=>!risk.wakes.some(old=>isDeepStrictEqual(old,wake)))||
      live&&(live.scope!==approved?.scope||live.attempts.some(item=>!approved.attempts.some(old=>isDeepStrictEqual(old,item)))||
      live.continuation&&!isDeepStrictEqual(live.continuation,approved.continuation)))return;
    const notices:NonNullable<RefreshRisk['notices']>=[];
    for(const notice of risk.notices??[]){
      if(!live?.attempts.some(item=>item.noticeAttempt===notice.attemptId&&item.id===notice.id))continue;
      const proof=this.ports.notices?.noticeProof(member.id,peerId,notice.id,notice.attemptId,true);
      if(!proof||!isDeepStrictEqual(proof,{...notice,state:proof.state}))return;
      if(proof.state==='unknown')notices.push(notice);
    }
    if(record&&live){
      record.attempts=record.attempts.filter(item=>!item.notice);
      delete record.continuation;
      this.store.setSetting('codexDirect:'+peerId,record.attempts.length||record.parked?.length?record:null);
    }
    this.ports.wake.retireUnconfirmed(peerId,wakes);
    const sources=this.sources(member.membershipId!,wakes,live?.continuation,notices)
      .filter(source=>risk.sources.some(old=>old.id===source.id&&old.peerId===source.peerId&&old.membershipId===source.membershipId));
    this.notify([{member,sources}],notify);
    return {wakes:wakes.map(wake=>wake.anchor),continuation:!!live?.continuation,notices:notices.map(n=>n.id)};
  }


  retire(risks:RefreshRisk[],notify:(peerId:string,ids:string[])=>void):void{
    const retired:Pick<RefreshRisk,'member'|'sources'>[]=[];
    for(const {peerId,sessionId,member,copies,direct,wakes,sources} of risks){
      const peer=this.store.getPeer(peerId);
      if(!peer||peer.sessionId!==sessionId||!this.store.membershipMatches(peerId,member))continue;
      this.store.acceptRefreshCopies(peer,member.membershipId!,copies);
      if(direct&&isDeepStrictEqual(directRisk(this.ports.direct.status(peerId)),directRisk(direct)))this.store.setSetting('codexDirect:'+peerId,null);
      if(wakes.length)this.ports.wake.retireUnconfirmed(peerId,wakes);
      retired.push({member,sources});
    }
    this.notify(retired,notify);
  }
  private notify(retired:Pick<RefreshRisk,'member'|'sources'>[],notify:(peerId:string,ids:string[])=>void){
    const senders=new Map<string,Set<string>>();
    for(const {member,sources} of retired){
      for(const source of sources){
        const current=this.store.cooperationFor(source.peerId);
        if(current?.id!==member.id||current.membershipId!==source.membershipId)continue;
        const ids=senders.get(source.peerId)??new Set<string>();
        ids.add(source.id);senders.set(source.peerId,ids);
      }
    }
    for(const [id,ids] of senders)notify(id,[...ids]);
  }


  completed():void{
    for(const [id,proof] of this.proofs){
      if(this.store.getPeer(id)?.sessionId!==proof.sessionId||!this.store.membershipMatches(id,proof.member))continue;
      if(proof.direct&&isDeepStrictEqual(directRisk(this.ports.direct.status(id)),directRisk(proof.direct.value)))
        this.store.setSetting('codexDirect:'+id,null);
      if(proof.retired.length)this.ports.wake.retireUnconfirmed(id,proof.retired);
      for(const item of proof.wakes)this.ports.wake.complete(id,item.scope,item.turnId!,item);
    }
  }

  deliveryTurns(peer:Peer):string[]|undefined{
    if(!this.maintenance)return;
    const turns=this.pendingWakes(peer).flatMap(wake=>wake.turnId?[wake.turnId]:[]);
    return [...new Set([...turns,...this.maintenance.wakeTurns(peer)])];
  }

  needsThread(peer:Peer):boolean{
    const direct=this.ports.direct.status(peer.id);
    return !!(this.store.refreshCopies(peer).length||this.pendingWakes(peer).length||direct?.attempts.length||direct?.continuation);
  }


  guard(peer:Peer,final:boolean):void{
    if(this.inFlight(peer))held('仍在提交消息或处理回复');
    const check=this.children.get(peer.id);
    if(!final&&this.maintenance){
      if(this.maintenance.refreshWait(peer))held('子代理的结果或提醒仍待核验');
    }else if(check?!check.current():this.ports.children(peer))held('子代理的结果或提醒仍待核验');
    const record=this.ports.direct.status(peer.id);
    if(record?.continuation&&(!uncertainContinuation(record.continuation)||final&&!this.accepted))held('还在确认上一轮消息处理的结果');

    const proof=this.proofs.get(peer.id);
    if(final&&proof?.wakeCurrent&&!proof.wakeCurrent())held('唤醒核验后原生历史又有变化');
    if(proof&&(proof.sessionId!==peer.sessionId||!this.store.membershipMatches(peer.id,proof.member)))held('核验期间原会话或收件资格已改变');
    for(const copy of this.store.refreshCopies(peer)){
      if(copy.state!=='unknown'||!this.accepted&&final&&!isDeepStrictEqual(proof?.copies.get(copy.id),copy))held('有消息还没确认送达');
    }
    if(!final||this.accepted)return;
    if(record?.attempts.length&&!isDeepStrictEqual(directRisk(proof?.direct?.value),directRisk(record)))held('原生注入预约已改变');
    const pending=this.pendingWakes(peer);
    if(pending.length&&(!isDeepStrictEqual(pending,proof?.wakes)||pending.some(item=>!this.ports.wakeSettled(peer,item))))
      held('还在确认上一轮消息处理的结果');
  }


  private origins(peer:Peer,member:CooperationMembership|undefined,copies:Map<string,PairAttempt>){
    const result=new Map<string,string>();
    if(!copies.size)return result;
    if(member?.kind==='room'&&member.membershipId){
      for(const {copy,origin} of this.store.rooms.legacyCodexDeliveries(peer.id)){
        if(copy.membershipId===member.membershipId&&copies.has(copy.messageId))result.set(copy.messageId,origin.sessionId);
      }
      for(const batch of this.store.codexRoomBatches<BatchReceipt>(member.membershipId,true)){
        for(const {id,claim} of batch.claims){
          const copy=copies.get(id);
          if(!copy||copy.attempts!==claim.attempts||copy.epoch!==claim.epoch)continue;
          if(result.has(id)&&result.get(id)!==batch.sessionId)held('原消息对应多个会话');
          result.set(id,batch.sessionId);
        }
      }
    }else for(const copy of copies.values()){
      const origin=this.store.pairOrigin(copy.id,peer.id,copy);
      if(origin)result.set(copy.id,origin.sessionId);
    }
    return result;
  }

  async verify(peer:Peer,endpoint:Endpoint,thread:CodexThread,loaded:ReadonlySet<string>|undefined,
    guard:()=>void,tail?:ConfirmCodexTailTurn):Promise<Map<string,PairAttempt>>{
    if(thread.id!==peer.sessionId)held('原生核验的会话不符');
    if(this.accepted){guard();return new Map();}
    const member=this.store.cooperationFor(peer.id),copies=new Map(this.store.refreshCopies(peer).map(copy=>[copy.id,copy]));
    const direct=this.ports.direct.restartReservation(peer,endpoint,member),wakes:Wakes=[],retired:Wakes=[];
    for(const item of this.ports.wake.refreshReservations(peer.id)){
      if(peer.kind!=='subagent'&&this.priorWake?.(item))retired.push(item);
      else wakes.push(item);
    }

    if(this.missingWakeScopes(peer,endpoint,member,wakes))held('无法核实原唤醒对应的后台端点');
    const current=()=>{
      guard();
      if(this.store.getPeer(peer.id)?.sessionId!==peer.sessionId||!this.store.membershipMatches(peer.id,member))held('核验期间原会话或收件资格已改变');
    };
    const origins=this.origins(peer,member,copies),local=new Map<string,PairAttempt>();
    for(const [id,copy] of copies){
      const origin=origins.get(id);
      if(copy.state!=='unknown'||!origin)held('无法核实原消息的收件会话');
      if(origin===thread.id)local.set(id,copy);
      else if(!loaded||loaded.has(origin!))throw new RuntimeRecoveryHold('delivery_unsettled','原消息的会话仍可能在使用这个后台，未自动重启。');
    }
    if(direct){
      if(!direct.matches||direct.value.continuation)held('还在确认上一轮消息处理的结果');
      for(const attempt of direct.value.attempts){
        const copy=local.get(attempt.id);
        if(!copy||attempt.notice||attempt.expected?.attempts!==copy.attempts||attempt.expected.epoch!==copy.epoch||
          attempt.callId!==(attempt.roomReceipt?'nxbridge-room-'+attempt.roomReceipt.id:pairCallId(copy.id,copy.attempts)))
          held('无法核实原生注入的领取记录');
      }
    }
    if(local.size){
      const verified=await this.ports.history(peer,thread,current,tail,local);
      current();
      for(const id of local.keys())if(!verified.has(id))held('有消息还没确认送达');
    }
    const turns=new Set<string>();
    for(const wake of wakes){

      if(wake.scope!==this.ports.wakeScope(peer,endpoint)||!this.ports.wakeSettled(peer,wake))
        throw new RuntimeRecoveryHold('delivery_unsettled','还在确认上一轮消息处理的结果，未自动重启。');
      if(!wake.turnId)held('还在确认上一轮消息处理的结果');
      turns.add(wake.turnId!);
    }
    if(this.maintenance){
      const proof=await this.maintenance.verifyRefresh(peer,thread.path);
      current();
      if(!proof)throw new RuntimeRecoveryHold('delivery_unsettled','子代理的结果或提醒仍待核验，未自动重启。');
      this.children.set(peer.id,proof);
      for(const turn of proof.turns)turns.add(turn);
    }
    const missing=[...turns].filter(id=>!thread.turns?.some(turn=>turn.id===id));
    let closure:CodexTurnEvidence['wakeClosure'];
    const scope=this.ports.wakeScope(peer,endpoint);
    if(this.maintenance&&missing.length&&scope&&thread.path){
      const history=this.ports.wake.history;
      const evidence=await history.read(peer.id,scope,thread.path,thread.id,missing,()=>this.ports.wakeScope(peer,endpoint)===scope,'verify');
      current();
      if(history.state(peer.id)==='scanning')
        throw new RuntimeRecoveryHold('wake_turn_unverified','后台正在核对较早的唤醒轮次，保留原会话。');
      closure=evidence.wakeClosure;
    }
    for(const turn of turns){
      await verifyWakeTurn(thread,turn,true,this.maintenance?closure?.closed??[]:undefined);
      current();
    }
    this.proofs.set(peer.id,{sessionId:peer.sessionId,member,copies,direct,wakes,retired,wakeCurrent:closure?.current});

    return local;
  }
}
