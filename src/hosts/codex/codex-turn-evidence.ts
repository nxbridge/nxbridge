import {type BigIntStats} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import { codexChildResult, codexQueuedAgentMetadata } from './codex-subagent-read.js';
import {codexRoomHookIdentities,type CodexRoomHookIdentity} from '../../shared/codex-room-hook-frame.js';
import {memberRulesPullProof,type MemberRulesPullProof} from '../../shared/member-rule-pull.js';
import {currentRollout,matchesRolloutSeam,parseCodexRolloutRecord,readRolloutSeam,rolloutHeader,rolloutReads,rolloutRecordPrefix,RolloutFrames,sameRollout,sameRolloutVersion,scanRollout,settleRollout,type RolloutFrame,type RolloutSeam} from './codex-rollout.js';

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

export interface CodexTurnEvidence {
  status:'supported'|'unsupported'|'unavailable';caughtUp:boolean;turns:CodexCompletedTurn[];
  latestTurnId?:string;openTurnId?:string;bytesRead:number;
  latestTurnEnd?:{turnId:string;state:'completed'|'failed';completedAt:number};
  roomHooks?:SampledRoomHookFrame[];
  memberRules?:MemberRulesPullProof[];
  reason?:string;
  completedTargets?:readonly string[];
}

export interface CodexRoomHookEvidence {
  status:CodexTurnEvidence['status'];caughtUp:boolean;roomHooks:SampledRoomHookFrame[];bytesRead:number;reason?:string;
}

interface ActiveTurn extends Omit<CodexCompletedTurn,'completedAt'> {
  answer?:{itemId:string;at:number;text?:string;canonical:boolean};
  pendingUserInputs:number;calls:Map<string,boolean>;sawModel:boolean;
  injection?:Injection;children?:{ids:string[];sequence:number};
  statusCalls?:Set<string>;
  memberRules?:Map<string,{proof:MemberRulesPullProof;sequence:number;offset:number}>;
}

interface Cursor {
  stat:BigIntStats;frames:RolloutFrames;seam?:RolloutSeam;
  idleBoundary:boolean;queuedAgentMetadata:boolean;lastCompletedAt?:number;latestTurnId?:string;
  active?:ActiveTurn;turns:CodexCompletedTurn[];
  latestTurnEnd?:CodexTurnEvidence['latestTurnEnd'];
  targets?:{requested:ReadonlySet<string>;completed:Set<string>;fallback?:'tail'|'queued'};
  offeredCall?:{id:string;sequence:number};offeredInjection?:Injection;
  hookFrames:Map<string,{frame:RoomHookFrame;offset:number}>;
  sampledHooks:Map<string,{frame:SampledRoomHookFrame;offset:number}>;
  sampledRules:Map<string,{proof:MemberRulesPullProof;offset:number}>;
  fullHooks?:{requested:ReadonlySet<string>;retained:Map<string,number>;candidates:Map<string,number>;gap?:string};
}

const SCAN_BYTES=8*1024*1024,SCAN_MS=60;
const HOOK_VARIANTS_PER_TOKEN=8;
const cursors=new Map<string,Cursor>(),pending=new Map<string,{stat:BigIntStats;work:Promise<CodexTurnEvidence>}>();
const startEvents=new Set(['task_started','turn_started']);
const completeEvents=new Set(['task_complete','turn_complete']);
const workItems=new Set(['CommandExecution','FileChange','WebSearch','ImageGeneration','ImageView','CollabAgentToolCall']);
const workCalls=new Set(['function_call','custom_tool_call','local_shell_call','web_search_call','image_generation_call','computer_call']);
const systemUserKinds=new Set(['multi_agent.subagent_notification']);
const systemUserSources=new Set(['agents_md','harness','skills']);
const id=(value:unknown):value is string=>typeof value==='string'&&value.length>0;
const sequence=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0;
const sendTool=(name:string)=>name==='send_message'||name==='mcp__claude__send_message';
const sampleModel=(p:any)=>p.type==='reasoning'||p.role==='assistant'&&p.type==='message'||workCalls.has(p.type);

