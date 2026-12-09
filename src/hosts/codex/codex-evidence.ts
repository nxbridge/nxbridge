import type { RpcClient } from '../../ipc/rpc.js';
import {BridgeError} from '../../shared/errors.js';
import type { CodexThread } from './adapter.js';
import { codexThreadUnmaterialized } from './codex-thread-state.js';
import { timeCodexRestart } from './codex-restart-timing.js';

const capabilities=new WeakMap<RpcClient,Set<string>>();
const threadCapabilities=new WeakMap<RpcClient,Set<string>>();
const pending=new WeakMap<RpcClient,Map<string,Promise<CodexThread>>>();
const observedThreads=new WeakMap<RpcClient,Map<string,CodexThread>>();
const unsupported=(error:unknown)=>/method not found|unknown (?:method|variant)|not supported|unsupported|unrecognized.*method/i.test(String((error as Error)?.message??error))||String((error as {code?:unknown})?.code)==='-32601';
const unavailable=(rpc:RpcClient,method:string,threadId:string)=>capabilities.get(rpc)?.has(method)||threadCapabilities.get(rpc)?.has(method+'|'+threadId);
export function codexEvidenceTimeout(deadline:number|undefined,maximum:number):number{
  const remaining=deadline===undefined?maximum:Math.ceil(deadline-performance.now());
  if(remaining<=0)throw new BridgeError('timeout','向 Codex 核对状态超时了。');
  return Math.min(maximum,remaining);
}


export function codexTurnSummaryPage(page:unknown):page is {data:{id:string;status:string}[]}{
  const data=(page as {data?:unknown}|null)?.data;
  return Array.isArray(data)&&data.every(turn=>typeof turn?.id==='string'&&!!turn.id&&['completed','failed','interrupted','inProgress'].includes(turn.status));
}
function rememberUnsupported(rpc:RpcClient,method:string,threadId:string,error:unknown):void{
  const global=String((error as {code?:unknown}).code)==='-32601'||/method not found|unknown method/i.test(String((error as Error).message)),map=global?capabilities:threadCapabilities;
  let values=map.get(rpc);if(!values){values=new Set();map.set(rpc,values);}values.add(global?method:method+'|'+threadId);
}


export async function catalogCodexThreads(rpc:RpcClient,ids:ReadonlySet<string>,options:{independent?:boolean;ancestorThreadId?:string;onComplete?:()=>void;deadline?:number}={}):Promise<Map<string,CodexThread>>{
  const threads=new Map<string,CodexThread>(),deadline=Math.min(performance.now()+5000,options.deadline??Infinity);
  if(!ids.size)return threads;
  let pages=0;


  const scopes=options.ancestorThreadId&&!(ids.size===1&&ids.has(options.ancestorThreadId))?[options.ancestorThreadId,undefined]:[undefined];
  for(const ancestorThreadId of scopes){
    if(threads.size===ids.size)break;
    let cursor:string|undefined;
    const cursors=new Set<string>();
    while(pages++<10){
      const timeout=Math.ceil(deadline-performance.now());if(timeout<=0)break;

      const page=await rpc.request('thread/list',{limit:100,modelProviders:[],sourceKinds:['cli','vscode','exec','appServer','subAgent','subAgentReview','subAgentCompact','subAgentThreadSpawn','subAgentOther','unknown'],useStateDbOnly:true,...(ancestorThreadId?{ancestorThreadId}:{}),...(cursor?{cursor}:{})},{timeout});
      if(!Array.isArray(page.data))break;
      for(const thread of page.data)if(typeof thread?.id==='string'&&ids.has(thread.id)&&typeof thread.cwd==='string')threads.set(thread.id,thread);
      if(page.nextCursor==null){if(!ancestorThreadId)options.onComplete?.();break;}
      if(threads.size===ids.size)break;
      if(typeof page.nextCursor!=='string'||!page.nextCursor||cursors.has(page.nextCursor))break;
      cursor=page.nextCursor;cursors.add(cursor!);
    }
  }

  for(const id of ids)if(!options.independent&&!threads.has(id)){
    const observed=observedThreads.get(rpc)?.get(id);
    if(observed)threads.set(id,{...observed,status:undefined});
  }
  return threads;
}

export function observeCodexThreadIdentity(rpc:RpcClient,thread:CodexThread):void{
  let observed=observedThreads.get(rpc);if(!observed){observed=new Map();observedThreads.set(rpc,observed);}
  observed.set(thread.id,thread);
  if(observed.size>256)observed.delete(observed.keys().next().value!);
}

interface ThreadReadOptions {turnId?:string;turnIds?:readonly string[];timeout?:number;progress?:boolean;deadline?:number;requireSummary?:boolean}


