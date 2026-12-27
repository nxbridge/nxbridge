import {type BigIntStats} from 'node:fs';
import {patrolHeader,type PatrolReads} from './codex-patrol-reads.js';
import {codexBridgeTool} from '../../shared/codex-tool-name.js';
import {injectionSourceId} from './pair-call.js';
import { open, type FileHandle } from 'node:fs/promises';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import { codexChildResult, codexQueuedAgentMetadata } from './codex-subagent-read.js';
import {codexRoomHookIdentities,type CodexRoomHookIdentity} from '../../shared/codex-room-hook-frame.js';
import {memberRulesPullProof,type MemberRulesPullProof} from '../../shared/member-rule-pull.js';
import {matchesCodexReadOutput} from './codex-history.js';
import {imageOutputProjection,type ImageOutputRecord} from './codex-history-projection.js';
import {borrowHookFile,matchesRolloutPosition,rolloutPathKey,rolloutPosition,rolloutSeamDigest,type RolloutPosition} from './codex-rollout.js';
import {currentRollout,matchesRolloutSeam,parseCodexRolloutRecord,readRolloutSeam,rolloutReads,rolloutRecordPrefix,RolloutCache,RolloutFrames,sameRollout,sameRolloutVersion,scanRollout,settleRollout,type RolloutFrame,type RolloutSeam} from './codex-rollout.js';

interface Final {itemId:string;text:string;at:number}
interface Injection {messageId:string;itemId:string;historySequence:number}
interface SampledInjection extends Injection {sampledThroughSequence:number}
interface RoomHookFrame extends CodexRoomHookIdentity {
  turnId:string;itemId:string;carrier:'mcp'|'command';historySequence:number;
}
export interface SampledRoomHookFrame extends RoomHookFrame {sampledThroughSequence:number}

export interface CodexCompletedTurn {
  turnId:string;startedAt:number;completedAt:number;
  trigger?:string;parentTurnId?:string;userInputs:(string|null)[];
  final?:Final;lastWorkAt?:number;sampledInjection?:SampledInjection;childTurnIds?:string[];
}

export type CodexModelSampling='present'|'absent';
export interface CodexTurnEvidence {
  latestStart?:{turnId:string;at:number;previousAt?:number};
  status:'supported'|'unsupported'|'unavailable';caughtUp:boolean;turns:CodexCompletedTurn[];
  latestTurnId?:string;openTurnId?:string;bytesRead:number;
  modelSampling?:CodexModelSampling;
  latestTurnEnd?:{turnId:string;state:'completed'|'failed';completedAt:number};
  roomHooks?:SampledRoomHookFrame[];
  memberRules?:MemberRulesPullProof[];
  reason?:string;
  completedTargets?:readonly string[];
  wakeClosure?:{closed:readonly string[];current():boolean};
  scanning?:true;
  closedTarget?:string;
  hookSnapshot?:{complete:boolean;covered:readonly string[];historical:readonly string[];tailGap?:HookTailGap};
}

export interface CodexTerminalTurn {turnId:string;status:'completed'|'failed'|'interrupted'}
interface HookTailGap {terminal:CodexTerminalTurn;closed:readonly string[]}

export interface CodexRoomHookEvidence {
  status:CodexTurnEvidence['status'];caughtUp:boolean;snapshotComplete:boolean;roomHooks:SampledRoomHookFrame[];
  covered:readonly string[];historical:readonly string[];bytesRead:number;reason?:string;
  tailGap?:HookTailGap;
}

interface HookTurnCoverage {closed:boolean;damaged:boolean;boundary?:number;completion?:number;cleanClose?:number}
interface HookTurnStart {turnId:string;at:number;offset:number}

export interface WakeScanCheckpoint {
  priorTurnIds?:string[];
  version:1;file:string;sessionId:string;turns:readonly string[];position:RolloutPosition;
  size:number;mtime:string;ctime:string;complete:boolean;
  coverage:[string,HookTurnCoverage][];completed:string[];active?:HookTurnStart;
  latestStart?:CodexTurnEvidence['latestStart'];
}
export interface WakeScanOptions {
  patrol?:PatrolReads;
  requireClosure?:boolean;
  singleWindow?:boolean;
  checkpoint?:WakeScanCheckpoint|(()=>WakeScanCheckpoint|undefined);
  save?(checkpoint:WakeScanCheckpoint):void;
}
interface FullHookScan {
  turns:Map<string,HookTurnCoverage>;retained:Map<string,number>;candidates:Map<string,number>;
  overflow:Set<string>;active?:HookTurnStart;
  tail?:{terminal:CodexTerminalTurn;offset:number;gap:boolean};
  tailFloor?:number;
}

interface ActiveTurn extends Omit<CodexCompletedTurn,'completedAt'> {
  answer?:{itemId:string;at:number;text?:string;canonical:boolean};
  pendingUserInputs:number;calls:Map<string,boolean>;sawModel:boolean;
  injection?:Injection;children?:{ids:string[];sequence:number};
  statusCalls?:Set<string>;
  modelSampling?:CodexModelSampling;
  memberRules?:Map<string,{proof:MemberRulesPullProof;sequence:number;offset:number}>;
}

interface Cursor {
  latestStart?:CodexTurnEvidence['latestStart'];
  stat:BigIntStats;frames:RolloutFrames<ImageOutputRecord>;seam?:RolloutSeam;
  idleBoundary:boolean;queuedAgentMetadata:boolean;lastCompletedAt?:number;latestTurnId?:string;
  active?:ActiveTurn;turns:CodexCompletedTurn[];
  latestTurnEnd?:CodexTurnEvidence['latestTurnEnd'];
  targets?:{completed:Set<string>;terminal:Set<string>;fallback?:'tail'|'queued';strict?:Cursor;
    restored?:{covered:ReadonlySet<string>;prior?:ReadonlySet<string>}};
  offeredCall?:{id:string;sequence:number};offeredInjection?:Injection;
  hookFrames:Map<string,{frame:RoomHookFrame;offset:number}>;
  sampledHooks:Map<string,{frame:SampledRoomHookFrame;offset:number}>;
  sampledRules:Map<string,{proof:MemberRulesPullProof;offset:number}>;
  fullHooks?:FullHookScan;
}

