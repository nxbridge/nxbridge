import { call, captureContext, isCurrentContext, isOff, ownedProfileContext, read } from './mod-control.js';



const SPEC={name:'reload_plugins',isDeferred:true,description:"this window only: schedule plugin reload for a clean turn end. use once when nxbridge says THIS window's Claude Mod is stale; check next status",inputSchema:{type:'object',properties:{},additionalProperties:false}};
let tool;
const states=new WeakMap();
function reloadState(context){
  let state=states.get(context);
  if(!state){state={};states.set(context,state);}
  return state;
}
const UNKNOWN_LIMIT=3;
const terminal=value=>['executed','unavailable','unconfirmed_limit'].includes(value?.kind);
const remote=text=>text==="/reload-plugins isn't available over a remote connection in this session."||text==='/reload-plugins runs in the attached session';

async function runReload($,force){
  let kind,text;
  try{
    const result=await $.command.run({command:'reload-plugins',...(force?{args:'--force'}:{})});
    text=typeof result?.text==='string'?result.text.trim():'';
    if(text.startsWith('Reloaded: ')||text==='Reloaded on remote.'||text.startsWith('Reloaded on remote: '))kind='executed';
    else if(remote(text)||text==="/reload-plugins isn't available in this session.")kind='unavailable';
    else if(!force&&text.startsWith('This reload ')&&text.endsWith('Run /reload-plugins --force to apply.'))kind='force_required';
    else if(/^Skipped (?:the scheduled )?\/reload-plugins\b/.test(text))kind='deferred';
  }catch(error){
    text=String(error?.message??error).trim();
    if(remote(text)||text==='no command named /reload-plugins in this session')kind='unavailable';
    else if(/would wait on the turn this hook is holding|the session was stopped and nobody has sent input since|the command was removed from the queue before it ran|the command left the queue as text for the model; it did not run|the turn was interrupted before the command ran|the command did not go through command\.run/.test(text))kind='deferred';
  }
  const detail=text?.split(/\r?\n/,1)[0].slice(0,160);
  return{kind:kind??'unknown',...(detail?{text:detail}:{})};
}
export function reloadUnapplied(context,status){
  const outcome=status?.integrationReloadOutcome;
  return context&&(terminal(outcome)?outcome:states.get(context)?.outcome??outcome);
}
export function reloadUnappliedText(value,context){
  const {kind,text}=value,detail=text?'（Claude 返回：'+text+'）':'';
  const restart=ownedProfileContext(context)&&!value.legacy?'nxbridge 会在安全空闲时按原会话重新启动这个后台 Claude。':undefined;
  if(kind==='unavailable')return 'Claude 不允许在这个'+(remote(text)?'远程会话':'会话')+'里重载插件'+detail+'。'+(restart??
    '新版插件会在这个会话下次启动时加载；如需马上生效，请重开这个会话。');
  if(kind==='executed')return 'Claude 已重载插件'+detail+'，但本窗口仍未加载新版插件。请运行 nxbridge doctor，它会列出原因和处理办法。';
  if(kind==='unknown')return 'Claude 插件重载结果未确认'+detail+'；会在下一轮安全结束后自动重试。';
  if(kind==='unconfirmed_limit')return (value.legacy?'Claude 插件重载结果仍未确认':'已连续 3 次无法确认插件重载结果')+detail+'。'+(restart??
    '请重开这个 Claude 会话（退出后用 claude --resume 继续），新版插件会随之加载；原因可用 nxbridge doctor 查看。');
}
export async function reloadStart($){tool=(await $.tool.register(SPEC)).tool;}

