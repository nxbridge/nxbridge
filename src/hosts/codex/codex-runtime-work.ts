import {statSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {win32} from 'node:path';
import type {RpcClient} from '../../ipc/rpc.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {CodexNativeWorkError,codexNativeWorkLabel,parseCodexNativeWorkBlocker,type CodexNativeWorkBlocker} from '../../shared/codex-native-work.js';
import {runtimeFor,writeExistingRuntime,type ManagedRuntime,type RuntimeRecord} from '../managed-runtimes.js';
import type {CodexThread} from './adapter.js';
import {catalogCodexThreads,codexEvidenceTimeout,codexTurnSummaryPage,readCodexThread} from './codex-evidence.js';
import {codexParent,codexSubagent} from './codex-lineage.js';
import {timeCodexRestart} from './codex-restart-timing.js';
import {codexThreadIdle,codexThreadState} from './codex-thread-state.js';
import {currentRollout,observeRolloutHeader,parseCodexRolloutRecord,rolloutReads,RolloutFrames,scanRollout} from './codex-rollout.js';
import {settleFileRead} from '../../shared/file-observation.js';

export type CodexChildWorkMethod='thread/queue/list'|'thread/backgroundTerminals/list';
export interface CodexChildWorkPage {data:unknown[];nextCursor?:string|null}
export type CodexChildWorkControl=(rpc:RpcClient,method:CodexChildWorkMethod,id:string,beforeSend:()=>void,timeout?:number)=>Promise<CodexChildWorkPage>;
export interface CodexFamilyWorkOptions {
  home:string;runtime:ManagedRuntime;guard:()=>void;childControl:CodexChildWorkControl;timeout?:number;
}
export type CodexHookRestartReadiness={ready:true;progress?:unknown}|{ready:false;blocker:CodexNativeWorkBlocker;error?:string;code?:string};

type WorkScope={threadId:string;childName?:string};
const scopeFor=(threadId:string,thread?:CodexThread):WorkScope=>{
  const childName=codexNativeWorkLabel(thread?.name??thread?.source?.subAgent?.thread_spawn?.agent_nickname??thread?.source?.subAgent?.spawn?.agentNickname);
  return{threadId,...(childName?{childName}:{})};
};

function unverified(error:unknown,scope:WorkScope):Error{
  if(error instanceof Error&&'nativeWorkBlocker' in error)return error;
  const blocker={...scope,kind:'unverified'} as const;

  return error instanceof Error?Object.assign(error,{nativeWorkBlocker:blocker})
    :new CodexNativeWorkError('native_work_unverified','没法确认 Codex 里的任务是否都已结束，没有重启。',blocker);
}

function knownWorkPage(result:CodexChildWorkPage|undefined):boolean{
  return Array.isArray(result?.data)&&(result.nextCursor==null||
    !!result.data.length&&typeof result.nextCursor==='string'&&!!result.nextCursor);
}

function pendingWork(method:CodexChildWorkMethod,result:CodexChildWorkPage,scope:WorkScope,child:boolean):void{
  if(!result.data.length)return;
  const count={observed:result.data.length,complete:result.nextCursor==null};
  if(method==='thread/queue/list')throw new CodexNativeWorkError('delivery_unsettled',
    child?'子代理还有排队输入，未执行重启。':'原生线程还有排队输入，未执行重启；请先处理队列。',{...scope,kind:'queue',count});
  const terminal=result.data[0] as {processId?:unknown;itemId?:unknown;command?:unknown}|null|undefined;
  const command=typeof terminal?.command==='string'?/^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\S+))/.exec(terminal.command.trimStart()):undefined;
  const argv0=command?.[1]??command?.[2]??command?.[3];
  const kind=child?'child_terminal':'root_terminal',blocker={...scope,kind,verdict:'unverified',count} as const;
  throw new CodexNativeWorkError('session_busy',child?'子代理还有后台终端任务，未执行重启。':'目标还有后台终端任务，未执行重启；请先等待任务结束。',
    parseCodexNativeWorkBlocker({...blocker,processId:terminal?.processId,itemId:terminal?.itemId,commandName:argv0&&win32.basename(argv0)})??blocker);
}