const SCAN_BYTES=8*1024*1024,SCAN_MS=60;
const HOOK_VARIANTS_PER_TOKEN=8;
const cursors=new RolloutCache<Cursor>(),pending=new Map<string,{stat:BigIntStats;query:string;work:Promise<CodexTurnEvidence>}>();
const startEvents=new Set(['task_started','turn_started']);
const completeEvents=new Set(['task_complete','turn_complete']);
const ordinaryHookEvents=new Set(['user_message','agent_reasoning','agent_message','token_count','item_started','item_completed']);
const workItems=new Set(['CommandExecution','FileChange','WebSearch','ImageGeneration','ImageView','CollabAgentToolCall']);
const workCalls=new Set(['function_call','custom_tool_call','local_shell_call','web_search_call','image_generation_call','computer_call']);
const systemUserKinds=new Set(['multi_agent.subagent_notification']);
const systemUserSources=new Set(['agents_md','harness','skills']);
const id=(value:unknown):value is string=>typeof value==='string'&&value.length>0;
const sequence=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0;
const sendTool=(name:string)=>name==='send_message'||codexBridgeTool(name,undefined)==='send_message';
const modelSampleType=(type:string,role?:string)=>type==='reasoning'||type==='message'&&role==='assistant'||workCalls.has(type);
const sampleModel=(p:any)=>modelSampleType(p.type,p.role);
const hookEvidenceType=(type:unknown,role?:string)=>typeof type!=='string'||modelSampleType(type,role)||
  type==='tool_search_call'||type==='message'&&(role==='developer'||role===undefined);

function clearHookCandidates(cursor:Cursor):void{
  cursor.hookFrames.clear();
  cursor.fullHooks?.candidates.clear();
}


const hookScope=(turnId:string,tokenId:string)=>JSON.stringify([turnId,tokenId]);

function changeHookCount(counts:Map<string,number>,token:string,delta:number):void{
  const count=(counts.get(token)??0)+delta;
  if(count)counts.set(token,count);else counts.delete(token);
}

function resetEvidence(cursor:Cursor,invalidatedTurns?:readonly string[]):void{
  cursor.idleBoundary=false;
  cursor.queuedAgentMetadata=false;
  cursor.active=cursor.offeredCall=cursor.offeredInjection=undefined;
  cursor.latestTurnId=cursor.lastCompletedAt=undefined;
  cursor.latestStart=undefined;
  cursor.latestTurnEnd=undefined;
  cursor.turns=[];
  if(invalidatedTurns)for(const turnId of invalidatedTurns){
    cursor.targets?.completed.delete(turnId);cursor.targets?.terminal.delete(turnId);
  }else{
    cursor.targets?.completed.clear();cursor.targets?.terminal.clear();
  }
  clearHookCandidates(cursor);
  cursor.sampledHooks.clear();
  cursor.sampledRules.clear();
}

function forgetSampledHookTurn(cursor:Cursor,full:FullHookScan,turnId:string):void{
  for(const [key,{frame}] of cursor.sampledHooks){
    if(frame.turnId!==turnId)continue;
    cursor.sampledHooks.delete(key);
    changeHookCount(full.retained,hookScope(turnId,frame.token.id),-1);
  }
}

function damageHookTurn(cursor:Cursor,full:FullHookScan,turnId:string):void{
  const target=full.turns.get(turnId);
  if(!target)return;
  target.damaged=true;
  target.completion=target.cleanClose=undefined;
  if(full.tail?.terminal.turnId===turnId)full.tail=undefined;
  forgetSampledHookTurn(cursor,full,turnId);
  if(full.active?.turnId===turnId)clearHookCandidates(cursor);
}

function lateHookTurn(cursor:Cursor,full:FullHookScan,turnId:string,offset:number):void{
  const target=full.turns.get(turnId);
  if(target?.boundary===undefined)return;
  damageHookTurn(cursor,full,turnId);
  target.boundary=offset;
}

function revokeTailActivity(full:FullHookScan,turnId:unknown,offset:number):void{
  if(id(turnId)){
    if(full.active?.turnId===turnId)return;
    const turn=full.turns.get(turnId);
    if(turn?.closed){
      turn.cleanClose=undefined;
      if(full.tail?.terminal.turnId===turnId)full.tail=undefined;
      return;
    }
  }else if(full.active)return;

  full.tail=undefined;
  full.tailFloor=offset;
}

function scopeHookEvent(cursor:Cursor,full:FullHookScan,event:unknown,thread:unknown,turn:unknown,sessionId:string,offset:number){
  const threadId=id(thread)&&thread.trim()===thread?thread:undefined;
  if(threadId&&threadId!==sessionId)return 'skip';
  if(typeof event==='string'&&ordinaryHookEvents.has(event)){
    if(event!=='token_count')revokeTailActivity(full,id(turn)&&turn.trim()===turn?turn:undefined,offset);
    return 'ordinary';
  }
  if(thread!==undefined&&!threadId){
    full.tail=undefined;
    gapInHookHistory(cursor,full);
    return 'skip';
  }
  return 'other';
}

function gapInHookHistory(cursor:Cursor,full:FullHookScan):void{

  if(full.tail)full.tail.gap=true;
  for(const target of full.turns.values())if(target.boundary!==undefined){
    target.damaged=true;
    target.completion=undefined;
  }
  full.retained.clear();
  full.active=undefined;
  resetEvidence(cursor);
}

function hookTurnBoundary(cursor:Cursor,full:FullHookScan,p:any,at:number,offset:number):void{
  const {type,turn_id:turnId}=p;
  full.tail=undefined;
  if(!id(turnId))return gapInHookHistory(cursor,full);
  let target=full.turns.get(turnId);
  if(!target)full.turns.set(turnId,target={closed:false,damaged:false});
  const prior=full.active;
  if(target.closed||target.boundary!==undefined&&startEvents.has(type))damageHookTurn(cursor,full,turnId);
  target.boundary=offset;
  if(!Number.isFinite(at))return gapInHookHistory(cursor,full);
  if(startEvents.has(type)){
    if(prior)damageHookTurn(cursor,full,prior.turnId);

    full.active={turnId,at,offset};
    return;
  }
  if(prior?.turnId!==turnId||at<prior.at){
    if(prior)damageHookTurn(cursor,full,prior.turnId);
    damageHookTurn(cursor,full,turnId);
    full.active=undefined;
    clearHookCandidates(cursor);
    return;
  }
  target.closed=true;
  if(type==='turn_aborted')forgetSampledHookTurn(cursor,full,turnId);
  else if(!target.damaged&&p.error==null&&(p.status==null||p.status==='completed'))target.completion=prior.offset;
  let status:CodexTerminalTurn['status']|undefined;
  if(type==='turn_aborted'){
    if(p.status==null||p.status==='interrupted')status='interrupted';
  }else if(p.status==='failed'||p.status==='interrupted')status=p.status;
  else if(p.status==null)status=p.error==null?'completed':'failed';
  else if(p.status==='completed'&&p.error==null)status='completed';
  if(!target.damaged&&status){
    target.cleanClose=offset;
    full.tail={terminal:{turnId,status},offset,gap:false};
  }
  full.active=undefined;
  clearHookCandidates(cursor);
}