function clearHookCandidates(cursor:Cursor):void{
  cursor.hookFrames.clear();
  cursor.fullHooks?.candidates.clear();
}

function changeHookCount(counts:Map<string,number>,token:string,delta:number):void{
  const count=(counts.get(token)??0)+delta;
  if(count)counts.set(token,count);else counts.delete(token);
}

function resetEvidence(cursor:Cursor,invalidatedTurns?:readonly string[]):void{
  if(cursor.fullHooks){
    cursor.fullHooks.gap??='原生钩子历史包含损坏记录或无法核验的轮次边界';
    cursor.fullHooks.retained.clear();
  }
  cursor.idleBoundary=false;
  cursor.queuedAgentMetadata=false;
  cursor.active=cursor.offeredCall=cursor.offeredInjection=undefined;
  cursor.latestTurnId=cursor.lastCompletedAt=undefined;
  cursor.latestTurnEnd=undefined;
  cursor.turns=[];
  if(invalidatedTurns)for(const turnId of invalidatedTurns)cursor.targets?.completed.delete(turnId);
  else cursor.targets?.completed.clear();
  clearHookCandidates(cursor);
  cursor.sampledHooks.clear();
  cursor.sampledRules.clear();
}

function missHookHistory(cursor:Cursor,full:NonNullable<Cursor['fullHooks']>):void{
  full.gap??='原生钩子历史包含损坏记录或无法核验的轮次边界';
  clearHookCandidates(cursor);
}

function abortHookTurn(cursor:Cursor,turnId:unknown,at:number,full:NonNullable<Cursor['fullHooks']>):void{
  if(!id(turnId)||cursor.active?.turnId!==turnId||at<cursor.active.startedAt)return resetEvidence(cursor);
  cursor.active=undefined;
  clearHookCandidates(cursor);
  for(const [key,{frame}] of cursor.sampledHooks){
    if(frame.turnId!==turnId)continue;
    cursor.sampledHooks.delete(key);
    changeHookCount(full.retained,frame.token.id,-1);
  }
}