export function assertCodexWorkIdle(thread:CodexThread,allowUnloaded=false,child=false):void{
  if(codexThreadIdle(thread)||allowUnloaded&&thread.status?.type==='notLoaded'&&!thread.status.activeFlags?.length&&!thread.turns?.some(turn=>turn.status==='inProgress'))return;
  const state=codexThreadState(thread);
  throw new CodexNativeWorkError(child?'subagent_active':'session_busy',child?'Codex 还有子代理在运行，未执行重启；等它们结束后再试一次。':
    '目标仍在运行或等待输入/审批，未执行重启；请在空闲后重试。',
    {...scopeFor(thread.id,child?thread:undefined),kind:state==='busy'||state==='needsHuman'?'active':'unverified'});
}


export async function loadedCodexThreads(rpc:RpcClient,phaseDeadline?:number):Promise<Set<string>>{
  const loaded=new Set<string>(),cursors=new Set<string>(),deadline=Math.min(performance.now()+5000,phaseDeadline??Infinity);
  let cursor:string|undefined;
  const incomplete=()=>new BridgeError('restart_verification_failed','没能完整读取 Codex 正在加载的会话列表。');
  for(let pageIndex=0;pageIndex<10;pageIndex++){
    const remaining=Math.ceil(deadline-performance.now());
    if(remaining<=0)throw incomplete();
    const page=await timeCodexRestart('native_loaded_threads',()=>rpc.request('thread/loaded/list',{limit:100,...(cursor?{cursor}:{})},{timeout:remaining}));
    if(!Array.isArray(page?.data))throw incomplete();
    for(const value of page.data){const threadId=typeof value==='string'?value:value?.id;if(typeof threadId!=='string'||!threadId)throw incomplete();loaded.add(threadId);}
    if(page.nextCursor==null)return loaded;
    if(typeof page.nextCursor!=='string'||!page.nextCursor||cursors.has(page.nextCursor))throw incomplete();
    cursor=page.nextCursor;cursors.add(cursor!);
  }
  throw incomplete();
}


export function confirmCodexThreadAbsent(rpc:RpcClient,id:string):void{
  if(!rpc.closed)(rpc as RpcClient&{confirmThreadAbsent?:(id:string)=>void}).confirmThreadAbsent?.(id);
}

export async function codexThreadLoaded(rpc:RpcClient,id:string,deadline?:number):Promise<boolean>{
  if((await loadedCodexThreads(rpc,deadline)).has(id))return true;
  confirmCodexThreadAbsent(rpc,id);return false;
}

interface RuntimeScopeOptions {
  inspectOnly?:boolean;
  probe?:(id:string,thread:CodexThread)=>Promise<void>;
  observed?:(ids:ReadonlySet<string>)=>void;
  readinessDeadline?:number;
  deliveryChildren?:readonly string[];
}