function start(cursor:Cursor,p:any,at:number):void{
  if(!id(p.turn_id))return resetEvidence(cursor);
  cursor.targets?.terminal.delete(p.turn_id);
  const earlier=cursor.active;
  if(earlier||cursor.targets?.completed.has(p.turn_id)||cursor.turns.some(turn=>turn.turnId===p.turn_id)){

    resetEvidence(cursor,[p.turn_id,...(earlier?[earlier.turnId]:[])]);cursor.latestTurnId=p.turn_id;return;
  }
  const attribution=p.turn_attribution?.turn_id===p.turn_id?p.turn_attribution:undefined;
  clearHookCandidates(cursor);
  cursor.latestTurnId=p.turn_id;
  cursor.latestTurnEnd=undefined;
  cursor.active={turnId:p.turn_id,startedAt:at,userInputs:[],pendingUserInputs:0,calls:new Map(),sawModel:false,
    ...(id(attribution?.turn_trigger)?{trigger:attribution.turn_trigger}:{}),
    ...(id(attribution?.parent_turn_id)?{parentTurnId:attribution.parent_turn_id}:{}),
    ...(cursor.idleBoundary&&cursor.offeredInjection?{injection:cursor.offeredInjection}:{})};
  cursor.idleBoundary=false;
  cursor.offeredCall=cursor.offeredInjection=undefined;
}

function complete(cursor:Cursor,p:any,at:number):void{
  const turn=cursor.active;
  if(!id(p.turn_id))return resetEvidence(cursor);
  if(turn&&turn.turnId!==p.turn_id)return resetEvidence(cursor,[turn.turnId,p.turn_id]);
  cursor.latestTurnId=p.turn_id;
  const failed=p.error!=null||p.status!=null&&p.status!=='completed';
  if(cursor.targets){
    if(failed&&(!turn||at>=turn.startedAt))cursor.targets.terminal.add(p.turn_id);
    if(!failed&&(!turn||at>=turn.startedAt))cursor.targets.completed.add(p.turn_id);
    else cursor.targets.completed.delete(p.turn_id);
  }
  cursor.latestTurnEnd=!turn||at>=turn.startedAt?{turnId:p.turn_id,state:failed?'failed':'completed',completedAt:at}:undefined;
  cursor.active=undefined;
  clearHookCandidates(cursor);
  cursor.idleBoundary=true;
  cursor.lastCompletedAt=at;
  cursor.offeredCall=cursor.offeredInjection=undefined;
  if(!turn||failed||at<turn.startedAt)return;
  const {turnId,startedAt,userInputs,trigger,parentTurnId,lastWorkAt,sampledInjection,childTurnIds,pendingUserInputs}=turn;
  const answer=turn.answer;
  const final=answer?.text&&answer.at<=at?{itemId:answer.itemId,text:answer.text,at:answer.at}:undefined;
  cursor.turns.push({turnId,startedAt,completedAt:at,userInputs:[...userInputs,...Array<null>(pendingUserInputs).fill(null)],
    ...(trigger?{trigger}:{}),...(parentTurnId?{parentTurnId}:{}),
    ...(lastWorkAt!==undefined&&lastWorkAt<=at?{lastWorkAt}:{}),
    ...(final?{final}:{}),...(sampledInjection?{sampledInjection}:{}),...(childTurnIds?{childTurnIds}:{})});
  if(cursor.turns.length>8)cursor.turns.shift();
}

function activity(turn:ActiveTurn,at:number):void{turn.lastWorkAt=Math.max(turn.lastWorkAt??at,at);}

function recordInput(turn:ActiveTurn,p:any):void{
  if(turn.pendingUserInputs)turn.pendingUserInputs--;
  turn.userInputs.push(id(p.client_id)?p.client_id:null);
}

function textBlocks(content:unknown,kind:string):string|undefined{
  if(!Array.isArray(content))return;
  const text=content.filter(part=>part?.type===kind&&typeof part.text==='string').map(part=>part.text).join('');
  return text.trim()?text:undefined;
}

function itemCompleted(turn:ActiveTurn|undefined,p:any,at:number,sessionId:string):void{
  if(!turn||p.thread_id!==sessionId||at<turn.startedAt)return;
  const item=p.item;

  if(item?.type==='SubAgentActivity'&&item.kind==='completed'&&id(item.agent_thread_id))return activity(turn,at);
  if(p.turn_id!==turn.turnId)return;
  if(item?.type==='UserMessage')return recordInput(turn,item);
  if(item?.type==='AgentMessage'&&item.phase==='final_answer'&&id(item.id)){
    const text=item.moderation?.moderated===true?undefined:textBlocks(item.content,'Text');
    turn.answer={itemId:item.id,text,at,canonical:true};
    return;
  }
  if(workItems.has(item?.type)||item?.type==='McpToolCall'&&id(item.tool)&&!sendTool(item.tool))activity(turn,at);
}

function evidenceOfInjection(cursor:Cursor,p:any,m:any,at:number):void{
  if(!cursor.idleBoundary||cursor.lastCompletedAt!==undefined&&at<cursor.lastCompletedAt||!sequence(m?.history_sequence))return;
  const callId=p.call_id,offered=cursor.offeredCall;
  if(!id(callId))return;
  if(p.type==='function_call'&&callId.startsWith('nxbridge-')&&callId.length>'nxbridge-'.length&&
    codexBridgeTool(p.name,p.namespace)==='receive_messages'){
    cursor.offeredCall={id:callId,sequence:m.history_sequence};
  }else if(p.type==='function_call_output'&&id(p.id)&&offered?.id===callId&&offered.sequence<m.history_sequence){

    cursor.offeredInjection={messageId:injectionSourceId(callId),itemId:p.id,historySequence:m.history_sequence};
    cursor.offeredCall=undefined;
  }
}