function start(cursor:Cursor,p:any,at:number):void{
  if(!id(p.turn_id))return resetEvidence(cursor);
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
  if(cursor.fullHooks&&(!turn||at<turn.startedAt))return resetEvidence(cursor);
  cursor.latestTurnId=p.turn_id;
  const failed=p.error!=null||p.status!=null&&p.status!=='completed';
  if(cursor.targets?.requested.has(p.turn_id)){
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
    (p.name==='receive_messages'&&p.namespace==='claude'||p.name==='mcp__claude__receive_messages')){
    cursor.offeredCall={id:callId,sequence:m.history_sequence};
  }else if(p.type==='function_call_output'&&id(p.id)&&offered?.id===callId&&offered.sequence<m.history_sequence){

    cursor.offeredInjection={messageId:callId.slice('nxbridge-'.length),itemId:p.id,historySequence:m.history_sequence};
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
    (full||cursor.latestTurnId!==undefined)&&cursor.active?.turnId!==turnId)return;
  const sampled=m.sampled_through_sequence;
  if((sampleModel(p)||p.type==='tool_search_call')&&sequence(sampled)&&sampled<m.history_sequence){

    for(const [key,{frame,offset:at}] of cursor.hookFrames){
      if(frame.turnId!==turnId||frame.historySequence>sampled)continue;
      cursor.sampledHooks.set(key,{frame:{...frame,sampledThroughSequence:sampled},offset:at});
      cursor.hookFrames.delete(key);
      if(full){
        changeHookCount(full.candidates,frame.token.id,-1);
        changeHookCount(full.retained,frame.token.id,1);
      }
    }
  }
  if(p.type!=='message'||p.role!=='developer'||!id(p.id)||!Array.isArray(p.content))return;
  for(const [index,part] of p.content.entries()){
    const source=native?.content_item_metadata?.[index]?.provenance;
    const carrier=source?.type==='tool'?'mcp':source?.type==='harness'&&source.hook===true?'command':undefined;
    if(!carrier||native?.content_item_kinds?.[index]!=='hooks.additional_context'||part?.type!=='input_text'||typeof part.text!=='string')continue;
    for(const frame of codexRoomHookIdentities(part.text)){
      if(full&&!full.requested.has(frame.token.id))continue;
      const key=JSON.stringify([turnId,frame.token.id,frame.fingerprint,carrier]);
      if(cursor.hookFrames.has(key)||cursor.sampledHooks.has(key))continue;
      if(full){
        const variants=(full.retained.get(frame.token.id)??0)+(full.candidates.get(frame.token.id)??0);
        if(variants>=HOOK_VARIANTS_PER_TOKEN){full.gap??='原生钩子历史的回执变体超出保留范围';continue;}
        changeHookCount(full.candidates,frame.token.id,1);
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
  if(p.type==='function_call'&&(p.name==='status'&&['claude','mcp__claude','mcp__plugin_nxbridge_codex'].includes(p.namespace)||
    p.name==='mcp__claude__status'||p.name==='mcp__plugin_nxbridge_codex__status')){
    (turn.statusCalls??=new Set()).add(p.call_id);
  }else if(p.type==='function_call_output'&&turn.statusCalls?.delete(p.call_id)){
    const proof=memberRulesPullProof(p.output);
    if(proof)(turn.memberRules??=new Map()).set(proof.id,{proof,sequence:m.history_sequence,offset});
  }
}

function response(cursor:Cursor,p:any,m:any,at:number,queued:boolean,offset:number):void{
  if(m?.compaction_output)return;
  if(cursor.fullHooks){
    if(cursor.active&&at>=cursor.active.startedAt)roomHookEvidence(cursor,p,m,offset);
    return;
  }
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
  const row=parseCodexRolloutRecord(frame.bytes);
  if(row===undefined)return;
  if(row===null)return resetEvidence(cursor);
  const p=row?.payload,queued=cursor.queuedAgentMetadata;
  if(!cursor.fullHooks)cursor.queuedAgentMetadata=codexQueuedAgentMetadata(row);
  if(row?.type==='compacted'){
    cursor.offeredCall=cursor.offeredInjection=undefined;
    clearHookCandidates(cursor);
    if(cursor.active){
      cursor.active.injection=undefined;cursor.active.sampledInjection=undefined;
      cursor.active.statusCalls=undefined;cursor.active.memberRules=undefined;
    }
    cursor.sampledRules.clear();
    return;
  }
  if(cursor.fullHooks&&row.type==='event_msg'&&typeof p?.type!=='string')return resetEvidence(cursor);
  if(cursor.fullHooks&&row.type==='response_item'&&typeof p?.type!=='string')return missHookHistory(cursor,cursor.fullHooks);
  if(!p||typeof p.type!=='string')return;
  const at=typeof row.timestamp==='string'?Date.parse(row.timestamp):NaN;
  if(row.type==='event_msg'){
    if(cursor.targets&&p.thread_id!==undefined&&p.thread_id!==sessionId)return;
    if(p.type==='turn_aborted'&&cursor.fullHooks&&Number.isFinite(at))return abortHookTurn(cursor,p.turn_id,at,cursor.fullHooks);

    if(p.type==='turn_aborted'&&id(p.turn_id)&&Number.isFinite(at))return resetEvidence(cursor,[p.turn_id]);

    if(p.type==='thread_rolled_back')return resetEvidence(cursor,
      Number.isFinite(at)&&Number.isSafeInteger(p.num_turns)&&p.num_turns>=0?[]:undefined);
    if(p.type==='turn_aborted')return resetEvidence(cursor);
    if(startEvents.has(p.type))return Number.isFinite(at)?start(cursor,p,at):resetEvidence(cursor);
    if(completeEvents.has(p.type))return Number.isFinite(at)?complete(cursor,p,at):resetEvidence(cursor);
    if(cursor.fullHooks)return;
    if(p.type==='user_message'&&cursor.active){recordInput(cursor.active,p);return;}
    if(p.type==='item_completed'){
      if(p.item?.type==='UserMessage'&&(!id(p.thread_id)||!id(p.turn_id)||!Number.isFinite(at)))return resetEvidence(cursor);
      if(Number.isFinite(at))itemCompleted(cursor.active,p,at,sessionId);
    }
  }else if(row.type==='response_item'){
    if(cursor.fullHooks&&!Number.isFinite(at))return missHookHistory(cursor,cursor.fullHooks);
    if(p.role==='user'&&!Number.isFinite(at))return resetEvidence(cursor);
    if(Number.isFinite(at))response(cursor,p,row.metadata,at,queued,frame.start);
  }
}

function oversized(cursor:Cursor,frame:Extract<RolloutFrame,{kind:'oversize'}>):void{
  if(frame.nul)return resetEvidence(cursor);
  const {type,payload}=rolloutRecordPrefix(frame.head);

  if(type==='response_item'&&(payload.type==='function_call_output'||payload.type==='custom_tool_call_output')
    &&(cursor.active||!cursor.offeredCall||payload.call_id!==undefined&&payload.call_id!==cursor.offeredCall.id)){
    cursor.queuedAgentMetadata=false;
  }else if(cursor.fullHooks&&type==='event_msg'&&(payload.type==='agent_reasoning'||payload.type==='agent_message')){

    return;
  }else if(cursor.fullHooks&&type==='response_item'){
    missHookHistory(cursor,cursor.fullHooks);
  }else resetEvidence(cursor);
}

const empty=(status:CodexTurnEvidence['status']):CodexTurnEvidence=>({status,caughtUp:false,turns:[],bytesRead:0});


export async function readCodexTurnEvidence(file:unknown,sessionId:string,maxBytes=SCAN_BYTES):Promise<CodexTurnEvidence>{
  return readEvidence(file,sessionId,maxBytes);
}


export async function readCodexRoomHookEvidence(file:unknown,sessionId:string,requestedTokenIds:ReadonlySet<string>,current?:()=>boolean):Promise<CodexRoomHookEvidence>{
  if(current?.()===false)return{status:'unavailable',caughtUp:false,roomHooks:[],bytesRead:0};
  const evidence=await readEvidence(file,sessionId,SCAN_BYTES,[...requestedTokenIds].sort());
  if(current?.()===false)return{status:'unavailable',caughtUp:false,roomHooks:[],bytesRead:evidence.bytesRead};
  const {status,caughtUp,roomHooks=[],bytesRead,reason}=evidence;
  return{status,caughtUp,roomHooks,bytesRead,...(reason?{reason}:{})};
}

async function readEvidence(file:unknown,sessionId:string,maxBytes:number,requested?:readonly string[],targets?:readonly string[]):Promise<CodexTurnEvidence>{
  if(!id(file)||!id(sessionId))return empty('unavailable');
  const fd=await open(file,'r').catch(()=>undefined);if(!fd)return empty('unavailable');
  const stat=await fd.stat({bigint:true}).catch(()=>undefined);
  if(!stat){await fd.close();return empty('unavailable');}
  const key=JSON.stringify(targets?[file,sessionId,'turns',targets]:requested?[file,sessionId,requested]:[file,sessionId]),running=pending.get(key);
  if(running){
    await fd.close();
    if(sameRolloutVersion(running.stat,stat))return running.work;
    await running.work;
    return readEvidence(file,sessionId,maxBytes,requested,targets);
  }
  const work=read(file,sessionId,key,fd,stat,maxBytes,requested,targets).finally(()=>pending.delete(key));pending.set(key,{stat,work});return work;
}


export async function catchUpCodexTurnEvidence(file:unknown,sessionId:string,current?:()=>boolean,targets?:readonly string[]):Promise<CodexTurnEvidence>{
  const requested=targets?.length?[...new Set(targets)].sort():undefined;
  const read=(maxBytes:number)=>readEvidence(file,sessionId,maxBytes,undefined,requested);
  let result=await read(SCAN_BYTES),bytes=result.bytesRead;
  while(result.status==='supported'&&!result.caughtUp&&result.bytesRead&&bytes<SCAN_BYTES&&current?.()!==false){
    await yieldToIo();if(current?.()===false)break;
    result=await read(SCAN_BYTES-bytes);bytes+=result.bytesRead;
  }
  return{...result,bytesRead:bytes};
}

async function read(file:string,sessionId:string,key:string,fd:FileHandle,stat:BigIntStats,maxBytes:number,requested?:readonly string[],targets?:readonly string[]):Promise<CodexTurnEvidence>{
  try{
    const size=Number(stat.size),read=rolloutReads(fd);let cursor=cursors.get(key);
    if(!stat.isFile()||!Number.isSafeInteger(size))return empty('unavailable');
    if(cursor&&!sameRolloutVersion(cursor.stat,stat)&&(!sameRollout(cursor.stat,stat)||stat.size<=cursor.stat.size||!cursor.seam||!await matchesRolloutSeam(read,cursor.seam))){
      cursors.delete(key);cursor=undefined;
    }
    const fromHeader=cursor?.targets?.fallback==='queued';
    if(!cursor||fromHeader){
      const header=await rolloutHeader(read,size,sessionId);if(!header)return empty('unsupported');
      const offset=requested||fromHeader?header.end:Math.max(header.end,size-SCAN_BYTES),skip=offset>header.end&&(await read(offset-1,1))[0]!==10;
      cursor={stat,frames:new RolloutFrames(offset,undefined,skip),idleBoundary:offset===header.end,queuedAgentMetadata:false,turns:[],
        hookFrames:new Map(),sampledHooks:new Map(),sampledRules:new Map(),
        ...(targets?{targets:{requested:new Set(targets),completed:new Set<string>(),...(offset>header.end?{fallback:'tail' as const}:{})}}:{}),
        ...(requested?{fullHooks:{requested:new Set(requested),retained:new Map(),candidates:new Map()}}:{})};
    }
    cursors.delete(key);cursors.set(key,cursor);
    if(cursors.size>16)cursors.delete(cursors.keys().next().value!);
    const active=cursor,{frames}=active,limit=Math.min(size,frames.offset+maxBytes);
    let bytesRead=0;let snapshotSeam=cursor.fullHooks?await readRolloutSeam(read,size):undefined;
    if(frames.offset<limit){
      snapshotSeam??=await readRolloutSeam(read,limit);
      bytesRead=await scanRollout(read,frames,limit,frame=>{
        if(frame.kind==='line')accept(active,frame,sessionId);
        else if(frame.kind==='oversize')oversized(active,frame);
      },performance.now()+SCAN_MS);
      cursor.seam=frames.offset===snapshotSeam.end?snapshotSeam:await readRolloutSeam(read,frames.offset);
    }
    cursor.seam??=await readRolloutSeam(read,frames.offset);
    const current=snapshotSeam?await settleRollout(file,stat,read,snapshotSeam):currentRollout(file,stat,true);
    cursor.stat=stat;
    const reason=cursor.fullHooks?.gap;
    const caughtUp=!reason&&frames.offset===size&&!frames.partial&&current.size===stat.size;
    if(caughtUp&&cursor.targets?.fallback==='tail'&&cursor.targets.completed.size<cursor.targets.requested.size)
      cursor.targets.fallback='queued';
    if(!cursor.fullHooks)for(const map of [cursor.hookFrames,cursor.sampledHooks])
      for(const [key,{offset}] of map)if(offset<frames.offset-SCAN_BYTES)map.delete(key);
    for(const [key,{offset}] of cursor.sampledRules)if(offset<frames.offset-SCAN_BYTES)cursor.sampledRules.delete(key);
    const roomHooks=[...cursor.sampledHooks.values()].map(value=>value.frame);
    const memberRules=[...cursor.sampledRules.values()].map(value=>value.proof);
    return{status:'supported',caughtUp,latestTurnId:cursor.latestTurnId,latestTurnEnd:cursor.latestTurnEnd,openTurnId:cursor.active?.turnId,
      turns:[...cursor.turns],bytesRead,...(cursor.targets?{completedTargets:[...cursor.targets.completed]}:{}),
      ...(roomHooks.length?{roomHooks}:{}),...(memberRules.length?{memberRules}:{}),...(reason?{reason}:{})};
  }catch{cursors.delete(key);return empty('unavailable');}
  finally{if(fd.fd!==-1)await fd.close();}
}
