import { call, isCurrentContext, isOff } from './mod-control.js';
import { recoveryInput, recoveryMessages } from './recovery.js';
import { compactMemberRules } from './member-rule-adoption.js';



const journals=new WeakMap(),PREFIX='native-compact:',lastKey=epoch=>'native-marker:'+epoch;
const sameBinding=(a,b)=>a?.key===b?.key&&a?.epoch===b?.epoch;
function journal(context){
  let state=journals.get(context);
  if(!state){state={pending:new Map()};journals.set(context,state);}
  return state;
}
export function observeCompact(context,value){
  const state=journal(context);
  if(value?.compactProtocol===1)state.supported=true;
  else if(value&&context.binding&&state.supported===undefined)state.supported=false;
}
function remember(state,marker){
  if(marker&&(!state.last||marker.at>state.last.at))state.last=marker;
}
async function loadReceipts($,context,state){
  const epoch=context.binding?.epoch;
  if(!epoch||state.epoch===epoch)return;
  const latest=await $.store.get(lastKey(epoch));
  if(latest?.sessionId===context.sessionId)remember(state,latest.compaction);
  for(const name of await $.store.keys()){
    if(!name.startsWith(PREFIX))continue;
    const item=await $.store.get(name);
    if(item?.sessionId===context.sessionId&&sameBinding(item.binding,context.binding)&&!state.pending.has(item.id)){
      remember(state,item.compaction);
      state.pending.set(item.id,item);
    }
  }
  state.epoch=epoch;
}
async function restore($,context,state){
  if(!state.loading)state.loading=loadReceipts($,context,state).catch(()=>{}).finally(()=>{state.loading=undefined;});
  await state.loading;
}
export async function compactMarker($,context){
  const state=journal(context);
  if(state.supported!==false&&context.binding?.epoch!==state.epoch)await restore($,context,state);
  return state.last;
}
async function submit($,context,state,item){
  if(state.sending?.has(item.id))return;
  state.sending??=new Set();
  state.sending.add(item.id);
  try{
    const original={sessionId:item.sessionId,cwd:context.cwd,inbox:context.inbox,binding:item.binding};
    const response=await call($,'compact',{context:original,phase:'finish',compact_id:item.id,...(item.compaction?{compaction:item.compaction}:{})});
    if(response?.recorded!==true)return;
    state.pending.delete(item.id);
    try{await $.store.delete(PREFIX+item.id);}catch{}
  }catch{                                }
  finally{state.sending.delete(item.id);}
}
async function flush($,context,state){
  const items=[...state.pending.values()].sort((a,b)=>(a.compaction?.at??0)-(b.compaction?.at??0));
  for(const item of items){
    await submit($,context,state,item);
    if(state.pending.has(item.id))break;
  }
}
export async function syncCompact($,context,status){
  observeCompact(context,status);
  const state=journal(context);
  if(state.supported!==true)return;
  await restore($,context,state);
  const id=status?.integrationCompact?.compactId;

  if(id&&!state.pending.has(id)&&state.active?.id!==id)try{
    const item=await $.store.get(PREFIX+id);
    if(item?.id===id)state.pending.set(id,item);
  }catch{}
  if(state.pending.size)await flush($,context,state);
}
async function finish($,context,state,work){
  const item={id:work.id,sessionId:context.sessionId,binding:work.binding??context.binding,compaction:work.compaction};
  if(work.compaction)remember(state,work.compaction);
  if(!work.requested)return;
  try{
    await $.store.set(PREFIX+item.id,item);
    if(item.compaction&&item.binding)await $.store.set(lastKey(item.binding.epoch),{sessionId:item.sessionId,compaction:item.compaction});
  }catch{                                 }
  state.pending.set(item.id,item);

  await submit($,context,state,item);
}




const unavailable=error=>['broker_unavailable','unreachable'].includes(error?.code);
const unsupported=error=>['unknown_method','unknown_mod_operation'].includes(error?.code);
async function enter($,context,state,work,valid,next){
  if(state.supported===false)return true;
  let busy=false;
  for(const wait of [0,200,500,1000,2000]){
    if(wait){
      if(next.budget?.remainingMs<wait+4000)break;
      try{await $.clock.sleep(wait,{signal:next.signal});}catch{return false;}
    }
    if(!valid()||await $.session.id()!==context.sessionId||!valid())return false;
    if(isOff()){work.disabled=true;return true;}
    let reply;
    try{
      reply=await call($,'compact',{context,phase:'enter',compact_id:work.id});
    }catch(error){

      if(error?.code==='uninstalled'||isOff()){work.disabled=true;return true;}
      if(unsupported(error)){state.supported=false;return true;}
      work.requested=true;
      if(!busy&&unavailable(error))return true;
      if(error?.code==='stale_context')return false;
      continue;
    }
    if(reply?.disabled){work.disabled=true;return true;}
    if(reply?.granted===undefined&&state.supported!==true)return true;
    work.requested=true;
    if(reply?.granted===true){state.supported=true;return true;}
    busy=true;
  }
  return false;
}
const deferred=()=>({skip:'nxbridge 暂时无法确认当前会话可以安全压缩。请稍后用 /compact 重试。'});
export async function compactSession($,e,next,context,autoTurn){
  if(e.agentId||!context||isOff())return next(e);
  if(e.trigger==='precompute')return next(recoveryInput(e));
  const state=journal(context);
  if(state.active)return deferred();
  const id=globalThis.crypto?.randomUUID?.()??Date.now()+'-'+Math.random().toString(16).slice(2);
  const work=state.active={id,binding:context.binding};

  const valid=()=>{
    work.binding??=context.binding;
    return !next.signal?.aborted&&isCurrentContext(context)&&sameBinding(work.binding,context.binding);
  };
  try{
    if(state.supported!==false)await restore($,context,state);
    if(state.pending.size)await flush($,context,state);
    if(!await enter($,context,state,work,valid,next)||!valid())return deferred();
    const original=await next(work.disabled||isOff()?e:recoveryInput(e));
    if(original?.skip||!Array.isArray(original?.messages)||!valid()||await $.session.id()!==context.sessionId)return original;
    const result=work.disabled||isOff()?original:await recoveryMessages($,context,original);
    if(await $.session.id()!==context.sessionId||!valid())return original;
    const changed=await compactMemberRules($,context,autoTurn,valid);
    if(!valid())return original;

    work.compaction={id,at:Math.max(Date.now(),(state.last?.at??-1)+1)};
    if(changed&&!work.disabled&&!isOff())try{await call($,'register',{context});}catch{}
    if(!valid()){work.compaction=undefined;return original;}
    return result;
  }finally{
    try{await finish($,context,state,work);}finally{state.active=undefined;}
  }
}