function isSystemUser(p:any):boolean{
  const native=p.internal_chat_message_metadata_passthrough;
  return Array.isArray(p.content)&&p.content.length>0&&p.content.every((_:unknown,index:number)=>{
    const kind=native?.content_item_kinds?.[index],source=native?.content_item_metadata?.[index]?.provenance?.type;
    return source!=='user'&&!(typeof kind==='string'&&kind.startsWith('user.'))&&
      (systemUserKinds.has(kind)||systemUserSources.has(source));
  });
}

function childContext(p:any):string[]|undefined{
  const native=p.internal_chat_message_metadata_passthrough;
  if(!Array.isArray(p.content))return;
  for(const [index,part] of p.content.entries()){
    const source=native?.content_item_metadata?.[index]?.provenance;
    if(native?.content_item_kinds?.[index]!=='hooks.additional_context'||source?.type!=='harness'||source.hook!==true||typeof part?.text!=='string')continue;
    const match=/(?:^|\n)\[nxbridge own_subagents_completed\]\nYour own child tasks completed: (\[[^\n]+\])\. Read /.exec(part.text);
    if(!match)continue;
    try{
      const children=JSON.parse(match[1]!);
      if(!Array.isArray(children)||!children.length||!children.every(child=>id(child?.agent)&&id(child?.turn)))continue;
      const ids=children.map(child=>child.turn as string);
      if(new Set(ids).size===ids.length)return ids;
    }catch{                         }
  }
}

function roomHookEvidence(cursor:Cursor,p:any,m:any,offset:number):void{
  const native=p.internal_chat_message_metadata_passthrough,turnId=native?.turn_id,full=cursor.fullHooks;
  if(!id(turnId)||!sequence(m?.history_sequence)||m.client_authored===true||
    (full?full.active?.turnId!==turnId:cursor.latestTurnId!==undefined&&cursor.active?.turnId!==turnId))return;
  const sampled=m.sampled_through_sequence;
  if((sampleModel(p)||p.type==='tool_search_call')&&sequence(sampled)&&sampled<m.history_sequence){

    for(const [key,{frame,offset:at}] of cursor.hookFrames){
      if(frame.turnId!==turnId||frame.historySequence>sampled)continue;
      cursor.sampledHooks.set(key,{frame:{...frame,sampledThroughSequence:sampled},offset:at});
      cursor.hookFrames.delete(key);
      if(full){
        const scope=hookScope(turnId,frame.token.id);
        changeHookCount(full.candidates,scope,-1);
        changeHookCount(full.retained,scope,1);
      }
    }
  }
  if(p.type!=='message'||p.role!=='developer'||!id(p.id)||!Array.isArray(p.content))return;
  for(const [index,part] of p.content.entries()){
    const source=native?.content_item_metadata?.[index]?.provenance;
    const carrier=source?.type==='tool'?'mcp':source?.type==='harness'&&source.hook===true?'command':undefined;
    if(!carrier||native?.content_item_kinds?.[index]!=='hooks.additional_context'||part?.type!=='input_text'||typeof part.text!=='string')continue;
    for(const frame of codexRoomHookIdentities(part.text)){
      if(full?.turns.get(turnId)?.damaged)continue;
      const key=JSON.stringify([turnId,frame.token.id,frame.fingerprint,carrier]);
      if(cursor.hookFrames.has(key)||cursor.sampledHooks.has(key))continue;
      if(full){
        const scope=hookScope(turnId,frame.token.id);
        const variants=(full.retained.get(scope)??0)+(full.candidates.get(scope)??0);
        if(variants>=HOOK_VARIANTS_PER_TOKEN){full.overflow.add(scope);continue;}
        changeHookCount(full.candidates,scope,1);
      }
      cursor.hookFrames.set(key,{frame:{...frame,turnId,itemId:p.id,carrier,historySequence:m.history_sequence},offset});
    }
  }
}

function pulledRulesEvidence(cursor:Cursor,turn:ActiveTurn,p:any,m:any,offset:number):void{
  if(!sequence(m?.history_sequence)||m.client_authored===true)return;
  const sampled=m.sampled_through_sequence;
  if((sampleModel(p)||p.type==='tool_search_call')&&sequence(sampled)&&sampled<m.history_sequence){
    for(const [key,offer] of turn.memberRules??[]){
      if(offer.sequence>sampled)continue;
      cursor.sampledRules.set(key,{proof:offer.proof,offset:offer.offset});
      turn.memberRules!.delete(key);
    }
  }
  if(!id(p.call_id))return;
  if(p.type==='function_call'&&(codexBridgeTool(p.name,p.namespace)==='status'||
    p.name==='status'&&['mcp__plugin_nxbridge_codex','mcp__plugin_nxbridge_bridge'].includes(p.namespace)||
    p.name==='mcp__plugin_nxbridge_codex__status'||p.name==='mcp__plugin_nxbridge_bridge__status')){
    (turn.statusCalls??=new Set()).add(p.call_id);
  }else if(p.type==='function_call_output'&&turn.statusCalls?.delete(p.call_id)){
    const proof=memberRulesPullProof(p.output);
    if(proof)(turn.memberRules??=new Map()).set(proof.id,{proof,sequence:m.history_sequence,offset});
  }
}

