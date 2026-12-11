import {type BigIntStats} from 'node:fs';
import {open} from 'node:fs/promises';
import {currentRollout,matchesRolloutPosition,matchesRolloutSeam,parseCodexRolloutRecord,readRolloutSeam,rememberRollout,ROLLOUT_SCAN_BYTES,ROLLOUT_SCAN_MS,rolloutHeader,rolloutPosition,rolloutReads,rolloutSeamDigest,RolloutFrames,RolloutTurnStart,rolloutStartEvents,rolloutEndEvents,sameRollout,sameRolloutVersion,scanRollout,settleRollout,withRolloutSync,type RolloutFrame,type RolloutPosition,type RolloutSeam} from './codex-rollout.js';

export type CodexSubagentReadFloor=RolloutPosition;
export interface CodexSubagentReadCandidate {key:string;agentId:string;childTurnId:string;agentPath?:string;floor:CodexSubagentReadFloor}
export interface CodexSubagentContinuation {
  verified:boolean;read:ReadonlySet<string>;continued:ReadonlySet<string>;openTurnId?:string;closedTurnId?:string;lastProgressAt?:number;
  scanning?:true;unchecked?:ReadonlySet<string>;legacy?:ReadonlyMap<string,{turnId:string;completed:boolean}>;
}


export function captureCodexSubagentReadFloor(file:unknown,sessionId:string):CodexSubagentReadFloor|undefined{
  return withRolloutSync(file,sessionId,(_fd,stat,_header,seam)=>rolloutPosition(stat,seam),{allowAppend:true});
}

const sequence=(value:unknown):number|undefined=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0?value:undefined;

function v1Result(item:any):string|undefined{
  if(item.type!=='message'||item.role!=='user'||!Array.isArray(item.content))return;
  const kinds=item.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if(!Array.isArray(kinds))return;
  const index=kinds.indexOf('multi_agent.subagent_notification');
  if(index<0||index!==kinds.lastIndexOf('multi_agent.subagent_notification'))return;
  const content=item.content[index];
  if(content?.type!=='input_text'||typeof content.text!=='string')return;
  const match=/^<subagent_notification>\n([\s\S]+)\n<\/subagent_notification>$/.exec(content.text);
  if(!match)return;
  let notice:any;try{notice=JSON.parse(match[1]!);}catch{return;}
  if(typeof notice?.agent_path==='string'&&notice.status&&Object.hasOwn(notice.status,'completed'))return notice.agent_path;
}

function v2Result(item:any):string|undefined{
  if(item.type!=='agent_message'||typeof item.author!=='string'||!Array.isArray(item.content)||item.content.length!==1)return;
  const separator=item.author.lastIndexOf('/');
  if(separator<1||item.recipient!==item.author.slice(0,separator))return;
  const [content]=item.content;
  if(content?.type==='input_text'&&typeof content.text==='string'&&content.text.startsWith(`Message Type: FINAL_ANSWER\nTask name: ${item.recipient}\nSender: ${item.author}\nPayload:\n`))return item.author;
}

export const codexQueuedAgentMetadata=(row:any):boolean=>row.type==='inter_agent_communication_metadata'&&row.payload?.trigger_turn===false;
export const codexChildResult=(item:any,queued:boolean):string|undefined=>v1Result(item)??(queued?v2Result(item):undefined);

const MODEL_TOOL_TYPES=new Set(['function_call','custom_tool_call','local_shell_call','web_search_call','image_generation_call','computer_call']);
const COMPLETION_PREFIX='subagent-completed-';
interface EvidenceScan {
  descriptor:BigIntStats;seam:RolloutSeam;headerEnd:number;lookback?:RolloutTurnStart;fullPrefix:boolean;
  input:string;signatures:Set<string>;candidates:Map<number,CodexSubagentReadCandidate[]>;
  cursor?:ContinuationCursor;frames?:RolloutFrames;proof?:CodexSubagentContinuation;
}
const continuationCache=new Map<string,EvidenceScan>();
const running=new Map<string,{input:string;work:Promise<CodexSubagentContinuation>}>();

interface SampledChildResult {key:string;sequence:number;turnId?:string}
interface ChildCompletionInterval {
  candidate?:CodexSubagentReadCandidate;
  result?:SampledChildResult;
  afterSequence?:number;
  ambiguous:boolean;
}

