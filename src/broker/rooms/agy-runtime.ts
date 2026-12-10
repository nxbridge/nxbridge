import {existsSync} from 'node:fs';
import {roomMemberName} from './presentation.js';
import {homedir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {
  AgyHostOps,AgyMemberScope,AgyNativeDecision,AgyNativeRequest,AgyOpenResult,AgyPromptContent,AgyPromptReceipt,
  AgyReadyState,AgyRecoveryBlock,AgyRoute,AgyRuntimeEvents,AgyStdioMcpServer,AgyTranscriptRoot,AgyTurnProgress,
} from '../../hosts/agy/contracts.js';
import type {RoomReceiptToken} from '../../hosts/host-contract.js';
import {scopeKey} from '../../hosts/agy/runtime-record.js';
import {AGY_HOOK_CLAIM_RESERVE_MS,AGY_HOOK_NODE_ENV,createAgyLaunchHookBundle,createTranscriptCursor,initTranscriptCursorAtEnd,matchesExecutableImage,matchesOfficialHookArgs,matchesOfficialHookImage,matchesOfficialHookShell,removeAgyLaunchHookBundle,resolveSafeAgyTranscriptPath,scanAgyTranscriptBatches,scanAgyTranscriptBatchesAsync,type AgyLaunchHookBundle,type AgyTranscriptBatchKind,type AgyTranscriptCursor} from '../../hosts/agy/hook-bundle.js';
import {claimRoomBatch,failRoomBatch,observeRoomBatch,readVerifiedRoomBatch,saveRoomBatch,type RoomBatchTarget} from './runtime.js';
import {processAncestors,processArguments} from '../../process/process.js';
import {processStartWallClock} from '../../process/process-wall-time.js';
import {BridgeError} from '../../shared/errors.js';
import {hookBudget,hookDeadline,remainingTime} from '../../shared/time-budget.js';
import type {ImageAdmissionRejection} from '../../shared/image-admission.js';
import {IMAGE_LIMITS} from '../../media/contracts.js';
import {runtimeNoticeText,type RuntimeNotice} from '../health/contracts.js';
import type {DeliveryTurnEvidence} from '../health/turn-health.js';
import type {Room,RoomDelivery,RoomMember,RoomMessage} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {RoomPendingActivity} from '../../storage/rooms.js';
import type {Actor,BridgeConfig,Endpoint,Peer,PeerState} from '../../types.js';
import {memberEnabled} from '../member-control.js';
import {hostEnabled} from '../../config/host-enabled.js';
import {agyStatusText} from '../../integration/room-copy.js';
import {AgyUserRequests,type AgyNativeUserPort,type AgyUserOrigin} from './agy-user-requests.js';
import type {MemberRuleAdoption,MemberRuleDelivery} from './instructions.js';
import {detachedFormationLaunch,finishFormationActivation,formationActivation,recordFormationFailure,updateFormationActivation,verifyFormationActivationOrigin,
  verifyFormationActivationTarget} from './formation-activation.js';

export type {AgyNativeUserPort,AgyUserOrigin} from './agy-user-requests.js';

export interface AgyRoomOriginal {message:RoomMessage;delivery:RoomDelivery}
export interface AgyRoomRender {content:readonly AgyPromptContent[];count:number;selected?:readonly AgyRoomOriginal[];imageScope?:string;rules?:MemberRuleAdoption;contextRecovery?:true;promptBatchOmitted?:true}
export interface AgyMidturnRender {text:string;count:number;selected?:readonly AgyRoomOriginal[];shortIds:string[]}
export interface AgyHookEventInput {
  token:string;
  event:'PreInvocation';
  conversation_id:string;
  invocation_num?:number;
  initial_num_steps?:number;
  transcript_path?:string;
  hook_pid:number;
  started_at:number;
}
export interface AgyRoomPorts {
  prepareProfile?(peer:Peer):Promise<boolean>;
  profileHeld?(peer:Peer):boolean;
  registered?(open:AgyOpenResult,peer:Peer):void;
  rulesSubmitting?(route:AgyRoute,rules:MemberRuleAdoption|undefined):MemberRuleDelivery|true|undefined;
  rulesSettled?(route:AgyRoute,rules:MemberRuleDelivery|undefined,observed:boolean):void;
  completed?(route:AgyRoute):void;
  prepareWorkNotice?(peer:Peer,maxBytes:number):RuntimeNotice|undefined;
  workNoticeOutcome?(peer:Peer,id:string,state:'pending'|'submitted'|'unknown'):void;
  wakeWork(work:readonly RoomPendingActivity[]):readonly RoomPendingActivity[];

  render(open:AgyOpenResult,originals:readonly AgyRoomOriginal[],contextRecovery?:true,batchId?:string):Promise<AgyRoomRender>;
  renderMidturn?(open:AgyOpenResult,originals:readonly AgyRoomOriginal[],batchId:string):AgyMidturnRender|undefined;
  hookConfig?():{entry:string;home:string;node?:string}|undefined;
  imageRejected?(route:AgyRoute,scopes:readonly string[],rejection:ImageAdmissionRejection):void;
  wake():void;
  authorizeOrigin?(message:RoomMessage,actor:Actor):AgyUserOrigin|undefined;
  nativeUser?:AgyNativeUserPort;
  mcpServers?(scope:AgyMemberScope,token:string):readonly AgyStdioMcpServer[];
  deliveryHeld?(message:RoomMessage,delivery:RoomDelivery,code:string,recoveryPossible?:true):void;
  recoveryBlocked?(senderId:string,route:AgyRoute,code:AgyRecoveryBlock):void;
}

interface StoredAgyRoomStatus {
  state:AgyReadyState|'starting'|'disabled';
  code?:string;
  nextAt?:number;
  failures?:number;
  recoveryPossible?:true;
  memberId:string;
  membershipId:string;
}
export interface AgyRoomStatus extends StoredAgyRoomStatus {
  progress?:AgyTurnProgress;
  status_text?:{zh:string;en:string};
}
export interface AgyActiveDeliveryCopy {
  readonly messageId:string;
  readonly topicId?:string;
  readonly attempts:number;
  readonly epoch:string;
}
export interface AgyActiveDelivery {
  readonly roomId:string;
  readonly membershipId:string;
  readonly sessionId:string;
  readonly generation:string;
  readonly startedAt:number;
  readonly progress?:AgyTurnProgress;
  readonly initialClaims:readonly AgyActiveDeliveryCopy[];
  readonly midturnOffered:readonly AgyActiveDeliveryCopy[];
  readonly midturnObserved:readonly AgyActiveDeliveryCopy[];
}
interface MidturnBatch {
  readonly token:RoomReceiptToken;
  readonly messageIds:readonly string[];
  readonly claims:readonly AgyActiveDeliveryCopy[];
  readonly expectedStepIndex:number;
  settled:boolean;
  observed:boolean;
}
const MAX_HOOK_INVOCATION_STEP=64;
interface Live {
  opened:AgyOpenResult;
  token:string;
  hookToken?:string;
  hookBundle?:AgyLaunchHookBundle;
  transcriptCursor:AgyTranscriptCursor;
  reportedHookFaults:Set<string>;
  compacting?:true;
  resetting?:Promise<boolean>;
  recoveryBlock?:{code:AgyRecoveryBlock;notified:boolean};
  active?:{
    originMessageId:string;
    submittedAt?:number;
    minStepIndex:number;
    lastInvocationNum:number;
    pendingJumpInvNum?:number;
    jumpReported?:boolean;
    initialClaims:AgyActiveDeliveryCopy[];
    promptToken?:RoomReceiptToken;
    promptCursor?:AgyTranscriptCursor;
    confirmedMessageIds:string[];
    pendingMidturnMessageIds:string[];
    imageScopes:Set<string>;
    midturnBatches:Map<string,MidturnBatch>;
    transcriptPath?:string;
  };
  completedAt?:number;
}
type OriginResolution={kind:'none'}|{kind:'stale'}|{kind:'unique';origin:AgyUserOrigin}|{kind:'ambiguous';origins:AgyUserOrigin[]};
const originKeyOf=(origin:AgyUserOrigin)=>[origin.peerId,origin.membershipId??'',origin.sessionId,origin.endpointEpoch,origin.bindingEpoch??''].join('\0');
interface Member {room:Room;member:RoomMember;peer:Peer;scope:AgyMemberScope}
type DeliveryClaim=RoomDelivery;
const statusKey=(id:string)=>'agyRoomStatus:'+id;
const gate=()=>new BridgeError('agy_room_changed','AGY 房间成员、配置或上下文已改变。');
const claimChanged=()=>new BridgeError('agy_claim_changed','房间投递领取已改变。');
const roomState:Record<AgyRoomStatus['state'],PeerState>={
  starting:'starting',disabled:'offline',offline:'offline',held:'unknown',busy:'busy',waiting_user:'needsHuman',ready:'ready'
};
const codeOf=(error:unknown)=>error instanceof BridgeError?error.code:'agy_unavailable';
const permanentHold=new Set(['agy_previous_unresolved','agy_open_conflict','agy_session_unverified',
  'agy_protocol_version','agy_resume_unsupported']);
const sameRoute=(a:AgyRoute,b:AgyRoute)=>scopeKey(a)===scopeKey(b)&&a.generation===b.generation&&a.sessionId===b.sessionId;
const MAX_BATCH=16;

export function agyExecutable(config:BridgeConfig):string{
  const configured=config.agyBinary,filename=process.platform==='win32'?'agy.exe':'agy';
  const installed=process.platform==='win32'?
    path.join(process.env.LOCALAPPDATA??path.join(homedir(),'AppData','Local'),'agy','bin',filename):
    path.join(homedir(),'.local','bin',filename);
  if(configured){
    if(path.isAbsolute(configured)&&existsSync(configured))return configured;
    throw new BridgeError('agy_unavailable','未找到当前配置的 AGY 原生程序。');
  }
  const found=[...((process.env.PATH??'').split(path.delimiter).filter(directory=>path.isAbsolute(directory)).map(directory=>path.join(directory,filename))),installed].find(existsSync);
  if(!found)throw new BridgeError('agy_unavailable','未找到当前系统用户安装的 AGY 原生程序。');
  return found;
}





export class AgyRoomRuntime {
  private readonly live=new Map<string,Live>();
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly openings=new Map<string,AbortController>();
  private readonly closes=new Map<string,Promise<boolean>>();
  private readonly userRequests:AgyUserRequests;
  private stopping=false;
  private draining=false;
  readonly events:AgyRuntimeEvents;

  constructor(private readonly store:Store,private readonly config:BridgeConfig,private readonly adapter:AgyHostOps,
    private readonly ports:AgyRoomPorts){
    this.userRequests=new AgyUserRequests(store,ports.nativeUser,config.questionTimeoutMs??600000,
      route=>!!this.current(route),route=>!!this.current(route,true),(...args)=>this.answerNative(...args),
      (route,code)=>{const current=this.current(route);if(current)this.setStatus(current,'waiting_user',{code});});
    this.events={
      stateChanged:(route,state)=>this.nativeState(route,state),
      nativeRequest:request=>this.nativeRequest(request),
      nativeRequestClosed:(route,key)=>this.userRequests.close(route,key),
      diagnostic:()=>this.store.event('agy.native.diagnostic',{}),
    };
  }

  rememberOrigin(message:RoomMessage,actor:Actor):void{
    this.userRequests.remember(message,actor,this.ports.authorizeOrigin?.(message,actor));
  }

  private resolveActiveOrigin(roomId:string,active:NonNullable<Live['active']>):OriginResolution{
    const distinctAll=new Map<string,AgyUserOrigin>();
    const distinctLive=new Map<string,AgyUserOrigin>();
    let hasStale=false;
    for(const id of active.confirmedMessageIds){
      const state=this.userRequests.originState({id,roomId});
      if(state.kind==='absent')continue;
      const key=originKeyOf(state.origin);
      distinctAll.set(key,state.origin);
      if(state.kind==='live')distinctLive.set(key,state.origin);
      else hasStale=true;
    }

    let hasPendingStale=false;
    for(const id of active.pendingMidturnMessageIds){
      const state=this.userRequests.originState({id,roomId});
      if(state.kind==='absent')continue;
      const key=originKeyOf(state.origin);
      if(state.kind==='stale'){
        hasPendingStale=true;
        distinctAll.set(key,state.origin);
        hasStale=true;
      }else if(distinctAll.size>0&&!distinctAll.has(key)){
        distinctAll.set(key,state.origin);
        distinctLive.set(key,state.origin);
      }
    }
    if(distinctAll.size>1)return{kind:'ambiguous',origins:[...distinctAll.values()]};
    if(!distinctAll.size)return{kind:'none'};
    if(hasStale||hasPendingStale||distinctLive.size!==1)return{kind:'stale'};
    return{kind:'unique',origin:distinctLive.values().next().value!};
  }

  private submittedPrompt(peerId:string,allowPaused=false){
    const room=this.store.cooperationFor(peerId),entry=room&&this.live.get(room.id);
    const route=entry?.opened.route,active=entry?.active,submittedAt=active?.submittedAt;
    if(!room||!route||!active||submittedAt===undefined||route.memberId!==peerId||route.membershipId!==room.membershipId||!this.current(route,allowPaused))return;
    const endpoint=this.store.endpoint(peerId);
    if(endpoint&&endpoint.runtimeId!==route.generation||this.adapter.promptInProgress&&!this.adapter.promptInProgress(route,active.originMessageId))return;
    return{route,active,submittedAt};
  }

  activeTaskProvenance(peerId:string):{messageIds:readonly string[];user:OriginResolution}|undefined{
    const current=this.submittedPrompt(peerId);
    if(current)return{messageIds:current.active.confirmedMessageIds.slice(),user:this.resolveActiveOrigin(current.route.roomId,current.active)};
  }


  activeDelivery(peerId:string):AgyActiveDelivery|undefined{
    const current=this.submittedPrompt(peerId,true);
    if(!current)return;
    const {route,active,submittedAt}=current;
    const progress=this.adapter.turnProgress(route);
    const midturnOffered:AgyActiveDeliveryCopy[]=[];
    const midturnObserved:AgyActiveDeliveryCopy[]=[];
    for(const batch of active.midturnBatches.values()){
      if(batch.observed){
        for(const copy of batch.claims)midturnObserved.push({...copy});
      }else if(!batch.settled){
        for(const copy of batch.claims)midturnOffered.push({...copy});
      }
    }
    return{
      roomId:route.roomId,
      membershipId:route.membershipId,
      sessionId:route.sessionId,
      generation:route.generation,
      startedAt:submittedAt,
      ...(progress?{progress:{...progress}}:{}),
      initialClaims:active.initialClaims.map(copy=>({...copy})),
      midturnOffered,
      midturnObserved,
    };
  }
  handoffReady():boolean{
    return !this.jobs.size&&!this.closes.size&&[...this.live.values()].every(entry=>entry.opened.state==='ready'||entry.opened.state==='offline');
  }

  drain(paused:boolean):void{this.draining=paused;if(!paused)this.ports.wake();}

  private findLive(kind:'mcp'|'hook',token:string):Live|undefined{
    if(!token)return;
    return[...this.live.values()].find(value=>(kind==='mcp'?value.token:value.hookToken)===token);
  }

  private cleanupHookBundle(entry:Live):void{
    const bundle=entry.hookBundle;
    if(!bundle)return;
    entry.hookBundle=undefined;
    removeAgyLaunchHookBundle(bundle);
  }

  private async verifyOwnedChild(kind:'mcp'|'hook',token:string,childPid:number,childProcStart?:string,allowPaused=false,deadline?:number){
    const live=this.findLive(kind,token);
    if(!live||!allowPaused&&live.compacting)throw gate();
    const route=live.opened.route,member=this.current(route,allowPaused);
    if(!member)throw gate();
    const owned=this.adapter.ownedProcess(route);
    if(!owned)throw gate();
    const hookLimit=hookBudget('agy','PreInvocation').request;
    const ancestryTimeout=kind==='hook'?remainingTime(deadline,hookLimit):10000;
    const chain=await processAncestors(childPid,kind==='hook'?6:24,ancestryTimeout);
    const ownedIdx=chain.findIndex((value,index)=>index>=1&&value.pid===owned.pid&&value.startedAt===owned.startedAt);
    const rejectProvenance=(reason:string,message:string):never=>{
      const err=new BridgeError('agy_mcp_unverified',message);
      if(kind==='hook'){
        const faultKey='provenance:'+reason;
        if(!live.reportedHookFaults.has(faultKey)){
          live.reportedHookFaults.add(faultKey);
          this.store.faults.failedOnce('agy_hook_provenance:'+route.generation+':'+reason,err);
          this.store.event('agy.hook.provenance_rejected',{roomId:route.roomId,memberId:route.memberId,generation:route.generation,reason,ownedIdx});
        }
      }
      throw err;
    };
    if(chain[0]?.pid!==childPid||(childProcStart!==undefined&&chain[0]?.startedAt!==childProcStart)||ownedIdx<1)
      rejectProvenance('ancestry','AGY 工具窗口不属于已核验的原生房间进程。');
    if(kind==='hook'){
      const bundle=live.hookBundle;
      if(!bundle)rejectProvenance('bundle_missing','AGY 钩子缺少启动归属证明。');


      if(!matchesOfficialHookImage(chain[0]?.image,bundle!))
        rejectProvenance('image','AGY 钩子进程映像不符合已配置的 runtime Node。');

      const agyIdx=owned.contained?ownedIdx-1:ownedIdx;
      const validDepth=process.platform==='win32'?agyIdx===2:(agyIdx===1||agyIdx===2);
      if(!validDepth)rejectProvenance('depth','AGY 钩子进程层级不符合原生钩子启动路径。');
      if(owned.contained&&!matchesExecutableImage(chain[agyIdx]?.image,owned.executable))
        rejectProvenance('host_image','AGY 钩子宿主进程映像不符合已配置的原生程序。');
      const hasShell=agyIdx===2;
      const argTimeout=remainingTime(deadline,hookLimit);
      const [hookArgs,shellArgs]=await Promise.all([
        processArguments(chain[0]!,argTimeout),
        hasShell?processArguments(chain[1]!,argTimeout):Promise.resolve(undefined),
      ]);
      if(!matchesOfficialHookArgs(hookArgs,bundle!))
        rejectProvenance('hook_argv','AGY 钩子进程参数不符合官方钩子入口。');
      if(hasShell&&(!shellArgs||!matchesOfficialHookShell(chain[1]!,shellArgs,bundle!)))
        rejectProvenance('shell_argv','AGY 钩子父进程不符合原生钩子启动外壳。');
    }
    const current=this.current(route,allowPaused);
    if(!current||!allowPaused&&live.compacting)throw gate();
    const osStartMs=kind==='hook'&&chain[0]?.startedAt?(await processStartWallClock())(chain[0].startedAt):undefined;
    return{live,route,current,osStartMs};
  }


  async mcpIdentity(token:string,bridgePid:number,bridgeProcStart:string){
    const {live,route,current}=await this.verifyOwnedChild('mcp',token,bridgePid,bridgeProcStart,false);
    return{peer:current.peer,actor:{host:'agy',memberId:current.peer.id,sessionId:route.sessionId,callId:randomUUID()} satisfies Actor,
      route,capabilities:live.opened.capabilities};
  }

  private batchTarget(route:AgyRoute,agyKind?:AgyTranscriptBatchKind):RoomBatchTarget{
    return{membershipId:route.membershipId,sessionId:route.sessionId,epoch:route.generation,transport:'agy',...(agyKind?{agyKind}:{})};
  }


  activePromptIds(peerId:string):ReadonlySet<string>|undefined{
    const room=this.store.cooperationFor(peerId),live=room&&this.live.get(room.id);
    if(!live||live.opened.route.memberId!==peerId||live.opened.route.membershipId!==room.membershipId)return;
    const active=live.active;
    if(!active||active.submittedAt===undefined||!active.initialClaims.length)return;
    if(this.adapter.promptInProgress&&!this.adapter.promptInProgress(live.opened.route,active.originMessageId))return;
    return new Set(active.initialClaims.map(copy=>copy.messageId));
  }


  transcriptSource(peer:Peer,membershipId:string):{file:string;root?:AgyTranscriptRoot;activePromptIds?:ReadonlySet<string>}|undefined{
    const room=this.store.cooperationFor(peer.id);
    if(room?.kind!=='room'||room.membershipId!==membershipId||!peer.sessionId)return;
    const live=this.live.get(room.id);
    if(live&&live.opened.route.membershipId===membershipId&&live.opened.route.sessionId===peer.sessionId){
      const root=live.opened.transcriptRoot;
      const file=live.active?.transcriptPath??(root?path.join(root.realRoot,'brain',peer.sessionId,'.system_generated','logs','transcript.jsonl'):undefined);
      if(!file)return;
      const activeIds=this.activePromptIds(peer.id);
      return{file,root,...(activeIds?{activePromptIds:activeIds}:{})};
    }
    const scope={roomId:room.id,memberId:peer.id,membershipId};
    if(this.adapter.ownedSession(scope)!==peer.sessionId)return;
    const root=this.adapter.ownedTranscriptRoot?.(scope);
    if(!root)return;
    return{file:path.join(root.realRoot,'brain',peer.sessionId,'.system_generated','logs','transcript.jsonl'),root};
  }

  private transcriptCandidate(active:NonNullable<Live['active']>,route:AgyRoute,transcriptRoot?:AgyTranscriptRoot):string|undefined{
    if(active.transcriptPath)return active.transcriptPath;
    if(!transcriptRoot)return;
    return path.join(transcriptRoot.realRoot,'brain',route.sessionId,'.system_generated','logs','transcript.jsonl');
  }

  private async tryVerifyPromptFromTranscript(live:Live,active:NonNullable<Live['active']>,route:AgyRoute,notice?:RuntimeNotice):Promise<boolean>{
    const token=active.promptToken;
    if(!token)return false;
    const transcriptRoot=live.opened.transcriptRoot;
    const candidate=this.transcriptCandidate(active,route,transcriptRoot);
    if(!candidate)return false;
    const cursor=active.promptCursor??(active.promptCursor=createTranscriptCursor());
    const scanned=await scanAgyTranscriptBatchesAsync(candidate,route.sessionId,cursor,transcriptRoot);
    const hit=scanned.get(token.id);
    if(!hit||hit.kind!=='prompt')return false;
    const target=this.batchTarget(route,'prompt');
    if(!readVerifiedRoomBatch(this.store,target,token,{orderedIds:hit.shortIds}))return false;
    return this.store.transaction(()=>{
      const proved=observeRoomBatch(this.store,target,token,hit.shortIds,'AGY prompt transcript verified at turn end');
      if(proved&&notice){
        const noticePeer=this.current(route,true)?.peer;
        if(noticePeer)this.ports.workNoticeOutcome?.(noticePeer,notice.id,'submitted');
      }
      return proved;
    });
  }

  private settleObservedMidturnFromTranscript(live:Live,active:NonNullable<Live['active']>,route:AgyRoute):void{
    const transcriptRoot=live.opened.transcriptRoot;
    const candidate=this.transcriptCandidate(active,route,transcriptRoot);
    if(!candidate)return;
    const unsettled=[...active.midturnBatches.values()].filter(batch=>!batch.settled);
    if(!unsettled.length)return;

    const scanned=scanAgyTranscriptBatches(candidate,route.sessionId,live.transcriptCursor,transcriptRoot);
    const target=this.batchTarget(route,'midturn');
    const verified=unsettled.flatMap(batch=>{
      const hit=scanned.get(batch.token.id);
      if(!hit||(hit.kind??'midturn')!=='midturn'||hit.stepIndex<batch.expectedStepIndex)return[];
      if(!readVerifiedRoomBatch(this.store,target,batch.token,{orderedIds:hit.shortIds}))return[];
      return[{batch,hit}];
    });
    if(!verified.length)return;
    const committed:MidturnBatch[]=[];
    this.store.transaction(()=>{
      for(const {batch,hit} of verified){
        if(observeRoomBatch(this.store,target,batch.token,hit.shortIds,'AGY PreInvocation transcript step '+hit.stepIndex)){
          committed.push(batch);
        }
      }
    });

    for(const batch of committed){
      batch.settled=true;
      batch.observed=true;
      const confirmedSet=new Set(batch.messageIds);
      active.pendingMidturnMessageIds=active.pendingMidturnMessageIds.filter(id=>!confirmedSet.has(id));
      for(const id of batch.messageIds){
        if(!active.confirmedMessageIds.includes(id))active.confirmedMessageIds.push(id);
      }
    }
    if(committed.length)this.userRequests.sweep();
  }


  async hookEvent(input:AgyHookEventInput,connected?:()=>boolean):Promise<{inject_text?:string}>{

    if(connected?.()===false)return{};
    const preLive=this.findLive('hook',input.token);
    if(!preLive)throw gate();
    if(preLive.opened.route.sessionId!==input.conversation_id)throw gate();
    const initialActive=preLive.active;
    if(!initialActive)return{};
    const hasUnsettledAtEntry=[...initialActive.midturnBatches.values()].some(b=>!b.settled);
    const requestBudget=hookBudget('agy','PreInvocation').request;
    const probeBudget=hasUnsettledAtEntry?requestBudget:Math.max(1,requestBudget-AGY_HOOK_CLAIM_RESERVE_MS);
    const probeDeadline=hookDeadline(Math.min(input.started_at,Date.now()),probeBudget);
    if(performance.now()>=probeDeadline)return{};
    let verifiedChild:Awaited<ReturnType<AgyRoomRuntime['verifyOwnedChild']>>;
    try{
      verifiedChild=await this.verifyOwnedChild('hook',input.token,input.hook_pid,undefined,true,probeDeadline);
    }catch(error){
      if(error instanceof BridgeError&&(error.code==='timeout'||
        (performance.now()>=probeDeadline&&(error.code==='process_census_incomplete'||error.code==='process_identity_unknown'))))return{};
      throw error;
    }
    const {live,route,osStartMs}=verifiedChild;
    if(route.sessionId!==input.conversation_id)throw gate();
    if(live!==preLive||live.active!==initialActive||connected?.()===false)return{};
    if(initialActive.submittedAt===undefined||input.started_at<initialActive.submittedAt)return{};

    if(osStartMs===undefined||osStartMs<initialActive.submittedAt)return{};
    if(this.adapter.promptInProgress&&!this.adapter.promptInProgress(route,initialActive.originMessageId))return{};
    const invNum=input.invocation_num??0;
    if(input.event!=='PreInvocation'||!Number.isSafeInteger(invNum)||invNum<1)return{};

    if(invNum<=initialActive.lastInvocationNum){
      const err=new BridgeError('agy_hook_invocation_reused','同一提示的 PreInvocation 序号不能重复使用。');
      if(!live.reportedHookFaults.has('reused')){
        live.reportedHookFaults.add('reused');
        this.store.faults.failedOnce('agy_hook_invocation_reused:'+route.generation,err);
        this.store.event('agy.hook.invocation_reused',{roomId:route.roomId,memberId:route.memberId,generation:route.generation,invocationNum:invNum});
      }
      throw err;
    }

    if(invNum>initialActive.lastInvocationNum+MAX_HOOK_INVOCATION_STEP){
      if(!initialActive.jumpReported){
        initialActive.jumpReported=true;
        const err=new BridgeError('agy_hook_invocation_jump','PreInvocation 序号跨步超出允许窗口。');
        this.store.faults.failedOnce('agy_hook_invocation_jump:'+route.generation,err);
        this.store.event('agy.hook.invocation_jump',{roomId:route.roomId,memberId:route.memberId,generation:route.generation,invocationNum:invNum,lastInvocationNum:initialActive.lastInvocationNum});
      }
      const pendingJump=initialActive.pendingJumpInvNum;
      if(pendingJump!==undefined&&invNum>pendingJump&&invNum<=pendingJump+MAX_HOOK_INVOCATION_STEP){
        initialActive.pendingJumpInvNum=undefined;
        initialActive.lastInvocationNum=invNum;
      }else{
        initialActive.pendingJumpInvNum=invNum<Number.MAX_SAFE_INTEGER-MAX_HOOK_INVOCATION_STEP?invNum:undefined;
        return{};
      }
    }else{
      initialActive.pendingJumpInvNum=undefined;
      initialActive.lastInvocationNum=invNum;
    }
    const effectiveStart=Math.min(osStartMs,input.started_at,Date.now());
    const claimDeadline=hookDeadline(effectiveStart,Math.max(1,hookBudget('agy','PreInvocation').request-AGY_HOOK_CLAIM_RESERVE_MS));
    if(input.initial_num_steps!==undefined&&input.initial_num_steps>initialActive.minStepIndex){
      initialActive.minStepIndex=input.initial_num_steps;
    }

    if(!initialActive.transcriptPath&&input.transcript_path){
      const safe=resolveSafeAgyTranscriptPath(input.transcript_path,route.sessionId,live.opened.transcriptRoot);
      if(safe)initialActive.transcriptPath=safe;
    }
    this.settleObservedMidturnFromTranscript(live,initialActive,route);
    if(this.draining||live.compacting||!this.ports.renderMidturn)return{};
    if(performance.now()>=claimDeadline)return{};
    const member=this.current(route);
    if(!member||this.ports.profileHeld?.(member.peer))return{};
    const pending=this.pending(member);
    if(!this.ports.wakeWork(pending).length)return{};
    let batch=this.selectPendingBatch(pending);
    if(!batch.length)return{};
    const batchId=randomUUID();
    let rendered=this.ports.renderMidturn(live.opened,batch,batchId);
    if(rendered&&!rendered.selected&&rendered.count<batch.length&&batch.slice(rendered.count).some(original=>original.message.intent==='operator')){
      const operators=batch.filter(original=>original.message.intent==='operator');
      if(operators.length){
        batch=operators;
        rendered=this.ports.renderMidturn(live.opened,batch,batchId);
      }
    }
    if(!rendered||!Number.isInteger(rendered.count)||rendered.count<1||rendered.count>batch.length||!rendered.text)return{};
    const selected=rendered.selected??batch.slice(0,rendered.count);
    if(!selected.length)return{};

    if(live.active!==initialActive||connected?.()===false||performance.now()>=claimDeadline)return{};
    if(this.adapter.promptInProgress&&!this.adapter.promptInProgress(route,initialActive.originMessageId))return{};

    const hasUnsettled=[...initialActive.midturnBatches.values()].some(b=>!b.settled);
    const candidate=this.transcriptCandidate(initialActive,route,live.opened.transcriptRoot);
    if(candidate&&!hasUnsettled)initTranscriptCursorAtEnd(candidate,route.sessionId,live.transcriptCursor,live.opened.transcriptRoot,{force:true});
    const token:RoomReceiptToken={id:batchId,anchor:selected[0]!.message.id};
    let claimedCopies:AgyActiveDeliveryCopy[];
    try{

      const claimed=claimRoomBatch(this.store,this.batchTarget(route,'midturn'),selected.map(original=>original.delivery),token);
      const topics=new Map(selected.map(original=>[original.message.id,original.message.topicId]));
      claimedCopies=claimed.map(item=>{
        const topicId=topics.get(item.id);
        return{messageId:item.id,...(topicId?{topicId}:{}),attempts:item.claim.attempts,epoch:item.claim.epoch??route.generation};
      });
    }catch(error){
      if(error instanceof BridgeError&&(error.code==='room_claim_changed'||error.code==='agy_claim_changed'))return{};
      throw error;
    }
    const selectedIds=selected.map(original=>original.message.id);
    initialActive.midturnBatches.set(batchId,{
      token,
      messageIds:selectedIds,
      claims:claimedCopies,
      expectedStepIndex:Math.max(initialActive.minStepIndex,input.initial_num_steps??0),
      settled:false,
      observed:false,
    });
    for(const id of selectedIds)initialActive.pendingMidturnMessageIds.push(id);
    this.userRequests.sweep();
    return{inject_text:rendered.text};
  }

  private selectPendingBatch(pending:readonly RoomPendingActivity[]):AgyRoomOriginal[]{

    const ordered=pending.slice(MAX_BATCH).some(original=>original.message.intent==='operator')
      ?pending.filter(original=>original.message.intent==='operator').slice(0,MAX_BATCH)
      :pending.slice(0,MAX_BATCH);
    const items:AgyRoomOriginal[]=[];
    for(const original of ordered){
      const message=this.store.rooms.message(original.message.id);
      if(message)items.push({message,delivery:original.delivery});
    }
    return items;
  }

  private async settleUnverifiedMidturn(live:Live,active:NonNullable<Live['active']>,route:AgyRoute):Promise<void>{
    const unsettled=[...active.midturnBatches.values()].filter(batch=>!batch.settled);
    if(!unsettled.length)return;

    const transcriptRoot=live.opened.transcriptRoot;
    const candidate=this.transcriptCandidate(active,route,transcriptRoot);
    const scanned=candidate
      ?await scanAgyTranscriptBatchesAsync(candidate,route.sessionId,live.transcriptCursor,transcriptRoot)
      :undefined;
    const target=this.batchTarget(route,'midturn');
    const outcomes=unsettled.map(batch=>{
      const hit=scanned?.get(batch.token.id);
      const verified=!!hit&&(hit.kind??'midturn')==='midturn'&&hit.stepIndex>=batch.expectedStepIndex&&!!readVerifiedRoomBatch(this.store,target,batch.token,{orderedIds:hit.shortIds});
      return{batch,hit,verified};
    });
    this.store.transaction(()=>{
      for(const {batch,hit,verified} of outcomes){
        if(verified&&hit){
          if(observeRoomBatch(this.store,target,batch.token,hit.shortIds,'AGY PreInvocation transcript verified at turn end')){
            batch.observed=true;
          }
        }else{
          const failed=failRoomBatch(this.store,target,batch.token,'agy_midturn_unconfirmed');
          if(failed!==undefined){
            for(const saved of failed){
              const message=this.store.rooms.message(saved.messageId);
              if(message)this.ports.deliveryHeld?.(message,saved,'agy_midturn_unconfirmed');
            }
          }else{

            this.store.faults.failed('agy_midturn_receipt_missing:'+batch.token.id,
              new BridgeError('agy_midturn_receipt_missing','轮中持久回执不可读，按未知保守结算。'));
            for(const claim of batch.claims){
              const key={messageId:claim.messageId,membershipId:route.membershipId};
              const copy=this.store.rooms.delivery(key);
              if((copy?.state!=='sending'&&copy?.state!=='runtimeQueued')||copy.epoch!==route.generation||copy.attempts!==claim.attempts)continue;
              const saved=this.store.rooms.transition(key,'unknown',{
                expected:{attempts:claim.attempts,epoch:route.generation},
                error:'agy_midturn_unconfirmed',
              });
              if(saved){
                const message=this.store.rooms.message(saved.messageId);
                if(message)this.ports.deliveryHeld?.(message,saved,'agy_midturn_unconfirmed');
              }
            }
          }
        }
      }
    });
    for(const {batch} of outcomes)batch.settled=true;
  }

  status(roomId:string):AgyRoomStatus|undefined{
    const member=this.store.rooms.members(roomId).find(entry=>this.store.getPeer(entry.peerId)?.host==='agy');
    if(!member)return;
    const scope={roomId,memberId:member.peerId,membershipId:member.id};
    const status=this.store.setting<StoredAgyRoomStatus>(statusKey(member.peerId));
    const current:StoredAgyRoomStatus=status?.membershipId===scope.membershipId?status:{state:hostEnabled(this.config,'agy')?'offline':'disabled',memberId:scope.memberId,membershipId:scope.membershipId};
    const route=this.live.get(roomId)?.opened.route;
    const progress=current.state==='busy'&&route&&scopeKey(route)===scopeKey(scope)&&this.current(route,true)
      ?this.adapter.turnProgress(route):undefined;
    const status_text=agyStatusText({...current,progress,now:Date.now(),member:roomMemberName(this.store.peer(member.peerId))});
    return{...current,...(progress?{progress}:{}),...(status_text?{status_text}:{})};
  }

  deliveryTurn(peer:Peer,endpoint:Endpoint):DeliveryTurnEvidence|undefined{
    const member=this.store.cooperationFor(peer.id),entry=member&&this.live.get(member.id);
    if(!entry)return;
    const route=entry.opened.route;
    if(route.memberId!==peer.id||!this.current(route))return;
    if(!endpoint?.active||endpoint.mode!=='agy-acp'||endpoint.runtimeId!==route.generation||endpoint.epoch!==route.generation)return;

    const progress=this.adapter.turnProgress(route);
    if(progress)return{kind:progress.kind==='submitted'?'starting':'working',at:progress.at};
    if(entry.completedAt!==undefined)return{kind:'completed',at:entry.completedAt};
  }

  private setStatus(member:Member,state:AgyRoomStatus['state'],extra:Pick<AgyRoomStatus,'code'|'nextAt'|'failures'|'recoveryPossible'>={}):void{
    const value:StoredAgyRoomStatus={state,memberId:member.peer.id,membershipId:member.member.id,...extra};
    const previous=this.store.setting<StoredAgyRoomStatus>(statusKey(member.peer.id));
    if(previous?.state===value.state&&previous.code===value.code&&previous.nextAt===value.nextAt&&previous.failures===value.failures&&
      previous.membershipId===value.membershipId&&previous.recoveryPossible===value.recoveryPossible)return;
    this.store.transaction(()=>{
      this.store.setSetting(statusKey(member.peer.id),value);
      const prior=this.store.getPeer(member.peer.id);
      if(prior&&prior.state!==roomState[state])this.store.updatePeer(member.peer.id,{state:roomState[state]});
      if(value.code!==previous?.code&&value.code)this.store.event('agy.room.status',{roomId:member.room.id,...value},
        this.store.rooms.members(member.room.id).map(current=>current.peerId));
    });
  }

  private find(scope:AgyMemberScope):Member|undefined{
    const peer=this.store.getPeer(scope.memberId),room=this.store.rooms.room(scope.roomId);
    if(!peer||peer.host!=='agy'||peer.owner!=='nxbridge'||room?.kind!=='room'||room.archived)return;
    const member=this.store.rooms.membership(room.id,peer.id);
    if(member?.id===scope.membershipId)return{room,member,peer,scope};
  }

  private enabled(member:Member):boolean{
    return !this.stopping&&hostEnabled(this.config,'agy')&&memberEnabled(this.store,member.peer);
  }

  private requireWork(scope:AgyMemberScope):Member{
    const member=this.find(scope);
    if(this.draining||!member||member.room.paused||!this.enabled(member))throw gate();
    return member;
  }

  private current(route:AgyRoute,allowPaused=false):Member|undefined{
    const live=this.live.get(route.roomId),member=this.find(route);
    if(live&&sameRoute(live.opened.route,route)&&member&&this.enabled(member)&&(allowPaused||!member.room.paused)&&member.peer.sessionId===route.sessionId)return member;
  }


  poll():void{
    if(this.stopping)return;
    this.userRequests.sweep();
    for(const [roomId,entry] of this.live){
      const member=this.find(entry.opened.route);
      if(!member||!this.enabled(member))this.close(roomId,entry);
    }
    if(this.draining)return;
    for(const room of this.store.rooms.activeGroups()){
      const member=this.store.rooms.members(room.id).find(candidate=>{
        const peer=this.store.getPeer(candidate.peerId);
        return peer?.host==='agy'&&peer.owner==='nxbridge';
      });
      if(!member)continue;
      const scope={roomId:room.id,memberId:member.peerId,membershipId:member.id},current=this.find(scope)!;
      if(!this.enabled(current)){this.setStatus(current,'disabled');continue;}
      if(room.paused||this.jobs.has(room.id)||this.closes.has(room.id))continue;
      const entry=this.live.get(room.id),status=this.status(room.id);
      if(status?.state==='disabled')this.setStatus(current,entry?.opened.state??'offline');
      const recovery=entry?.opened.state==='held'?this.adapter.heldRecovery(entry.opened.route)??entry.recoveryBlock?.code:undefined;
      if(entry&&recovery&&recovery!=='available'){
        if(status?.code!==recovery||!entry.recoveryBlock?.notified)this.store.faults.sync('agy_room_recovery:'+room.id,()=>
          this.recordRecoveryBlock(current,entry,recovery));
        continue;
      }
      if(recovery==='available'&&entry?.recoveryBlock?.code==='agy_recovery_active_tools'){
        delete entry.recoveryBlock;
        this.setStatus(current,'held',{code:'agy_stop_unverified',failures:status?.failures,recoveryPossible:true});
      }
      if(entry&&entry.opened.state!=='ready'&&recovery!=='available'||
        status?.nextAt!==undefined&&status.nextAt>Date.now())continue;
      const activation=formationActivation(this.store,current.peer.id);
      if(activation?.state==='blocked'||!activation&&!this.ports.wakeWork(this.pending(current)).length)continue;

      const job=Promise.resolve().then(()=>this.run(scope)).catch(error=>{
        const fresh=this.find(scope);
        if(fresh&&this.enabled(fresh)){
          const code=codeOf(error);
          if(activation&&code.startsWith('formation_'))recordFormationFailure(this.store,fresh.peer,activation,error);
          this.failed(fresh,code);
        }
      }).finally(()=>{if(this.jobs.get(room.id)===job)this.jobs.delete(room.id);});
      this.jobs.set(room.id,job);
    }
  }

  private pending(member:Member):RoomPendingActivity[]{
    return this.store.rooms.pendingGroupActivity(member.peer.id).filter(original=>original.delivery.membershipId===member.member.id);
  }

  private failed(member:Member,code:string,state:AgyRoomStatus['state']='offline',recoveryPossible?:true):void{
    if(code==='agy_room_changed'||code==='agy_claim_changed')return;
    const failures=Math.min(6,(this.status(member.room.id)?.failures??0)+1);
    const delay=permanentHold.has(code)?300000:code==='agy_quota'?120000:code==='agy_login_required'||code==='agy_unavailable'?30000:
      Math.min(120000,5000*2**(failures-1));
    this.setStatus(member,state,{code,nextAt:state!=='held'||recoveryPossible?Date.now()+delay:undefined,failures,recoveryPossible});
  }

  private async run(scope:AgyMemberScope):Promise<void>{
    let member=this.requireWork(scope),entry=this.live.get(scope.roomId);
    const activation=formationActivation(this.store,scope.memberId),source=activation?.ownership;
    const authorize=()=>{
      this.requireWork(scope);
      if(activation){
        verifyFormationActivationTarget(this.store,scope.memberId,activation);
        verifyFormationActivationOrigin(this.store,this.config,activation);
      }
    };
    if(entry?.opened.state==='ready'&&!this.ports.wakeWork(this.pending(member)).length)return;
    if(entry?.opened.state==='held'){
      const held=entry,route=held.opened.route;
      const recovery=this.adapter.recoverHeld(route,()=>{
        const current=this.current(route);
        if(!current||!this.ports.wakeWork(this.pending(current)).length)throw gate();
        this.setStatus(current,'held',{code:'agy_recovery_resetting',failures:this.status(scope.roomId)?.failures});
      });
      held.resetting=recovery;
      try{
        if(!await recovery||this.closes.has(scope.roomId))return;
        entry=undefined;
        const current=this.find(scope);
        if(!current||!this.enabled(current))return;
        this.setStatus(current,'offline');
        if(current.room.paused)return;
      }catch(error){
        const current=this.find(scope);
        if(current&&this.enabled(current)&&codeOf(error)!=='agy_room_changed'){
          if(this.live.get(scope.roomId)===held){
            this.recordRecoveryBlock(current,held,'agy_recovery_close_unverified');
          }else this.failed(current,'agy_disconnected');
        }
        return;
      }finally{delete held.resetting;}
    }
    if(!entry){

      const previous=new Map([...this.store.rooms.members(scope.roomId,true),...this.store.rooms.leftMemberships(scope.memberId)].map(old=>[old.id,old]));
      for(const old of previous.values()){
        if(old.id===scope.membershipId||this.store.getPeer(old.peerId)?.host!=='agy')continue;
        const state=await this.adapter.previousProcessState({roomId:old.roomId,memberId:old.peerId,membershipId:old.id});
        if(state==='alive'||state==='unknown')throw new BridgeError('agy_previous_unresolved','先前的 AGY 房间进程仍待核验。');
      }
      member=this.requireWork(scope);
      if(!activation&&!this.ports.wakeWork(this.pending(member)).length)return;
      authorize();
      const token=randomUUID(),abort=new AbortController();
      let hookToken:string|undefined;
      let hookBundle:AgyLaunchHookBundle|undefined;
      const sessionId=this.adapter.ownedSession(scope)??source?.sessionId;
      if(!sessionId&&(member.peer.sessionId||detachedFormationLaunch(this.store,scope.memberId)))
        throw new BridgeError('agy_previous_unresolved','未能核实这个成员的原 Gemini 会话，请从组队入口核对原成员。');
      this.setStatus(member,'starting',{failures:this.status(member.room.id)?.failures});
      this.openings.set(scope.roomId,abort);
      let opened:AgyOpenResult;
      try{
        const hook=this.ports.hookConfig?.();
        hookToken=hook?randomUUID():undefined;
        hookBundle=hook&&hookToken?createAgyLaunchHookBundle(hook.home,{token:hookToken,entry:hook.entry,node:hook.node}):undefined;
        opened=await this.adapter.openOwned({scope,cwd:member.peer.cwd,executable:agyExecutable(this.config),
          intent:sessionId?'resume':'create',expectedSessionId:sessionId??undefined,
          ...(source?{restoreFrom:source}:{}),

          ...(hookBundle?{addDirs:[hookBundle.dir],...(process.platform==='win32'?{extraEnv:{[AGY_HOOK_NODE_ENV]:hookBundle.node}}:{})}:{}),
          mcpServers:this.ports.mcpServers?.(scope,token),authorize,signal:abort.signal,
          beforeCreate:activation&&(()=>{authorize();updateFormationActivation(this.store,scope.memberId,activation,'submitted');})});
      }catch(error){
        if(hookBundle)removeAgyLaunchHookBundle(hookBundle);
        throw error;
      }finally{this.openings.delete(scope.roomId);}
      entry={opened,token,hookToken,hookBundle,transcriptCursor:createTranscriptCursor(),reportedHookFaults:new Set()};
      this.live.set(scope.roomId,entry);
      try{
        this.store.transaction(()=>{
          member=this.requireWork(scope);
          if(activation)verifyFormationActivationTarget(this.store,scope.memberId,activation);
          if(scopeKey(opened.route)!==scopeKey(scope)||sessionId&&sessionId!==opened.route.sessionId)throw gate();
          this.store.updatePeer(member.peer.id,{sessionId:opened.route.sessionId,permission:opened.permission,
            ...(activation?{launchFailure:undefined}:{})});
          this.ports.registered?.(opened,this.store.peer(member.peer.id));
          this.setStatus(member,opened.state,opened.state==='held'?{code:'agy_idle_unverified'}:{});
          if(activation)finishFormationActivation(this.store,member.peer.id,activation);
        });
        if(!this.current(opened.route))throw gate();
        this.adapter.activateOwned(opened.route);
      }catch(error){
        await this.close(scope.roomId,entry);
        throw error;
      }
    }
    if(entry.opened.state!=='ready')return;
    if(this.ports.prepareProfile&&!await this.ports.prepareProfile(this.store.peer(member.peer.id)))return;
    const pending=this.pending(member);
    if(!this.ports.wakeWork(pending).length)return;

    const preRenderOperatorIds=new Set(pending.filter(original=>original.message.intent==='operator').map(original=>original.message.id));
    let batch=this.selectPendingBatch(pending);
    if(!batch.length)return;
    const route=entry.opened.route;
    const promptBatchId=randomUUID();
    let rendered=await this.ports.render(entry.opened,batch,this.adapter.contextRecoveryNeeded(route),promptBatchId);
    if(!Number.isInteger(rendered.count)||rendered.count<1||rendered.count>batch.length||!rendered.content.length)
      throw new BridgeError('agy_render_unavailable','AGY 原文暂无法以当前宿主能力完整投递。');

    if(!rendered.selected&&rendered.count<batch.length&&batch.slice(rendered.count).some(original=>original.message.intent==='operator')){
      const operators=batch.filter(original=>original.message.intent==='operator');
      if(operators.length){
        batch=operators;
        rendered=await this.ports.render(entry.opened,batch,this.adapter.contextRecoveryNeeded(route),promptBatchId);
        if(!Number.isInteger(rendered.count)||rendered.count<1||rendered.count>batch.length||!rendered.content.length)
          throw new BridgeError('agy_render_unavailable','AGY 原文暂无法以当前宿主能力完整投递。');
      }
    }
    const {content,count,imageScope,rules,contextRecovery}=rendered;
    const selected=rendered.selected??batch.slice(0,count),first=selected[0]!;
    if(this.draining)return;

    const arrivedOperator=this.pending(member).some(original=>original.message.intent==='operator'&&!preRenderOperatorIds.has(original.message.id));
    if(arrivedOperator){
      this.ports.wake();return;
    }
    let claims:DeliveryClaim[]=[];
    let rulesDelivery:MemberRuleDelivery|undefined;
    let notice:RuntimeNotice|undefined;
    const prompt=[...content],noticeBudget=IMAGE_LIMITS.textBytes-content.reduce((bytes,block)=>bytes+(block.type==='text'?Buffer.byteLength(block.text):0),0);
    const imageScopes=new Set(imageScope?[imageScope]:[]);
    let observed=false;
    let drainFenced=false;
    const firstOrigin=this.userRequests.origin(first.message);
    const promptToken:RoomReceiptToken|undefined=rendered.promptBatchOmitted?undefined:{id:promptBatchId,anchor:first.message.id};
    const promptCursor=createTranscriptCursor();
    const activeState:NonNullable<Live['active']>={
      originMessageId:first.message.id,
      minStepIndex:0,
      lastInvocationNum:0,
      initialClaims:[],
      promptToken,
      promptCursor,
      confirmedMessageIds:selected.map(original=>original.message.id),
      pendingMidturnMessageIds:[],
      imageScopes,
      midturnBatches:new Map(),
    };
    const preCandidate=this.transcriptCandidate(activeState,route,entry.opened.transcriptRoot);
    if(preCandidate)initTranscriptCursorAtEnd(preCandidate,route.sessionId,promptCursor,entry.opened.transcriptRoot,{force:true});
    entry.active=activeState;
    try{
      const result=await this.adapter.sendOwned(route,{
        origin:{messageId:first.message.id,senderMemberId:first.message.senderId,
          senderSessionId:firstOrigin?.sessionId??this.store.getPeer(first.message.senderId)?.sessionId??''},
        content:prompt,contextRecovery,
        beforeSubmit:()=>{
          if(this.draining){drainFenced=true;return false;}
          const current=this.current(route);
          if(!current||this.ports.profileHeld?.(current.peer))return false;
          try{
            claims=this.store.transaction(()=>{
              const claimed=selected.map(({delivery})=>{
                if(!this.store.rooms.claim(delivery,route.generation,delivery.attempts))throw claimChanged();
                return {...delivery,attempts:delivery.attempts+1,epoch:route.generation};
              });
              if(this.ports.rulesSubmitting){
                const admission=this.ports.rulesSubmitting(route,rules);
                if(!admission)throw claimChanged();
                if(admission!==true)rulesDelivery=admission;
              }

              if(noticeBudget>0)notice=this.ports.prepareWorkNotice?.(current.peer,noticeBudget);
              if(notice)prompt.unshift({type:'text',text:runtimeNoticeText(notice)});
              if(promptToken)saveRoomBatch(this.store,this.batchTarget(route,'prompt'),promptToken,
                claimed.map(delivery=>({id:delivery.messageId,claim:{attempts:delivery.attempts,epoch:delivery.epoch!}})),
                notice?[notice.id]:[]);
              return claimed;
            });
            delete entry.completedAt;
            activeState.initialClaims=selected.map(({message},index)=>({
              messageId:message.id,
              ...(message.topicId?{topicId:message.topicId}:{}),
              attempts:claims[index]!.attempts,
              epoch:claims[index]!.epoch!,
            }));
            activeState.submittedAt=Date.now();
            return true;
          }catch(error){if(error instanceof BridgeError&&error.code==='agy_claim_changed')return false;throw error;}
        },
        receipt:async receipt=>{
          if(receipt.state==='unknown'&&receipt.imageRejection&&this.current(route))
            this.ports.imageRejected?.(route,[...imageScopes],receipt.imageRejection);
          await this.settle(entry,activeState,route,claims,receipt,rulesDelivery,notice);
        },
      });
      observed=result.state==='observed'&&result.stopReason!=='refusal'&&result.stopReason!=='cancelled';
      await this.settleUnverifiedMidturn(entry,activeState,route);
    }catch(error){
      await this.settleUnverifiedMidturn(entry,activeState,route);
      if(drainFenced&&codeOf(error)==='agy_submit_fenced')return;
      const hasUnsettledInitial=claims.some(claim=>{
        const state=this.store.rooms.delivery(claim)?.state;
        return state==='sending'||state==='runtimeQueued';
      });
      if(hasUnsettledInitial)await this.tryVerifyPromptFromTranscript(entry,activeState,route,notice);

      this.store.transaction(()=>{for(const claim of claims){
        const latest=this.store.rooms.delivery(claim);
        if(latest?.state==='sending'||latest?.state==='runtimeQueued')
          this.store.rooms.transition(claim,'unknown',{expected:claim,error:codeOf(error)});
      }});
      const fresh=this.current(route);
      if(fresh)this.failed(fresh,codeOf(error),entry.opened.state);
    }finally{
      entry.active=undefined;
    }
    if(observed)await this.compactIdle(route);
  }

  private async compactIdle(route:AgyRoute):Promise<void>{
    const entry=this.live.get(route.roomId);
    if(!entry||!sameRoute(entry.opened.route,route))return;
    try{
      const result=await this.adapter.compactIdle(route,()=>{
        const member=this.current(route);
        if(this.draining||!member||this.ports.profileHeld?.(member.peer))return false;
        entry.compacting=true;
        return true;
      });
      if(result)this.store.event('agy.compaction.outcome',{...route,state:result.state==='observed'?'returned':result.state,
        ...('stopReason'in result?{stopReason:result.stopReason}:'code'in result?{code:result.code}:{})});
    }catch(error){this.store.event('agy.compaction.outcome',{...route,code:codeOf(error)});}
    finally{entry.compacting=undefined;}
  }

  private recordRecoveryBlock(member:Member,entry:Live,code:AgyRecoveryBlock):void{
    const route=entry.opened.route;
    const block=this.store.transaction(()=>{
      const actionable=this.ports.wakeWork(this.pending(member));
      if(!actionable.length&&code!=='agy_recovery_close_unverified')return;
      this.setStatus(member,'held',{code,failures:this.status(route.roomId)?.failures});
      const notified=entry.recoveryBlock?.notified??false;
      const pending=!notified&&actionable.find(original=>{
        const {senderId,senderMembershipId}=original.message,sender=this.store.getPeer(senderId);
        return sender&&memberEnabled(this.store,sender)&&this.store.rooms.membership(route.roomId,senderId)?.id===senderMembershipId;
      });
      if(pending)this.ports.recoveryBlocked?.(pending.message.senderId,route,code);
      return{code,notified:notified||!!pending};
    });
    if(block)entry.recoveryBlock=block;
  }

  exposeImage(route:AgyRoute,scope:string):void{
    const entry=this.live.get(route.roomId);
    if(entry&&sameRoute(entry.opened.route,route)&&this.current(route))entry.active?.imageScopes.add(scope);
  }

  private async settle(live:Live,active:NonNullable<Live['active']>,route:AgyRoute,claims:readonly DeliveryClaim[],receipt:AgyPromptReceipt,rules?:MemberRuleDelivery,notice?:RuntimeNotice):Promise<void>{

    if(receipt.state==='submitted')return;
    const safelyRejected=receipt.state==='not_submitted'||receipt.state==='not_processed';
    const needsPromptCheck=claims.length>0&&(receipt.state==='unknown'||(receipt.state==='observed'&&receipt.stopReason==='cancelled'));
    const promptVerified=needsPromptCheck&&await this.tryVerifyPromptFromTranscript(live,active,route,notice);
    this.store.transaction(()=>{

      const current=this.current(route);
      if(current){
        if(safelyRejected)this.ports.rulesSettled?.(route,rules,false);
        else if(receipt.state==='observed'&&receipt.stopReason!=='refusal'&&receipt.stopReason!=='cancelled')
          this.ports.rulesSettled?.(route,rules,true);
      }
      const noticePeer=notice&&(current??this.current(route,true))?.peer;
      if(notice&&noticePeer&&!promptVerified)this.ports.workNoticeOutcome?.(noticePeer,notice.id,safelyRejected?'pending':
        receipt.state==='observed'&&receipt.stopReason!=='refusal'&&receipt.stopReason!=='cancelled'?'submitted':'unknown');
      for(const claim of claims){

        if(promptVerified&&this.store.rooms.delivery(claim)?.state==='contextObserved')continue;
        const state=safelyRejected?'accepted':receipt.state==='unknown'?'unknown':
          receipt.stopReason==='refusal'?'refused':receipt.stopReason==='cancelled'?'unknown':'contextObserved';
        const code='code'in receipt?receipt.code:state==='refused'?'agy_refusal':receipt.stopReason==='cancelled'?'agy_cancelled':undefined;
        const saved=this.store.rooms.transition(claim,state,{expected:claim,evidence:receipt.state==='observed'?'AGY ACP '+receipt.stopReason:undefined,
          error:code});
        if(saved&&(state==='refused'||state==='unknown')){
          const message=this.store.rooms.message(claim.messageId);

          if(message)this.ports.deliveryHeld?.(message,saved,code??'agy_unconfirmed',
            receipt.state==='unknown'?receipt.recoveryPossible:undefined);
        }
      }
    });
    if(receipt.state==='observed'&&receipt.stopReason!=='refusal'&&receipt.stopReason!=='cancelled'&&this.current(route)){
      this.live.get(route.roomId)!.completedAt=Date.now();
      this.ports.completed?.(route);
    }
    const current=this.current(route);
    if(current&&(receipt.state==='unknown'||safelyRejected))this.failed(current,receipt.code,
      receipt.state==='unknown'&&!receipt.retryReady?'held':'ready',receipt.state==='unknown'?receipt.recoveryPossible:undefined);
  }

  private nativeState(route:AgyRoute,state:AgyReadyState):void{
    const entry=this.live.get(route.roomId);
    if(!entry||!sameRoute(entry.opened.route,route))return;
    entry.opened={...entry.opened,state};
    const current=this.current(route);
    if(current){
      if(state==='offline'){if(!entry.resetting&&!this.closes.has(route.roomId))this.failed(current,'agy_disconnected');}
      else if(state==='held')this.setStatus(current,'held',{code:entry.recoveryBlock?.code??'agy_idle_unverified'});
      else{
        const previous=this.status(route.roomId);
        if(state==='ready'){
          delete entry.recoveryBlock;

          if(previous?.state!=='ready'||previous.nextAt===undefined)this.setStatus(current,state);
        }else this.setStatus(current,state,state==='busy'?{failures:previous?.failures}:{});
      }
    }
    if(state==='offline'){
      this.live.delete(route.roomId);
      this.cleanupHookBundle(entry);
    }
    this.ports.wake();
  }

  private async nativeRequest(request:AgyNativeRequest):Promise<void>{
    const entry=this.live.get(request.route.roomId),active=entry?.active;
    if(!request.origin||!active||request.origin.messageId!==active.originMessageId){
      await this.userRequests.open(request,undefined);
      return;
    }
    const resolved=this.resolveActiveOrigin(request.route.roomId,active);
    if(resolved.kind==='ambiguous'){
      this.store.event('agy.native_user.ambiguous',{roomId:request.route.roomId,memberId:request.route.memberId,
        requestKey:request.requestKey,peers:resolved.origins.map(origin=>origin.peerId)});
      await this.userRequests.open(request,undefined,'agy_native_user_ambiguous');
      return;
    }
    if(resolved.kind!=='unique'){
      await this.userRequests.open(request,undefined,'agy_native_user_unavailable');
      return;
    }
    const expectedKey=originKeyOf(resolved.origin);
    const authorizeTurn=()=>{
      if(this.live.get(request.route.roomId)?.active!==active)return false;
      const fresh=this.resolveActiveOrigin(request.route.roomId,active);
      return fresh.kind==='unique'&&originKeyOf(fresh.origin)===expectedKey;
    };
    await this.userRequests.open(request,resolved.origin,'agy_native_user_unavailable',authorizeTurn);
  }

  private async answerNative(request:AgyNativeRequest,decision:AgyNativeDecision,authorize:()=>boolean):Promise<void>{
    const outcome=await this.adapter.answerNative(request.route,request.requestKey,{decision,beforeSubmit:authorize,receipt:()=>{}});
    const member=this.current(request.route);
    if(member&&outcome.state==='unknown')this.failed(member,outcome.code,'held');
  }

  private close(roomId:string,entry:Live):Promise<boolean>{
    const pending=this.closes.get(roomId);if(pending)return pending;
    const reset=entry.resetting;
    const closing=Promise.resolve().then(async()=>{
      await reset?.catch(()=>{});
      if(this.live.get(roomId)===entry)await this.adapter.disconnectOwned(entry.opened.route);
    }).then(()=>true,error=>{

      if(codeOf(error)==='agy_stale_route')return true;
      this.store.faults.failed('agy_room_close:'+roomId,error);
      return false;
    }).finally(()=>{
      if(this.live.get(roomId)===entry)this.live.delete(roomId);
      this.cleanupHookBundle(entry);
      this.closes.delete(roomId);
      this.ports.wake();
    });
    this.closes.set(roomId,closing);
    return closing;
  }

  async stop(_releaseOwned=false):Promise<void>{
    this.stopping=true;
    for(const work of this.openings.values())work.abort();
    this.userRequests.cancelAll();
    const draining=[...this.live].map(([roomId,entry])=>this.close(roomId,entry));
    const outcomes=await Promise.all(draining);
    await Promise.allSettled(this.jobs.values());
    if(outcomes.some(outcome=>!outcome))throw new BridgeError('agy_stop_unverified','部分 AGY 原生进程的关闭尚未核验，已保留归属记录。');
  }
}