function response(cursor:Cursor,p:any,m:any,at:number,queued:boolean,offset:number):void{
  if(m?.compaction_output)return;
  roomHookEvidence(cursor,p,m,offset);
  const turn=cursor.active;
  if(!turn)return evidenceOfInjection(cursor,p,m,at);
  const scoped=p.internal_chat_message_metadata_passthrough?.turn_id??m?.retained_source?.id?.turn_id;
  if(at<turn.startedAt||scoped!==undefined&&scoped!==turn.turnId)return;
  pulledRulesEvidence(cursor,turn,p,m,offset);
  try{if(codexChildResult(p,queued))activity(turn,at);}
  catch{                      }
  const sampled=m?.sampled_through_sequence;
  if(sampleModel(p)){

    if(p.internal_chat_message_metadata_passthrough?.turn_id===turn.turnId&&m&&typeof m==='object'&&
      !Array.isArray(m)&&(m.client_authored===false||!Object.hasOwn(m,'client_authored'))){
      const history=m?.history_sequence;
      if(sequence(history)&&sequence(sampled)&&sampled<history)turn.modelSampling='present';
      else if(m.client_authored===false&&history===undefined&&sampled===undefined&&turn.modelSampling!=='present')turn.modelSampling='absent';
    }
    if(!turn.sawModel){
      turn.sawModel=true;
      if(turn.injection&&sequence(sampled)&&sampled>=turn.injection.historySequence)turn.sampledInjection={...turn.injection,sampledThroughSequence:sampled};
    }
    if(turn.children&&sequence(sampled)&&sampled>=turn.children.sequence)turn.childTurnIds=turn.children.ids;
  }
  if(p.type==='message'){
    if(p.role==='user'&&!isSystemUser(p))turn.pendingUserInputs++;
    if(p.role==='developer'&&scoped===turn.turnId&&sequence(m?.history_sequence)){
      const ids=childContext(p);if(ids)turn.children={ids,sequence:m.history_sequence};
    }
    if(p.role==='assistant'&&p.phase==='final_answer'&&id(p.id)&&!(turn.answer?.canonical&&turn.answer.itemId===p.id)){
      turn.answer={itemId:p.id,text:textBlocks(p.content,'output_text'),at,canonical:false};
    }
  }else if(workCalls.has(p.type)){
    const work=p.type!=='function_call'&&p.type!=='custom_tool_call'||id(p.name)&&!sendTool(p.name);
    if(id(p.call_id))turn.calls.set(p.call_id,work);
    if(work)activity(turn,at);
  }else if((p.type==='function_call_output'||p.type==='custom_tool_call_output')&&turn.calls.get(p.call_id)===true)activity(turn,at);
}

function accept(cursor:Cursor,frame:Extract<RolloutFrame,{kind:'line'}>,sessionId:string):void{
  let row:ReturnType<typeof parseCodexRolloutRecord>;
  try{row=parseCodexRolloutRecord(frame.bytes);}
  catch(error){
    if(cursor.fullHooks&&(error as {code?:string}).code==='history_invalid_utf8')return gapInHookHistory(cursor,cursor.fullHooks);
    const strict=cursor.targets?.strict;
    if(strict&&(error as {code?:string}).code==='history_invalid_utf8'){
      gapInHookHistory(strict,strict.fullHooks!);return resetEvidence(cursor);
    }
    throw error;
  }
  if(row===undefined)return;
  if(cursor.fullHooks)return acceptHookHistory(cursor,cursor.fullHooks,row,frame.start,sessionId);
  const strict=cursor.targets?.strict;
  if(strict)acceptHookHistory(strict,strict.fullHooks!,row,frame.start,sessionId,true);
  if(row===null)return resetEvidence(cursor);
  const p=row?.payload,queued=cursor.queuedAgentMetadata;
  cursor.queuedAgentMetadata=codexQueuedAgentMetadata(row);
  if(row?.type==='compacted'){
    cursor.offeredCall=cursor.offeredInjection=undefined;
    clearHookCandidates(cursor);
    if(cursor.active){
      cursor.active.injection=undefined;cursor.active.sampledInjection=undefined;
      cursor.active.statusCalls=undefined;cursor.active.memberRules=undefined;
      cursor.active.modelSampling=undefined;
    }
    cursor.sampledRules.clear();
    return;
  }
  if(!p||typeof p.type!=='string')return;
  const at=typeof row.timestamp==='string'?Date.parse(row.timestamp):NaN;
  if(row.type==='event_msg'){

    if(p.thread_id!==undefined&&p.thread_id!==sessionId){
      if(!id(p.thread_id))resetEvidence(cursor);
      return;
    }

    if(p.type==='turn_aborted'&&id(p.turn_id)&&Number.isFinite(at)){
      resetEvidence(cursor,[p.turn_id]);cursor.targets?.terminal.add(p.turn_id);return;
    }

    if(p.type==='thread_rolled_back')return resetEvidence(cursor,
      Number.isFinite(at)&&Number.isSafeInteger(p.num_turns)&&p.num_turns>=0?[]:undefined);
    if(p.type==='turn_aborted')return resetEvidence(cursor);
    if(startEvents.has(p.type)){
      if(!Number.isFinite(at))return resetEvidence(cursor);
      start(cursor,p,at);
      if(cursor.active){
        const previous=cursor.latestStart,turnId=cursor.active.turnId;
        cursor.latestStart={turnId,at,...(previous&&previous.turnId!==turnId&&previous.at<=at?{previousAt:previous.at}:{})};
      }
      return;
    }
    if(completeEvents.has(p.type))return Number.isFinite(at)?complete(cursor,p,at):resetEvidence(cursor);
    if(p.type==='user_message'&&cursor.active){recordInput(cursor.active,p);return;}
    if(p.type==='item_completed'){
      if(p.item?.type==='UserMessage'&&(!id(p.thread_id)||!id(p.turn_id)||!Number.isFinite(at)))return resetEvidence(cursor);
      if(Number.isFinite(at))itemCompleted(cursor.active,p,at,sessionId);
    }
  }else if(row.type==='response_item'){
    if(p.role==='user'&&!Number.isFinite(at))return resetEvidence(cursor);
    if(Number.isFinite(at))response(cursor,p,row.metadata,at,queued,frame.start);
  }
}

function acceptHookRecordType(cursor:Cursor,full:FullHookScan,type:unknown,event:unknown,fullEvent?:()=>void):boolean{
  if(type==='response_item')return true;
  if(type==='compacted'){
    full.tail=undefined;
    clearHookCandidates(cursor);
  }
  else if(type==='event_msg'){
    if(event==='thread_rolled_back'){
      full.tail=undefined;
      for(const turn of full.turns.values())turn.cleanClose=undefined;
      gapInHookHistory(cursor,full);
    }else if(typeof event!=='string')gapInHookHistory(cursor,full);
    else if(startEvents.has(event)||completeEvents.has(event)||event==='turn_aborted'){
      if(fullEvent)fullEvent();
      else{full.tail=undefined;gapInHookHistory(cursor,full);}
    }else if(!ordinaryHookEvents.has(event)){

      if(event!=='thread_settings_applied')full.tail=undefined;
      if(!fullEvent)gapInHookHistory(cursor,full);
    }
  }else{
    full.tail=undefined;
    if(!fullEvent)gapInHookHistory(cursor,full);
  }
  return false;
}