interface ContinuationCursor {
  start:number;queued:boolean;mayInfer:boolean;inferredOpen:boolean;gapEnd?:number;
  openTurnId?:string;closedTurnId?:string;lastProgressAt?:number;
  read:Set<string>;continued:Set<string>;waitingForTool:Map<string,SampledChildResult>;
  unsampled:Map<string,SampledChildResult>;intervals:Map<string,ChildCompletionInterval>;
  taintedAgents:Set<string>;
  legacy:Map<string,{sequence?:number;turnId?:string;completed:boolean}>;
  legacyAmbiguous:Set<string>;
  legacyFloor:number;
}

function nativeCompletedChild(row:any,sessionId:string):{path:string;agentId:string;turnId:string}|undefined{
  const event=row.payload,item=event?.item;
  if(row.type!=='event_msg'||event?.type!=='item_completed'||event.thread_id!==sessionId
    ||item?.type!=='SubAgentActivity'||item.kind!=='completed'||typeof item.id!=='string'||!item.id.startsWith(COMPLETION_PREFIX)
    ||typeof item.agent_thread_id!=='string'||typeof item.agent_path!=='string')return;
  return{path:item.agent_path,agentId:item.agent_thread_id,turnId:item.id.slice(COMPLETION_PREFIX.length)};
}

function nativeV2Final(row:any,queued:boolean):string|undefined{
  const item=row.payload;
  if(row.type!=='response_item'||row.metadata?.compaction_output
    ||item?.internal_chat_message_metadata_passthrough?.content_item_metadata?.[0]?.provenance?.type!=='tool'
    ||item.internal_chat_message_metadata_passthrough.content_item_metadata[0].provenance.namespace!=='collaboration'||!queued)return;
  return v2Result(item);
}

function modelActivity(row:any):{turnId:string;tool:boolean;sampled?:number}|undefined{
  const item=row.payload;
  if(row.type!=='response_item'||row.metadata?.compaction_output||!item)return;
  const turnId=item.internal_chat_message_metadata_passthrough?.turn_id??row.metadata?.retained_source?.id?.turn_id;
  if(typeof turnId!=='string'||!turnId)return;
  const tool=MODEL_TOOL_TYPES.has(item.type);
  if(tool||item.type==='reasoning'||item.type==='message'&&item.role==='assistant')return{turnId,tool,sampled:sequence(row.metadata?.sampled_through_sequence)};
}


const empty=(scanning=false):CodexSubagentContinuation=>({verified:false,read:new Set(),continued:new Set(),...(scanning?{scanning:true as const}:{})});
const withUnchecked=(proof:CodexSubagentContinuation,keys:ReadonlySet<string>):CodexSubagentContinuation=>
  keys.size?{...proof,unchecked:keys}:proof;

export async function readCodexSubagentContinuation(file:unknown,sessionId:string,pending:readonly CodexSubagentReadCandidate[]):Promise<CodexSubagentContinuation>{
  const pendingKeys=new Set(pending.map(candidate=>candidate.key));
  if(typeof file!=='string'||!file||!sessionId)return withUnchecked(empty(),pendingKeys);
  const key=JSON.stringify([file,sessionId]);
  const signatures=new Set(pending.map(candidate=>JSON.stringify(candidate)));
  const input=JSON.stringify([...signatures].sort());
  const current=running.get(key);
  if(current){
    if(current.input===input)return current.work;
    await current.work;
    return readCodexSubagentContinuation(file,sessionId,pending);
  }
  const work=readContinuation(file,sessionId,pending,key,input,signatures,pendingKeys).finally(()=>running.delete(key));
  running.set(key,{input,work});return work;
}