export function readCodexThread(rpc:RpcClient,threadId:string,options:ThreadReadOptions={}):Promise<CodexThread>{
  const timeout=()=>codexEvidenceTimeout(options.deadline,options.timeout??5000);
  const noSummary=()=>new BridgeError('native_work_unverified','读不到 Codex 会话最近一轮的状态。');
  const targets=[...new Set(options.turnIds??(options.turnId?[options.turnId]:[]))].sort();
  const read=async()=>{
    const {thread}=await timeCodexRestart('native_thread_read',()=>rpc.request('thread/read',{threadId,includeTurns:false},{timeout:timeout()}));
    if(thread?.id!==threadId)throw new BridgeError('session_changed','原生证据返回了不同的线程。');
    if(unavailable(rpc,'thread/turns/list',threadId)){
      if(options.requireSummary)throw noSummary();
      return{...thread,turns:[],...(options.progress?{progressEvidence:false}:{})};
    }
    try{
      const deadline=performance.now()+timeout(),remaining=new Set(targets),cursors=new Set<string>(),turns:any[]=[],seen=new Set<string>();
      let cursor:string|undefined;
      for(let index=0;index<(targets.length?4:1);index++){
        if(index&&performance.now()>=deadline)break;
        const page=await timeCodexRestart('native_turn_summary',()=>rpc.request('thread/turns/list',{threadId,limit:targets.length?16:1,sortDirection:'desc',itemsView:'summary',...(cursor?{cursor}:{})},{timeout:codexEvidenceTimeout(deadline,5000)}));
        if(options.requireSummary&&!codexTurnSummaryPage(page))throw noSummary();
        if(!Array.isArray(page?.data)){if(page?.data!=null)throw noSummary();break;}
        for(const turn of page.data){
          if(!turn||typeof turn!=='object')throw noSummary();
          if(typeof turn.id==='string'&&turn.id){
            if(seen.has(turn.id))continue;
            seen.add(turn.id);remaining.delete(turn.id);
          }
          turns.push(turn);
        }
        cursor=page.nextCursor;
        if(!remaining.size||typeof cursor!=='string'||!cursor||cursors.has(cursor))break;
        cursors.add(cursor);
      }

      const value={...thread,turns:turns.reverse()};

      if(value.turns.at(-1)?.status==='inProgress')value.progressEvidence=false;
      return options.progress?await readProgress(rpc,value,codexEvidenceTimeout(options.deadline,options.timeout??3000)):value;
    }catch(error){
      if(codexThreadUnmaterialized(error as {code?:unknown;message?:string},threadId))return{...thread,turns:[],...(options.progress&&thread.status?.type==='active'?{progressEvidence:false}:{})};
      if(!unsupported(error))throw error;rememberUnsupported(rpc,'thread/turns/list',threadId,error);
      if(options.requireSummary)throw noSummary();
      return{...thread,turns:[],...(options.progress?{progressEvidence:false}:{})};
    }
  };

  if(options.deadline!==undefined||options.requireSummary)return read();
  let reads=pending.get(rpc);if(!reads){reads=new Map();pending.set(rpc,reads);}
  const key=JSON.stringify([threadId,targets,!!options.progress]),active=reads.get(key);if(active)return active;
  const work=read().finally(()=>reads!.delete(key));reads.set(key,work);return work;
}


async function readProgress(rpc:RpcClient,thread:CodexThread,timeout=3000):Promise<CodexThread>{
  const turn=thread.turns?.at(-1);if(!turn?.id)return{...thread,progressEvidence:thread.status?.type!=='active'};
  if(turn.status!=='inProgress')return thread;
  if(unavailable(rpc,'thread/items/list',thread.id))return{...thread,progressEvidence:false};
  try{
    const page=await rpc.request<ItemPage>('thread/items/list',{threadId:thread.id,turnId:turn.id,limit:1,sortDirection:'desc'},{timeout});
    if(!Array.isArray(page.data))return{...thread,progressEvidence:false};
    const entry=page.data[0],item=entry?.item??entry;
    if(entry&&(entry.turnId&&entry.turnId!==turn.id||typeof item?.id!=='string'))return{...thread,progressEvidence:false};
    return{...thread,progressEvidence:true,turns:[...thread.turns!.slice(0,-1),{...turn,items:item?[item]:[]}]};
  }catch(error){if(!unsupported(error))throw error;rememberUnsupported(rpc,'thread/items/list',thread.id,error);return{...thread,progressEvidence:false};}
}

interface ItemPage {data:any[];nextCursor?:string|null}
interface ItemFrontier {seen:Set<string>}
export interface ItemEvidence {items:any[];complete:boolean;reason?:string}
const frontiers=new WeakMap<RpcClient,Map<string,ItemFrontier>>();


export async function readCodexItems(rpc:RpcClient,threadId:string,turnId?:string):Promise<ItemEvidence>{
  if(unavailable(rpc,'thread/items/list',threadId))return{items:[],complete:false,reason:'原生宿主不支持此线程的有界条目读取'};
  let values=frontiers.get(rpc);if(!values){values=new Map();frontiers.set(rpc,values);}
  const key=threadId+'|'+(turnId??''),previous=values.get(key);
  const result:any[]=[],seen=new Set<string>();let cursor:string|undefined,complete=false;
  try{
    for(let pageIndex=0;pageIndex<2;pageIndex++){
      const page=await rpc.request<ItemPage>('thread/items/list',{threadId,...(turnId?{turnId}:{}),limit:16,sortDirection:'desc',...(cursor?{cursor}:{})},{timeout:3000});
      let caughtUp=false;for(const entry of page.data??[]){const id=entry?.item?.id??entry?.id;if(typeof id==='string'){if(previous?.seen.has(id)){caughtUp=true;break;}if(!seen.has(id)){result.push(entry);seen.add(id);}}}
      if(caughtUp){complete=true;break;}
      cursor=page.nextCursor??undefined;if(!cursor){complete=true;break;}
    }

    if((complete||!previous)&&seen.size)values.set(key,{seen});
    while(values.size>32)values.delete(values.keys().next().value!);
    return{items:result,complete,...(!complete?{reason:'新近条目超出本轮分页预算，缺席结果未知'}:{})};
  }catch(error){if(unsupported(error)){rememberUnsupported(rpc,'thread/items/list',threadId,error);return{items:[],complete:false,reason:'原生宿主不支持有界条目读取'};}throw error;}
}