function acceptHookHistory(cursor:Cursor,full:FullHookScan,row:Record<string,any>|null,offset:number,sessionId:string,closureOnly=false):void{
  if(!row)return gapInHookHistory(cursor,full);
  const p=row.payload,at=typeof row.timestamp==='string'?Date.parse(row.timestamp):NaN;
  if(row.type==='event_msg'&&scopeHookEvent(cursor,full,p?.type,p?.thread_id,p?.turn_id,sessionId,offset)==='skip')return;
  if(!acceptHookRecordType(cursor,full,row.type,p?.type,()=>hookTurnBoundary(cursor,full,p,at,offset))||row.metadata?.compaction_output)return;
  const active=full.active,turnId=p?.internal_chat_message_metadata_passthrough?.turn_id;
  if(row.metadata?.client_authored!==true&&hookEvidenceType(p?.type,p?.role))revokeTailActivity(full,turnId,offset);
  if(id(turnId)&&turnId!==active?.turnId&&!row.metadata?.client_authored&&hookEvidenceType(p?.type,p?.role)){

    lateHookTurn(cursor,full,turnId,offset);
    return;
  }
  if(typeof p?.type!=='string'||!Number.isFinite(at)){
    if(active)damageHookTurn(cursor,full,active.turnId);
    return;
  }
  if(!closureOnly&&active&&at>=active.at)roomHookEvidence(cursor,p,row.metadata,offset);
}

function oversized(cursor:Cursor,frame:Extract<RolloutFrame<ImageOutputRecord>,{kind:'oversize'}>,sessionId:string):void{
  const full=cursor.fullHooks;
  if(cursor.targets?.strict)oversized(cursor.targets.strict,frame,sessionId);
  if(frame.projection&&'payload' in frame.projection){

    cursor.queuedAgentMetadata=false;
    const {payload,metadata,timestamp}=frame.projection;
    if(cursor.active||!cursor.offeredCall||payload.call_id!==cursor.offeredCall.id)return;
    const at=timestamp?Date.parse(timestamp):NaN;
    if(!Number.isFinite(at)||metadata.compaction_output||!matchesCodexReadOutput(payload,'receive_messages'))return resetEvidence(cursor);
    return evidenceOfInjection(cursor,payload,metadata,at);
  }
  if(full){
    const projection=frame.projection;
    if(!projection?.type)return gapInHookHistory(cursor,full);
    const {type,payloadType,role,turnId,clientAuthored,compactionOutput,eventThreadId,eventTurnId}=projection;
    if(type==='event_msg'&&scopeHookEvent(cursor,full,payloadType,eventThreadId,eventTurnId,sessionId,frame.start)!=='other')return;
    if(!acceptHookRecordType(cursor,full,type,payloadType)||compactionOutput||clientAuthored||!hookEvidenceType(payloadType,role))return;
    revokeTailActivity(full,turnId,frame.start);
    if(turnId&&turnId!==full.active?.turnId)lateHookTurn(cursor,full,turnId,frame.start);
    else if(full.active)damageHookTurn(cursor,full,full.active.turnId);
    return;
  }
  if(frame.nul)return resetEvidence(cursor);
  const {type,payload}=rolloutRecordPrefix(frame.head);

  if(type==='response_item'&&(payload.type==='function_call_output'||payload.type==='custom_tool_call_output')
    &&(cursor.active||!cursor.offeredCall||payload.call_id!==undefined&&payload.call_id!==cursor.offeredCall.id)){
    cursor.queuedAgentMetadata=false;
  }else resetEvidence(cursor);
}

const empty=(status:CodexTurnEvidence['status']):CodexTurnEvidence=>({status,caughtUp:false,turns:[],bytesRead:0});


export async function readCodexTurnEvidence(file:unknown,sessionId:string,maxBytes=SCAN_BYTES):Promise<CodexTurnEvidence>{
  return readEvidence(file,sessionId,maxBytes);
}


export async function readCodexRoomHookEvidence(file:unknown,sessionId:string,requested:ReadonlyMap<string,string>,current?:()=>boolean):Promise<CodexRoomHookEvidence>{
  const unavailable=(bytesRead:number):CodexRoomHookEvidence=>({status:'unavailable',caughtUp:false,snapshotComplete:false,roomHooks:[],covered:[],historical:[],bytesRead});
  if(current?.()===false)return unavailable(0);
  const evidence=await readEvidence(file,sessionId,SCAN_BYTES,[...requested].sort(([left],[right])=>left.localeCompare(right)));
  if(current?.()===false)return unavailable(evidence.bytesRead);
  const {status,caughtUp,roomHooks=[],bytesRead,reason,hookSnapshot}=evidence;
  return{status,caughtUp,snapshotComplete:hookSnapshot?.complete===true,roomHooks,covered:hookSnapshot?.covered??[],
    historical:hookSnapshot?.historical??[],bytesRead,...(reason?{reason}:{}),...(hookSnapshot?.tailGap?{tailGap:hookSnapshot.tailGap}:{})};
}


export async function codexWakeTurnClosed(file:string,sessionId:string,turnId:string):Promise<boolean>{
  const evidence=await readEvidence(file,sessionId,SCAN_BYTES,[[turnId,turnId]]);
  return evidence.closedTarget===turnId;
}

async function readEvidence(file:unknown,sessionId:string,maxBytes:number,requested?:readonly [string,string][],targets?:readonly string[],wake?:WakeScanOptions):Promise<CodexTurnEvidence>{
  if(!id(file)||!id(sessionId))return empty('unavailable');
  const borrowed=borrowHookFile(file);
  const fd=borrowed?.handle??await open(file,'r').catch(()=>undefined);if(!fd)return empty('unavailable');
  const release=()=>borrowed?borrowed.release():fd.close();
  const stat=borrowed?.stat??await fd.stat({bigint:true}).catch(()=>undefined);
  if(!stat){await release();return empty('unavailable');}
  const key=JSON.stringify([rolloutPathKey(file),sessionId,targets?'turns':requested?'hooks':'tail']),running=pending.get(key);
  const query=JSON.stringify([targets??requested,!!wake?.requireClosure,!!wake?.patrol]);
  if(running){
    await release();
    if(running.query===query&&sameRolloutVersion(running.stat,stat))return running.work;

    await running.work;
    return readEvidence(file,sessionId,maxBytes,requested,targets,wake);
  }
  const work=read(file,sessionId,key,fd,stat,maxBytes,requested,targets,wake).finally(()=>{pending.delete(key);return release();});
  pending.set(key,{stat,query,work});return work;
}