function versionNeeded(status){
  const self=status?.self?.id;
  if(typeof self==='string'&&Array.isArray(status.integrationIssues))
    return status.integrationIssues.some(issue=>issue?.code==='mod_stale'&&issue.peerId===self);
}
async function reloadStatus($){try{return await read($,'status');}catch{}}
const detailOf=value=>value.text?' (Claude said: '+value.text+')':'';
function blockedText(value){
  if(value.model_message)return 'not scheduled: '+value.model_message;
  if(value.kind==='unavailable')return "not scheduled: Claude can't reload plugins in this "+(remote(value.text)?'remote ':'')+'session'+detailOf(value)+
    '; the new plugin loads when this session next starts. Tell the user: restart this session to apply it now.';
  if(value.kind==='unconfirmed_limit')return 'not scheduled: Claude plugin reload remains unconfirmed after three attempts'+detailOf(value)+
    '. Tell the user: exit and run claude --resume to reopen the session and load the new plugin. nxbridge doctor can show the reason.';
  return 'not scheduled: Claude ran the reload'+detailOf(value)+', but this window still has the old plugin. Ask the user to run nxbridge doctor to see the cause and recovery steps.';
}
export async function reloadCall($,e,next,cause){
  if(!tool||e.tool!==tool)return next(e);
  if(e.agentId)return{deny:'nxbridge reload_plugins: root session only'};

  if(cause()==='host_update')return{result:"not scheduled: Claude app was updated while this window ran; reload can't fix; tell user to reopen this window (/resume keeps session)"};
  const context=await captureContext($),state=reloadState(context);
  const waiting='already scheduled: waiting for a clean turn end or the Claude command result. Check the next status.';
  if(state.manual||state.inFlight)return{result:waiting};
  const status=await reloadStatus($),need=versionNeeded(status);
  if(await captureContext($)!==context||isOff())return{result:'not scheduled: the original window context is no longer active for nxbridge'};
  if(need===false)return{result:'not needed: this window\'s nxbridge Mod is current'};
  if(need===undefined)return{result:'not scheduled: could not verify this window\'s Claude Mod version. Check the next nxbridge status.'};
  const outcome=reloadUnapplied(context,status);
  if(terminal(outcome))return{result:blockedText(outcome)};
  if(status?.integrationAction?.outcomes===true&&state.action)return{result:waiting};
  state.manual=true;
  return{result:'scheduled: will reload at a clean turn end with no background work. Check the next status.'};
}
function report($,context,action,update){
  return call($,'reload-attempt',{context,attempt_id:action.attemptId,target_revision:action.targetRevision,update});
}

export async function serviceReload($,context,idle,cause,status){
  const state=reloadState(context);
  if(status){
    const action=status.integrationAction;
    state.action=action?.kind==='reload_plugins'&&action.outcomes===true?action:undefined;
    if(state.action&&state.action.attemptId!==state.attemptId){
      state.attemptId=state.action.attemptId;
      state.accepted=false;state.outcome=undefined;state.force=false;state.unknowns=0;
    }
    if(status.integrationReloadOutcome&&!state.outcome)state.outcome=status.integrationReloadOutcome;
    if(versionNeeded(status)===false){state.manual=false;state.outcome=undefined;state.force=false;state.unknowns=0;}
  }
  const action=state.action,attemptId=state.attemptId,completedAt=idle?.completedAt;
  if(state.inFlight||isOff()||cause()==='host_update'||!action&&!state.manual&&!state.result)return;
  state.inFlight=true;
  try{
    if(state.result){
      const {action,update}=state.result;
      try{await report($,context,action,update);}
      catch(error){if(error?.code!=='reload_attempt_stale')return;}
      state.result=undefined;
    }
    if(terminal(state.outcome))return;
    if(!idle?.current()||completedAt<=(state.completedAt??-1)||completedAt<=(action?.completedAfter??-1)){
      if(action&&!state.accepted)state.accepted=(await report($,context,action,{kind:'waiting'}))?.recorded===true;
      return;
    }
    const current=()=>isCurrentContext(context)&&state.attemptId===attemptId&&idle.current()&&cause()!=='host_update';
    const need=!!action||versionNeeded(status??await reloadStatus($));
    if(need===false){state.manual=false;return;}
    if(!need||await $.session.id()!==context.sessionId||!current())return;
    if(action){
      if((await report($,context,action,{kind:'reserve',completed_at:completedAt}))?.recorded!==true)return;
      if(state.attemptId===attemptId)state.accepted=true;
    }
    state.completedAt=completedAt;
    const result=await $.session.id()===context.sessionId&&current()?await runReload($,action?.force||state.force):{kind:'deferred'};
    if(await captureContext($)!==context)return;

    if(state.attemptId===attemptId){
      if(result.kind==='force_required'){
        state.force=true;state.outcome=undefined;
      }else{
        if(!action&&result.kind==='unknown')state.unknowns=(state.unknowns??0)+1;
        state.outcome=result.kind==='deferred'?undefined:result.kind==='unknown'&&state.unknowns>=UNKNOWN_LIMIT
          ?{...result,kind:'unconfirmed_limit'}:result;
        if(terminal(state.outcome))state.manual=false;
      }
    }
    if(action){
      const update={...result,completed_at:completedAt};
      state.result={action,update};
      try{await report($,context,action,update);state.result=undefined;}
      catch(error){if(error?.code==='reload_attempt_stale')state.result=undefined;}
    }
  }catch{}finally{state.inFlight=false;}
}