export async function assertCodexRuntimeScope(rpc:RpcClient,id:string,options:RuntimeScopeOptions={}):Promise<CodexThread[]>{
  const deadline=options.readinessDeadline,loaded=await loadedCodexThreads(rpc,deadline);if(!loaded.delete(id))confirmCodexThreadAbsent(rpc,id);
  options.observed?.(loaded);

  const deliveryChildren=new Set(options.deliveryChildren),targets=new Set([...loaded,...deliveryChildren]),verifiedChildren:CodexThread[]=[];
  const catalog={ancestorThreadId:id,deadline};
  const threads=await timeCodexRestart('native_thread_catalog',()=>catalogCodexThreads(rpc,targets,catalog));
  const incomplete=()=>new BridgeError('restart_verification_failed','没能确认 Codex 子任务的身份或状态，未执行重启。');
  const read=async(threadId:string)=>{
    let thread=threads.get(threadId);
    if(!thread){
      thread=(await catalogCodexThreads(rpc,new Set([threadId]),catalog)).get(threadId);
      if(!thread||thread.id!==threadId)throw incomplete();
      threads.set(threadId,thread);
    }
    return thread;
  };
  for(const threadId of targets){
    let metadata:CodexThread|undefined;
    try{
      metadata=await read(threadId);
      const seen=new Set<string>();let current=metadata,verified=false;
      for(let depth=0;depth<64;depth++){
        if(seen.has(current.id))throw incomplete();seen.add(current.id);
        if(!codexSubagent(current))throw new BridgeError('shared_runtime','这个后台还运行着另一个 Codex 会话，未执行重启。');
        const parent=codexParent(current);if(!parent)throw incomplete();
        if(parent===id){verified=true;break;}current=await read(parent);
      }
      if(!verified)throw incomplete();
      assertCodexWorkIdle(metadata,true,true);
      const delivery=deliveryChildren.has(threadId);
      let present=loaded.has(threadId);
      if(options.inspectOnly&&!delivery)continue;
      if(present&&!options.probe){
        if(await codexThreadLoaded(rpc,threadId,deadline))throw new BridgeError('subagent_active','Codex 子代理尚未卸载，暂不能核验其后台工作已结束；稍后再试。');
        if(!delivery)continue;
        present=false;
      }
      let latest:NonNullable<CodexThread['turns']>[number]|undefined;
      if(!metadata.ephemeral){
        const page=await timeCodexRestart('native_turn_summary',()=>rpc.request('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'summary'},{timeout:codexEvidenceTimeout(deadline,3000)}));
        if(!Array.isArray(page?.data)||deadline!==undefined&&!codexTurnSummaryPage(page))throw incomplete();
        latest=page.data[0];
        if(latest?.status==='inProgress')throw new CodexNativeWorkError('subagent_active','Codex 子代理的轮次尚未结束，未执行重启。',{...scopeFor(threadId,metadata),kind:'active'});
      }
      if(present)await options.probe!(threadId,metadata);
      const snapshot={...metadata,turns:latest?[latest]:[]};
      if(latest||delivery)await timeCodexRestart('terminal_proof_child',()=>durable(snapshot,deadline));

      if(delivery&&!present&&await codexThreadLoaded(rpc,threadId,deadline))
        throw new CodexNativeWorkError('subagent_active','子代理在投递核验期间重新加载，未执行重启。',{...scopeFor(threadId,metadata),kind:'active'});
      if(delivery)verifiedChildren.push(snapshot);
    }catch(error){throw unverified(error,scopeFor(threadId,metadata));}
  }
  return verifiedChildren;
}

function currentChildControls(home:string,runtime:ManagedRuntime):RuntimeRecord{
  const record=runtimeFor(home,{id:runtime.id,endpoint:runtime.endpoint});
  if(record){
    const current=record.value;
    if(current.kind===runtime.kind&&current.state!=='failed'&&current.owner===runtime.owner&&current.peerId===runtime.peerId&&current.pid&&current.procStart
      &&current.pid===runtime.pid&&current.procStart===runtime.procStart)return record;
  }
  throw new BridgeError('runtime_changed','核验子代理时原生进程代次或归属已改变。');
}


export function forgetAbsentChildControls(home:string,runtime:ManagedRuntime,present:(id:string)=>boolean):void{
  const record=currentChildControls(home,runtime),current=record.value,checks=current.childControlChecks;
  if(!checks||checks.pid!==current.pid||checks.procStart!==current.procStart)return;
  const pending=Object.fromEntries(Object.entries(checks.pending).filter(([id])=>present(id)));
  if(Object.keys(pending).length===Object.keys(checks.pending).length)return;
  if(Object.keys(pending).length)checks.pending=pending;else delete current.childControlChecks;
  writeExistingRuntime(record);
}


export async function probeCodexChildWork(home:string,runtime:ManagedRuntime,id:string,loaded:()=>Promise<boolean>,
  read:(method:CodexChildWorkMethod,beforeSend:()=>void)=>Promise<CodexChildWorkPage>,guard:()=>void,thread?:CodexThread):Promise<void>{
  const scope=scopeFor(id,thread);
  const hold=()=>new CodexNativeWorkError('subagent_control_unverified','此子代理的原生工作核验未确认。已保留原会话；等它实际卸载后再重试。',{...scope,kind:'unverified'});
  for(const method of ['thread/queue/list','thread/backgroundTerminals/list'] as const){
    if(!await loaded()){
      forgetAbsentChildControls(home,runtime,value=>value!==id);return;
    }
    const token=randomUUID();let sent=false,confirmed=false;
    try{
      const result=await read(method,()=>{
        guard();
        const record=currentChildControls(home,runtime),current=record.value,saved=current.childControlChecks;
        const pending=saved&&saved.pid===current.pid&&saved.procStart===current.procStart?saved.pending:{};
        if(Object.hasOwn(pending,id))throw hold();
        current.childControlChecks={pid:current.pid!,procStart:current.procStart!,pending:{...pending,[id]:token}};
        writeExistingRuntime(record);sent=true;
      });
      if(!knownWorkPage(result))throw hold();
      confirmed=true;
      pendingWork(method,result,scope,true);
    }catch(error){

      if(!sent||confirmed)throw error;
      throw hold();
    }finally{
      if(sent&&confirmed){
        const {value:current}=currentChildControls(home,runtime);
        if(current.childControlChecks?.pending[id]===token)forgetAbsentChildControls(home,current,value=>value!==id);
      }
    }
  }
}

export async function assertNoPendingCodexWork(rpc:RpcClient,id:string,options:{allowUnloaded?:boolean;deadline?:number}={}):Promise<void>{
  const scope=scopeFor(id),unloaded=Symbol(),deadline=options.deadline;
  const requestOptions=()=>deadline===undefined?undefined:{timeout:codexEvidenceTimeout(deadline,5000)};
  try{
    const [queue,terminals]=await Promise.all([
      timeCodexRestart('native_queue',()=>rpc.request<CodexChildWorkPage>('thread/queue/list',{threadId:id,limit:1},requestOptions())),
      timeCodexRestart('native_terminals',()=>rpc.request<CodexChildWorkPage>('thread/backgroundTerminals/list',{threadId:id,limit:1},requestOptions())).catch((error):typeof unloaded=>{
        if(options.allowUnloaded&&error instanceof BridgeError&&error.message==='thread not found: '+id)return unloaded;
        throw error;
      }),
    ]);
    if(!knownWorkPage(queue)||terminals!==unloaded&&!knownWorkPage(terminals))throw new BridgeError('native_work_unverified','原生队列或后台终端列表无法核验，未停止运行时。');
    pendingWork('thread/queue/list',queue,scope,false);
    if(terminals!==unloaded)pendingWork('thread/backgroundTerminals/list',terminals,scope,false);
    if(terminals===unloaded){

      const {thread}=await rpc.request('thread/read',{threadId:id,includeTurns:false},requestOptions());
      if(thread?.id!==id||thread.status?.type!=='notLoaded'||thread.status.activeFlags?.length)throw new BridgeError('session_busy','线程已重新加载或状态无法核验，未停止运行时。');
      if(await codexThreadLoaded(rpc,id,deadline))throw new BridgeError('session_busy','Codex 会话在核对期间又被加载了，这次没有停止它。');
    }
  }catch(error){throw unverified(error,scope);}
}

async function assertRootWork(rpc:RpcClient,id:string,deadline?:number):Promise<CodexThread>{
  const thread=await readCodexThread(rpc,id,{deadline,requireSummary:deadline!==undefined});
  assertCodexWorkIdle(thread,true);
  await assertNoPendingCodexWork(rpc,id,{allowUnloaded:thread.status?.type==='notLoaded',deadline});
  return thread;
}


export async function assertCodexFamilyWork(rpc:RpcClient,id:string,options:CodexFamilyWorkOptions):Promise<CodexThread>{
  const {home,runtime,childControl,guard}=options,deadline=performance.now()+(options.timeout??10000);
  const checkPhase=()=>{guard();codexEvidenceTimeout(deadline,5000);};
  try{
    checkPhase();currentChildControls(home,runtime);
    const thread=await assertRootWork(rpc,id,deadline);
    await assertCodexRuntimeScope(rpc,id,{readinessDeadline:deadline,
      observed:loaded=>{checkPhase();forgetAbsentChildControls(home,runtime,threadId=>loaded.has(threadId));},
      probe:(threadId,metadata)=>probeCodexChildWork(home,runtime,threadId,()=>codexThreadLoaded(rpc,threadId,deadline),
        (method,beforeSend)=>{
          const timeout=1500;

          if(codexEvidenceTimeout(deadline,timeout)<timeout)throw new BridgeError('timeout','向 Codex 核对状态超时了。');
          return childControl(rpc,method,threadId,beforeSend,timeout);
        },checkPhase,metadata)});
    checkPhase();currentChildControls(home,runtime);
    return thread;
  }catch(error){throw unverified(error,scopeFor(id));}
}


export async function codexHookRestartReadiness(rpc:RpcClient,id:string,options?:CodexFamilyWorkOptions):Promise<CodexHookRestartReadiness>{
  try{
    const thread=await (options?assertCodexFamilyWork(rpc,id,options):assertRootWork(rpc,id));
    let history:string|undefined;
    if(thread.path){const info=statSync(thread.path,{bigint:true,throwIfNoEntry:false});if(info)history=`${info.dev}:${info.ino}:${info.birthtimeNs}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;}
    const last=thread.turns?.at(-1);return{ready:true,progress:[thread.status?.type,thread.status?.activeFlags,last?.id,last?.status,history]};
  }catch(error){
    if(!options&&(!(error instanceof BridgeError)||!['session_busy','delivery_unsettled','native_work_unverified'].includes(error.code)))throw error;
    const blocker=parseCodexNativeWorkBlocker((error as {nativeWorkBlocker?:unknown}|null)?.nativeWorkBlocker)??{kind:'unverified',threadId:id};
    if(options&&blocker.kind==='unverified')return{ready:false,blocker,error:describeError(error),...(error instanceof BridgeError?{code:error.code}:{})};
    return{ready:false,blocker};
  }
}

const missingDurableHistory=()=>new BridgeError('history_not_persisted','目标没有可核验的完整持久历史，未执行重启。');

export async function durable(thread:CodexThread,deadline?:number):Promise<void>{
  const last=thread.turns?.at(-1);
  if(!last||!['completed','failed','interrupted'].includes(last.status)||!thread.path)throw missingDurableHistory();
  const file=thread.path,sessionId=thread.id,turnId=last.id;

  const expires=deadline===undefined?Infinity:performance.now()+codexEvidenceTimeout(deadline,10000);
  const first=await readDurableProof(file,sessionId,turnId,expires);if(!first)return;

  const until=Math.min(expires,performance.now()+250);if(performance.now()>=until)throw first;
  let failure=first;
  try{
    const error=await settleFileRead(async()=>{
      const value=await readDurableProof(file,sessionId,turnId,until);if(value)failure=value;return value;
    },error=>error!==undefined,until);
    if(error)throw error;
  }catch(error){

    if(error instanceof BridgeError&&error.code==='timeout'&&until<expires&&performance.now()<expires)throw failure;
    throw error;
  }
}


async function readDurableProof(file:string,sessionId:string,turnId:string,expires:number):Promise<BridgeError|undefined>{
  const fd=await open(file,'r').catch(()=>undefined);if(!fd)throw missingDurableHistory();
  try{
    const read=rolloutReads(fd),stat=await fd.stat({bigint:true}),size=Number(stat.size);
    if(!stat.isFile()||!Number.isSafeInteger(size))throw missingDurableHistory();
    const checkTime=()=>{if(performance.now()>=expires)throw new BridgeError('timeout','读取 Codex 已保存的会话记录超时，这次没有重启。');};
    const observation=await observeRolloutHeader(read,size,sessionId,expires),{header}=observation;
    checkTime();if(!header){if(observation.pending)return missingDurableHistory();throw missingDurableHistory();}
    if((await read(size-1,1))[0]!==10)return missingDurableHistory();
    let found=false;
    const scan=(start:number,tail=false)=>scanRollout(read,new RolloutFrames(start,undefined,tail),size,frame=>{
      if(frame.kind!=='line'||tail&&!frame.bytes.includes(turnId))return;
      const record=parseCodexRolloutRecord(frame.bytes);
      if(record?.type==='event_msg'&&['task_complete','turn_complete','turn_aborted'].includes(record.payload?.type)&&record.payload.turn_id===turnId){found=true;return false;}
    },expires);

    const tailStart=Math.max(header.end,size-16*1024*1024);
    if(tailStart>header.end){
      try{await scan(tailStart,true);}catch(error){

        if(!(error instanceof BridgeError)||error.code!=='history_invalid_utf8')throw error;
      }
      checkTime();
    }
    if(!found)await scan(header.end);
    checkTime();currentRollout(file,stat);
    if(found)return;
  }catch(error){
    if(error instanceof BridgeError&&error.code==='history_changed')return error;
    throw error;
  }finally{await fd.close();}
  return new BridgeError('history_not_persisted','末轮结束记录尚未落盘，未执行重启；请稍后重试。');
}