export async function catchUpCodexTurnEvidence(file:unknown,sessionId:string,current?:()=>boolean,targets?:readonly string[],wake?:WakeScanOptions):Promise<CodexTurnEvidence>{
  const requested=targets?.length?[...new Set(targets)].sort():undefined;
  const read=(maxBytes:number)=>readEvidence(file,sessionId,maxBytes,undefined,requested,wake);
  let result=await read(SCAN_BYTES),bytes=result.bytesRead;
  while(!wake?.singleWindow&&result.status==='supported'&&!result.caughtUp&&result.bytesRead&&bytes<SCAN_BYTES&&current?.()!==false){
    await yieldToIo();if(current?.()===false)break;
    result=await read(SCAN_BYTES-bytes);bytes+=result.bytesRead;
  }
  return{...result,bytesRead:bytes};
}

function emptyCursor(stat:BigIntStats,frames:RolloutFrames<ImageOutputRecord>,idleBoundary:boolean,full:boolean):Cursor{
  return{stat,frames,idleBoundary,queuedAgentMetadata:false,turns:[],
    hookFrames:new Map(),sampledHooks:new Map(),sampledRules:new Map(),
    ...(full?{fullHooks:{turns:new Map(),retained:new Map(),candidates:new Map(),overflow:new Set()}}:{})};
}

async function resumeWakeScan(saved:WakeScanCheckpoint|undefined,file:string,sessionId:string,
  stat:BigIntStats,read:ReturnType<typeof rolloutReads>):Promise<Cursor|undefined>{
  if(saved?.version!==1||rolloutPathKey(saved.file)!==rolloutPathKey(file)||saved.sessionId!==sessionId||
    !matchesRolloutPosition(saved.position,stat)||stat.size<saved.size||
    stat.size===BigInt(saved.size)&&(stat.mtimeNs.toString()!==saved.mtime||stat.ctimeNs.toString()!==saved.ctime))return;
  const seam=await readRolloutSeam(read,saved.position.offset);
  if(rolloutSeamDigest(seam)!==saved.position.seam)return;
  const frames=new RolloutFrames<ImageOutputRecord>(seam.end,undefined,false,true);
  const cursor=emptyCursor(stat,frames,false,false),strict=emptyCursor(stat,frames,false,true);
  cursor.seam=seam;cursor.latestStart=saved.latestStart;
  cursor.targets={completed:new Set(saved.completed),terminal:new Set(),strict,
    restored:{covered:new Set(saved.turns),prior:saved.priorTurnIds&&new Set(saved.priorTurnIds)}};
  const scan=strict.fullHooks!;
  for(const [id,value] of saved.coverage)scan.turns.set(id,{...value});
  if(saved.active){
    scan.active=saved.active;
    cursor.active={turnId:saved.active.turnId,startedAt:saved.active.at,userInputs:[],pendingUserInputs:0,calls:new Map(),sawModel:false};
  }
  return cursor;
}