async function readContinuation(file:string,sessionId:string,pending:readonly CodexSubagentReadCandidate[],
  cacheKey:string,input:string,signatures:Set<string>,pendingKeys:Set<string>):Promise<CodexSubagentContinuation>{
  const unavailable=()=>withUnchecked(empty(),pendingKeys);
  const fd=await open(file,'r').catch(()=>undefined);
  if(!fd)return unavailable();
  try{
    const descriptor=await fd.stat({bigint:true}),size=Number(descriptor.size),readAt=rolloutReads(fd);
    if(!descriptor.isFile()||!Number.isSafeInteger(size))return unavailable();
    let cached=continuationCache.get(cacheKey);
    const sameVersion=!!cached&&sameRolloutVersion(cached.descriptor,descriptor);
    if(cached&&cached.input===input&&cached.proof&&sameVersion)
      return currentRollout(file,descriptor,true).size===descriptor.size?cached.proof:empty(true);
    const seam=await readRolloutSeam(readAt,size);

    if(cached&&!sameVersion&&(!sameRollout(cached.descriptor,descriptor)||descriptor.size<=cached.descriptor.size||!await matchesRolloutSeam(readAt,cached.seam)))cached=undefined;
    if(cached&&!cached.fullPrefix&&pending.length)cached=undefined;
    if(cached&&cached.input!==input){
      const frames=cached.frames,old=cached.signatures,previous=[...cached.candidates.values()].flat(),seenKeys=new Set(previous.map(candidate=>candidate.key));
      const changedGroup=previous.some(candidate=>pendingKeys.has(candidate.key)&&!signatures.has(JSON.stringify(candidate)));
      if(!frames||pending.some(candidate=>!old.has(JSON.stringify(candidate))&&
        (seenKeys.has(candidate.key)||candidate.floor.offset<frames.offset))||changedGroup)cached=undefined;
    }
    const headerEnd=cached?.headerEnd??(await rolloutHeader(readAt,size,sessionId))?.end;
    if(headerEnd===undefined)return unavailable();
    let candidates=cached?.candidates??new Map<number,CodexSubagentReadCandidate[]>();
    if(!cached||cached.input!==input){
      const verified=new Set([...candidates.values()].flat().map(candidate=>JSON.stringify(candidate)));
      const digests=new Map<number,string>();
      candidates=new Map();
      for(const candidate of pending){
        const {floor}=candidate;
        if(!matchesRolloutPosition(floor,descriptor,true)||floor.offset<headerEnd)continue;
        if(!verified.has(JSON.stringify(candidate))&&floor.seam!==undefined){
          let digest=digests.get(floor.offset);
          if(digest===undefined){digest=rolloutSeamDigest(seam.end===floor.offset?seam:await readRolloutSeam(readAt,floor.offset));digests.set(floor.offset,digest);}
          if(digest!==floor.seam)continue;
        }
        const atFloor=candidates.get(floor.offset);
        if(atFloor)atFloor.push(candidate);else candidates.set(floor.offset,[candidate]);
      }
    }
    const inputChanged=!!cached&&cached.input!==input;

    const state:EvidenceScan=cached??{descriptor,seam,headerEnd,input,signatures,candidates,fullPrefix:!!pending.length,
      ...(!pending.length?{lookback:new RolloutTurnStart(headerEnd,size,seam.bytes.at(-1)!==10)}:{})};
    Object.assign(state,{descriptor,seam,input,signatures,candidates,proof:undefined});
    rememberRollout(continuationCache,cacheKey,state,16,scan=>!scan.proof);
    const budget={bytes:ROLLOUT_SCAN_BYTES,deadline:performance.now()+ROLLOUT_SCAN_MS};
    if(state.lookback&&state.lookback.offset===undefined)await state.lookback.advance(readAt,budget,sessionId);
    const start=state.lookback?state.lookback.offset:headerEnd;
    if(start===undefined){
      await settleRollout(file,descriptor,readAt,seam);
      return empty(true);
    }
    const frames=state.frames??=new RolloutFrames(start,undefined,false,true);
    const cursor:ContinuationCursor=state.cursor??={start,queued:false,mayInfer:start>headerEnd,inferredOpen:false,
      read:new Set(),continued:new Set(),waitingForTool:new Map(),unsampled:new Map(),intervals:new Map(),taintedAgents:new Set(),
      legacy:new Map(),legacyAmbiguous:new Set(),legacyFloor:headerEnd};
    const {read,continued,waitingForTool,intervals,unsampled,taintedAgents}=cursor;
    if(inputChanged){
      for(const [key] of cursor.legacy)if(!pendingKeys.has(key))cursor.legacy.delete(key);
      for(const [key] of waitingForTool)if(!pendingKeys.has(key))waitingForTool.delete(key);
      for(const [key] of unsampled)if(!pendingKeys.has(key))unsampled.delete(key);
      for(const key of read)if(!pendingKeys.has(key))read.delete(key);
      for(const key of continued)if(!pendingKeys.has(key))continued.delete(key);
      for(const key of cursor.legacyAmbiguous)if(!pendingKeys.has(key))cursor.legacyAmbiguous.delete(key);
    }
    const candidateFloors=[...candidates].sort(([left],[right])=>left-right);
    const byAuthor=new Map<string,CodexSubagentReadCandidate[]>();
    for(const group of candidates.values())for(const candidate of group){
      if(!matchesRolloutPosition(candidate.floor,descriptor))continue;
      for(const author of new Set([candidate.agentId,candidate.agentPath]))if(author){
        const matches=byAuthor.get(author);
        if(matches)matches.push(candidate);else byAuthor.set(author,[candidate]);
      }
    }
    let candidateIndex=0;
    const taintCandidatesBefore=(resumeOffset:number):void=>{
      for(let entry;(entry=candidateFloors[candidateIndex])&&entry[0]<resumeOffset;candidateIndex++){

        if(entry[0]>=cursor.start)for(const candidate of entry[1])taintedAgents.add(candidate.agentId);
      }
      if(!intervals.size&&!taintedAgents.size)cursor.start=resumeOffset;
    };
    const resetEvidence=(canInfer:boolean):void=>{
      read.clear();continued.clear();waitingForTool.clear();unsampled.clear();
      cursor.openTurnId=cursor.closedTurnId=cursor.lastProgressAt=undefined;
      cursor.queued=cursor.inferredOpen=false;cursor.mayInfer=canInfer;
    };
    const resetLegacy=(offset:number):void=>{
      cursor.legacy.clear();cursor.legacyAmbiguous.clear();cursor.legacyFloor=offset;
    };

    const evidenceGap=(resumeOffset:number):void=>{
      resetEvidence(true);
      resetLegacy(resumeOffset);

      cursor.gapEnd=resumeOffset;

      for(const author of intervals.keys())intervals.set(author,{ambiguous:true});
      taintCandidatesBefore(resumeOffset);
    };
    const activity=(turnId:string,options:{sampled?:number;tool:boolean;canInfer:boolean;at:number}):void=>{
      const {sampled,tool,canInfer,at}=options;
      if(cursor.openTurnId===undefined&&cursor.mayInfer&&canInfer){cursor.openTurnId=turnId;cursor.mayInfer=false;cursor.inferredOpen=true;}
      else if(cursor.inferredOpen&&turnId!==cursor.openTurnId&&canInfer){
        cursor.openTurnId=undefined;cursor.lastProgressAt=undefined;cursor.inferredOpen=false;continued.clear();
      }
      if(turnId!==cursor.openTurnId)return;
      if(Number.isFinite(at))cursor.lastProgressAt=Math.max(cursor.lastProgressAt??at,at);
      if(tool)for(const [key,result] of waitingForTool){
        if(result.turnId===turnId){continued.add(key);waitingForTool.delete(key);}
      }
      if(sampled!==undefined)for(const [key,result] of unsampled){
        if(result.turnId===turnId&&sampled>=result.sequence){read.add(key);unsampled.delete(key);}
      }
    };
    const accept=(row:any,{start,end}:RolloutFrame):void=>{
      const previousQueued=cursor.queued,at=typeof row.timestamp==='string'?Date.parse(row.timestamp):NaN;
      cursor.queued=codexQueuedAgentMetadata(row);
      if(row.type==='compacted'){unsampled.clear();waitingForTool.clear();resetLegacy(end);return;}
      if(row.metadata?.compaction_output)return;
      const eventPayload=row.type==='event_msg'?row.payload:undefined;
      if(eventPayload&&(eventPayload.thread_id===undefined||eventPayload.thread_id===sessionId)){
        const {type,turn_id}=eventPayload;
        if(type==='thread_rolled_back'){
          resetEvidence(false);resetLegacy(end);intervals.clear();taintedAgents.clear();cursor.start=end;cursor.gapEnd=undefined;return;
        }
        if(rolloutStartEvents.has(type)){
          if(cursor.openTurnId!==turn_id)continued.clear();
          cursor.openTurnId=typeof turn_id==='string'&&turn_id?turn_id:undefined;
          cursor.closedTurnId=cursor.lastProgressAt=undefined;
          cursor.mayInfer=cursor.inferredOpen=false;return;
        }
        if(rolloutEndEvents.has(type)){
          if(cursor.openTurnId!==undefined&&turn_id!==cursor.openTurnId)return;
          for(const match of cursor.legacy.values())if(match.turnId===turn_id){
            if(type==='turn_aborted')match.turnId=undefined;else match.completed=true;
          }
          cursor.openTurnId=cursor.lastProgressAt=undefined;cursor.mayInfer=cursor.inferredOpen=false;
          cursor.closedTurnId=typeof turn_id==='string'&&turn_id?turn_id:undefined;
          continued.clear();unsampled.clear();waitingForTool.clear();return;
        }
        if((type==='mcp_tool_call_begin'||type==='mcp_tool_call_end')&&typeof turn_id==='string'&&turn_id){
          const began=type==='mcp_tool_call_begin';activity(turn_id,{tool:began,canInfer:began,at});return;
        }
      }
      if(row.type==='event_msg'&&!eventPayload?.type)return evidenceGap(end);
      const event=nativeCompletedChild(row,sessionId);
      if(event){
        const previous=intervals.get(event.path);
        const matches=candidates.get(start)?.filter(candidate=>candidate.agentId===event.agentId&&candidate.childTurnId===event.turnId
          &&(!candidate.agentPath||candidate.agentPath===event.path));
        const candidate=matches?.[0];
        const exact=matches?.every(match=>match.key===candidate?.key)?candidate:undefined;

        const ambiguous=cursor.gapEnd!==undefined||taintedAgents.has(event.agentId)||!!previous&&(previous.ambiguous||!previous.result);
        intervals.set(event.path,{ambiguous,afterSequence:previous?.result?.sequence,candidate:exact});
        return;
      }
      const item=row.type==='response_item'&&!row.metadata?.compaction_output?row.payload:undefined;
      if(item){
        const metadata=item.internal_chat_message_metadata_passthrough;
        const scope=metadata?.turn_id??row.metadata?.retained_source?.id?.turn_id;
        const legacyV2=!metadata?.content_item_metadata&&previousQueued?v2Result(item):undefined;
        const reference=v1Result(item)??(legacyV2&&cursor.gapEnd===undefined&&!intervals.has(legacyV2)?legacyV2:undefined);
        if(reference&&!(item.type==='agent_message'&&typeof scope==='string'&&scope!==cursor.openTurnId)){
          const compatible=byAuthor.get(reference)?.filter(candidate=>candidate.floor.offset>=cursor.legacyFloor&&candidate.floor.offset<=start)??[];
          for(const candidate of compatible){
            if(compatible.length!==1||cursor.legacy.has(candidate.key))cursor.legacyAmbiguous.add(candidate.key);
            else cursor.legacy.set(candidate.key,{sequence:sequence(row.metadata?.history_sequence),completed:false});
          }
        }else if(cursor.openTurnId&&!cursor.inferredOpen&&(scope===undefined||scope===cursor.openTurnId)
          &&item.type==='message'&&item.role==='assistant'&&Array.isArray(item.content)&&item.content.some((entry:any)=>entry?.type==='output_text'
            &&typeof entry.text==='string'&&entry.text.trim())){
          const sampled=sequence(row.metadata?.sampled_through_sequence);
          for(const match of cursor.legacy.values())if(!match.completed&&(match.sequence===undefined?sampled===undefined:sampled!==undefined&&sampled>=match.sequence))
            match.turnId=cursor.openTurnId;
        }
      }
      const author=nativeV2Final(row,previousQueued);
      if(author){
        const interval=intervals.get(author);
        if(!interval)return;
        const text=row.payload.content[0].text as string,payload=text.slice(text.indexOf('\nPayload:\n')+'\nPayload:\n'.length);

        if(payload.startsWith('Agent errored:')||payload.startsWith('Agent interrupted by Guardian:')||['Agent shut down.','Agent was not found.'].includes(payload))return;
        if(interval.result||interval.ambiguous){
          interval.ambiguous=true;
          if(interval.result){
            const {key}=interval.result;
            read.delete(key);continued.delete(key);unsampled.delete(key);waitingForTool.delete(key);
          }
          return;
        }
        const resultSequence=sequence(row.metadata?.history_sequence);
        if(resultSequence===undefined||resultSequence<=(interval.afterSequence??0)){interval.ambiguous=true;return;}
        const candidate=interval.candidate,key=candidate?.key??'',turnId=row.payload.internal_chat_message_metadata_passthrough.turn_id;
        interval.result={key,sequence:resultSequence,turnId:typeof turnId==='string'&&turnId?turnId:undefined};
        if(candidate&&interval.result.turnId){
          waitingForTool.set(key,interval.result);
          if(matchesRolloutPosition(candidate.floor,descriptor))unsampled.set(key,interval.result);
        }
        return;
      }
      const model=modelActivity(row);
      if(model&&(model.sampled!==undefined||model.turnId===cursor.openTurnId))activity(model.turnId,{...model,canInfer:model.sampled!==undefined,at});
    };
    if(budget.bytes>0&&performance.now()<budget.deadline)await scanRollout(readAt,frames,Math.min(size,frames.offset+budget.bytes),frame=>{
      let row:Record<string,any>|null|undefined;
      if(frame.kind==='oversize'){
        const p=frame.projection;
        if(!p?.type)return evidenceGap(frame.end);
        if(p.type==='response_item'){
          if(!p.payloadType||p.payloadType==='agent_message'||p.payloadType==='message'&&(!p.role||p.role==='user'&&p.hasContentItemKinds))
            return evidenceGap(frame.end);
          row={type:p.type,timestamp:p.timestamp,metadata:{sampled_through_sequence:p.sampledSequence,compaction_output:p.compactionOutput,
            retained_source:{id:{turn_id:p.retainedTurnId}}},payload:{type:p.payloadType,role:p.role,internal_chat_message_metadata_passthrough:{turn_id:p.turnId}}};
        }else if(p.type==='event_msg'&&p.payloadType){
          if(p.payloadType==='item_completed'&&(!p.itemType||p.itemType==='SubAgentActivity'&&(!p.itemKind||p.itemKind==='completed'
            &&(!p.itemId||!p.itemAgentId||!p.itemAgentPath))))return evidenceGap(frame.end);
          row={type:p.type,timestamp:p.timestamp,metadata:{compaction_output:p.compactionOutput},payload:{type:p.payloadType,thread_id:p.eventThreadId,turn_id:p.eventTurnId,
            item:{type:p.itemType,id:p.itemId,kind:p.itemKind,agent_thread_id:p.itemAgentId,agent_path:p.itemAgentPath}}};
        }else if(p.type==='compacted')row={type:p.type};
        else return evidenceGap(frame.end);
      }else if(frame.kind==='line'){
        try{row=parseCodexRolloutRecord(frame.bytes);}
        catch(error){if((error as {code?:string}).code==='history_invalid_utf8')return evidenceGap(frame.end);throw error;}
      }
      if(row===undefined)return;
      if(typeof row?.type==='string')accept(row,frame);
      else evidenceGap(frame.end);
    },budget.deadline);
    const current=await settleRollout(file,descriptor,readAt,seam);
    if(current.size!==descriptor.size||frames.offset!==size)return empty(true);
    const {openTurnId,closedTurnId,lastProgressAt}=cursor;
    const legacy=new Map<string,{turnId:string;completed:boolean}>();
    for(const [key,match] of cursor.legacy)if(match.turnId&&!cursor.legacyAmbiguous.has(key)&&pendingKeys.has(key))
      legacy.set(key,{turnId:match.turnId,completed:match.completed});
    const unchecked=new Set(pendingKeys);
    if(!frames.partial)for(const [floor,entries] of candidates){
      if(cursor.gapEnd!==undefined&&floor<cursor.gapEnd)continue;
      for(const candidate of entries)unchecked.delete(candidate.key);
    }
    const proof=withUnchecked(frames.partial?empty():{verified:true,read:new Set([...read].filter(key=>pendingKeys.has(key))),
      continued:new Set([...continued].filter(key=>pendingKeys.has(key))),...(openTurnId?{openTurnId}:{}),...(closedTurnId?{closedTurnId}:{}),
      ...(lastProgressAt===undefined?{}:{lastProgressAt}),...(legacy.size?{legacy}:{})},unchecked);
    state.proof=proof;return proof;
  }catch{continuationCache.delete(cacheKey);return unavailable();}
  finally{await fd.close();}
}