async function read(file:string,sessionId:string,key:string,fd:FileHandle,stat:BigIntStats,maxBytes:number,requested?:readonly [string,string][],targets?:readonly string[],wake?:WakeScanOptions):Promise<CodexTurnEvidence>{
  try{
    const size=Number(stat.size),read=rolloutReads(fd,'codexTurnEvidence');let cursor=cursors.get(key);
    if(!stat.isFile()||!Number.isSafeInteger(size))return empty('unavailable');
    if(cursor&&!sameRolloutVersion(cursor.stat,stat)&&(!sameRollout(cursor.stat,stat)||stat.size<=cursor.stat.size||!cursor.seam||!await matchesRolloutSeam(read,cursor.seam))){
      cursors.delete(key);cursor=undefined;
    }
    if(!cursor&&targets&&wake?.checkpoint)cursor=await resumeWakeScan(
      typeof wake.checkpoint==='function'?wake.checkpoint():wake.checkpoint,file,sessionId,stat,read);
    const priorTargets=cursor?.targets;

    const restored=priorTargets?.restored;

    const missing=(id:string)=>!priorTargets?.completed.has(id)&&!priorTargets?.terminal.has(id)&&cursor?.active?.turnId!==id;
    const fromHeader=targets&&(wake?.requireClosure&&!priorTargets?.strict||
      priorTargets?.fallback==='queued'&&targets.some(missing)||
      restored&&targets.some(id=>!restored.covered.has(id)&&(!restored.prior||restored.prior.has(id))));
    if(!cursor||fromHeader){
      const header=await patrolHeader(read,size,sessionId,wake?.patrol);
      if(header===null)return{...empty('supported'),scanning:true};
      if(!header)return empty('unsupported');
      const offset=requested||fromHeader?header.end:Math.max(header.end,size-SCAN_BYTES),skip=offset>header.end&&(await read(offset-1,1))[0]!==10;
      const frames=new RolloutFrames<ImageOutputRecord>(offset,undefined,skip,requested||targets&&offset===header.end?true:imageOutputProjection);
      cursor=emptyCursor(stat,frames,offset===header.end,!!requested);
      if(targets)cursor.targets={completed:new Set(),terminal:new Set(),...(offset>header.end?{fallback:'tail' as const}:
        {strict:emptyCursor(stat,frames,true,true)})};
    }
    const active=cursor,{frames}=active,requestedBytes=Math.min(size-frames.offset,maxBytes);
    const limit=frames.offset+(wake?.patrol?.claim(requestedBytes,'wake:'+key)??requestedBytes);
    let bytesRead=0;let snapshotSeam=cursor.fullHooks?(cursor.seam?.end===size?cursor.seam:await readRolloutSeam(read,size)):undefined;
    if(frames.offset<limit){
      snapshotSeam??=await readRolloutSeam(read,limit);
      bytesRead=await scanRollout(read,frames,limit,frame=>{
        if(frame.kind==='line')accept(active,frame,sessionId);
        else if(frame.kind==='oversize')oversized(active,frame,sessionId);
      },performance.now()+SCAN_MS);
      cursor.seam=frames.offset===snapshotSeam.end?snapshotSeam:await readRolloutSeam(read,frames.offset);
    }
    cursor.seam??=await readRolloutSeam(read,frames.offset);
    const current=snapshotSeam?await settleRollout(file,stat,read,snapshotSeam):currentRollout(file,stat,true);
    cursor.stat=stat;
    const complete=frames.offset===size&&!frames.partial&&current.size===stat.size;
    const full=cursor.fullHooks,covered:string[]=[],historical:string[]=[],closedBeforeGap:string[]=[];
    const tail=full?.tail?.gap?full.tail:undefined;
    let overflow=false;
    if(complete&&full&&requested){
      let later=-1;
      for(const turn of full.turns.values())if(turn.completion!==undefined)later=Math.max(later,turn.completion);
      for(const [token,turnId] of requested){
        const state=full.turns.get(turnId);if(!state)continue;
        if(full.overflow.has(hookScope(turnId,token)))overflow=true;
        else if(state.closed&&!state.damaged)covered.push(token);
        if(state.boundary!==undefined&&later>state.boundary)historical.push(token);
        if(tail&&state.cleanClose!==undefined&&state.cleanClose>(full.tailFloor??-1)&&state.cleanClose<=tail.offset)closedBeforeGap.push(token);
      }
    }
    const caughtUp=complete&&(!requested||covered.length===requested.length);
    const target=requested?.length===1?requested[0]![1]:undefined;
    const closedTarget=caughtUp&&target&&full?.turns.get(target)?.cleanClose!==undefined?target:undefined;
    const reason=complete&&full&&!caughtUp?(overflow?'原生钩子历史的回执变体超出保留范围':'原生钩子历史包含损坏记录或无法核验的轮次边界'):undefined;
    const completedTargets=targets?.filter(id=>active.targets!.completed.has(id));
    if(caughtUp&&cursor.targets?.fallback&&targets)
      cursor.targets.fallback=targets.some(id=>!active.targets!.completed.has(id)&&!active.targets!.terminal.has(id)&&active.active?.turnId!==id)?'queued':'tail';
    const coverage=cursor.targets?.strict?.fullHooks;
    let wakeClosure:CodexTurnEvidence['wakeClosure'];
    if(coverage&&targets){
      if(complete){
        const closed=targets.filter(id=>{
          const turn=coverage.turns.get(id);
          return turn?.closed&&!turn.damaged&&turn.cleanClose!==undefined;
        });
        wakeClosure={closed,current:()=>{try{currentRollout(file,stat);return true;}catch{return false;}}};
      }

      if(wake?.save&&size>SCAN_BYTES&&frames.boundary>0&&(bytesRead||!wake.checkpoint)){
        const seam=frames.boundary===frames.offset?cursor.seam:await readRolloutSeam(read,frames.boundary);
        const selected=new Set(targets);
        if(coverage.active)selected.add(coverage.active.turnId);
        const prefix=cursor.targets?.restored;
        let priorTurnIds:string[]|undefined;
        if(!prefix||prefix.prior){
          const ids=new Set(prefix?.prior);
          for(const id of coverage.turns.keys()){
            ids.add(id);if(ids.size>4096||id.length>128)break;
          }
          if(ids.size<=4096&&[...ids].every(id=>id.length<=128))priorTurnIds=[...ids];
        }
        wake.save({version:1,file,sessionId,turns:targets,priorTurnIds,position:rolloutPosition(stat,seam),
          size,mtime:stat.mtimeNs.toString(),ctime:stat.ctimeNs.toString(),complete,
          coverage:[...selected].flatMap(id=>{
            const turn=coverage.turns.get(id);
            return turn?[[id,{...turn}] as [string,HookTurnCoverage]]:[];
          }),completed:completedTargets??[],
          active:coverage.active,latestStart:active.latestStart});
      }
    }
    if(!cursor.fullHooks)for(const map of [cursor.hookFrames,cursor.sampledHooks])
      for(const [key,{offset}] of map)if(offset<frames.offset-SCAN_BYTES)map.delete(key);
    for(const [key,{offset}] of cursor.sampledRules)if(offset<frames.offset-SCAN_BYTES)cursor.sampledRules.delete(key);
    const wanted=requested&&new Map(requested),roomHooks:SampledRoomHookFrame[]=[];
    let hookBytes=0;
    for(const {frame} of cursor.sampledHooks.values()){
      hookBytes+=768+frame.messageIds.length*96;
      if(!wanted||wanted.get(frame.token.id)===frame.turnId)roomHooks.push(frame);
    }
    const memberRules=[...cursor.sampledRules.values()].map(value=>value.proof);
    const turn=cursor.active;
    const indexes=cursor.hookFrames.size*864+hookBytes+cursor.sampledRules.size*256+
      (full?(full.turns.size+full.overflow.size)*192:0)+(coverage?.turns.size??0)*192+
      ((cursor.targets?.completed.size??0)+(cursor.targets?.terminal.size??0))*96+
      (turn?(turn.calls.size+turn.userInputs.length+(turn.statusCalls?.size??0))*96+(turn.memberRules?.size??0)*256:0);
    const answers=cursor.turns.reduce((sum,value)=>sum+(value.final?.text.length??0)*2+value.userInputs.length*96,
      (turn?.answer?.text?.length??0)*2);
    cursors.set(key,cursor,frames.offset<size||cursor.targets?.fallback==='queued',frames.retainedBytes+indexes+answers);
    return{status:'supported',caughtUp,latestTurnId:cursor.latestTurnId,latestTurnEnd:cursor.latestTurnEnd,openTurnId:cursor.active?.turnId,
      ...(frames.offset<size||current.size>stat.size||cursor.targets?.fallback==='queued'?{scanning:true as const}:{}),
      ...(cursor.latestStart?{latestStart:cursor.latestStart}:{}),
      ...(cursor.active?.modelSampling?{modelSampling:cursor.active.modelSampling}:{}),
      turns:[...cursor.turns],bytesRead,...(completedTargets?{completedTargets}:{}),
      ...(closedTarget?{closedTarget}:{}),
      ...(wakeClosure?{wakeClosure}:{}),
      ...(full?{hookSnapshot:{complete,covered,historical,...(tail&&closedBeforeGap.length?{tailGap:{terminal:tail.terminal,closed:closedBeforeGap}}:{})}}:{}),
      ...(roomHooks.length?{roomHooks}:{}),...(memberRules.length?{memberRules}:{}),...(reason?{reason}:{})};
  }catch{cursors.delete(key);return empty('unavailable');}
}
