import { call, captureContext, isCurrentContext, isModAgentBlocker, isOff, modAgentBlocker, ownedProfileContext, read } from './mod-control.js';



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

async function runReload($,force){
  let kind,text;
  try{
    const result=await $.command.run({command:'reload-plugins',...(force?{args:'--force'}:{})});
    text=typeof result?.text==='string'?result.text.trim():'';
    if(text.startsWith('Reloaded: ')||text==='Reloaded on remote.'||text.startsWith('Reloaded on remote: '))kind='executed';
    else if(text==="/reload-plugins isn't available over a remote connection in this session."||text==="/reload-plugins isn't available in this session.")kind='unavailable';
    else if(!force&&text.startsWith('This reload ')&&text.endsWith('Run /reload-plugins --force to apply.'))kind='force_required';
    else if(/^Skipped (?:the scheduled )?\/reload-plugins\b/.test(text))
      kind=/may not run on its own|can't start it/.test(text)?'auto_refused':'deferred';
  }catch(error){
    text=String(error?.message??error).trim();
    if(/(?:^|: )(?:no command named \/reload-plugins in this session|\/reload-plugins runs in the attached session)$/.test(text))kind='unavailable';
    else if(text.endsWith('the command left the queue as text for the model; it did not run'))kind='manual_required';
    else if(/would wait on the turn this hook is holding|the session was stopped and nobody has sent input since|the command was removed from the queue before it ran|the turn was interrupted before the command ran|the command did not go through command\.run/.test(text))kind='deferred';
  }
  const detail=text?.split(/\r?\n/,1)[0].slice(0,160);
  return{kind:kind??'unknown',...(detail?{text:detail}:{})};
}
function reloadUnapplied(context,status){
  const outcome=status?.integrationReloadOutcome;
  return context&&(terminal(outcome)?outcome:states.get(context)?.outcome??outcome);
}
export async function reloadStart($){tool=(await $.tool.register(SPEC)).tool;}

function versionNeeded(status){
  if(status?.integrationReloadOutcome)return true;
  const self=status?.self?.id;
  if(typeof self==='string'&&Array.isArray(status.integrationIssues))
    return status.integrationIssues.some(issue=>issue?.code==='mod_stale'&&issue.peerId===self);
}
async function reloadStatus($){try{return await read($,'status');}catch{}}
export async function reloadCall($,e,next,cause){
  if(!tool||e.tool!==tool)return next(e);
  if(e.agentId)return{deny:'nxbridge reload_plugins: root session only'};

  if(cause()==='host_update')return{result:"not scheduled: Claude app was updated while this window ran; reload can't fix; tell user to reopen this window (/resume keeps session)"};
  const context=await captureContext($),state=reloadState(context);
  const waiting='already scheduled: waiting for a clean turn end or the Claude command result. Check the next status.';
  if(state.inFlight)return{result:waiting};
  const status=await reloadStatus($),need=versionNeeded(status);
  if(await captureContext($)!==context||isOff())return{result:'not scheduled: the original window context is no longer active for nxbridge'};
  const restart=status?.integrationIssues?.find(issue=>issue?.code==='claude_mod_restart'&&issue.peerId===status.self?.id);
  if(restart?.model_message)return{result:'not scheduled: '+restart.model_message};
  if(need===false)return{result:'not needed: this window\'s nxbridge Mod is current'};
  if(need===undefined)return{result:'not scheduled: could not verify this window\'s Claude Mod version. Check the next nxbridge status.'};
  const outcome=reloadUnapplied(context,status);
  if(terminal(outcome)){
    state.manual=false;

    if(ownedProfileContext(context)||status?.self?.owner==='nxbridge')
      return{result:'not scheduled: this background Claude is managed by nxbridge. Check nxbridge status for the update.'};

    const resume=/^[a-zA-Z0-9_-]+$/.test(context.sessionId)?' (claude --resume '+context.sessionId+')':'';
    return{result:'not scheduled: '+(outcome.model_message??'Tell the user: reopen this Claude session'+resume+' to load the new plugin.')};
  }
  if(state.manual||status?.integrationAction?.outcomes===true&&state.action)return{result:waiting};
  state.manual=true;

  return{result:'scheduled: reload waits for a clean turn end and any background agents to finish. Independent shells, monitors, and crons do not block it. Check the next status.'};
}
function report($,context,action,update){
  return call($,'reload-attempt',{context,attempt_id:action.attemptId,target_revision:action.targetRevision,update});
}

export async function serviceReload($,context,idle,cause,status,trigger='turn'){
  const state=reloadState(context);
  if(status){
    const action=status.integrationAction;
    state.action=action?.kind==='reload_plugins'&&action.outcomes===true?action:undefined;
    if(state.action&&state.action.attemptId!==state.attemptId){
      state.attemptId=state.action.attemptId;
      state.accepted=false;state.outcome=undefined;state.force=false;state.unknowns=0;state.retryTrigger=undefined;state.blockedAt=undefined;
    }
    const outcome=status.integrationReloadOutcome;
    if(terminal(outcome)){state.outcome=outcome;state.manual=false;}
    else if(outcome&&!state.outcome)state.outcome=outcome;
    if(versionNeeded(status)===false){state.manual=false;state.outcome=undefined;state.force=false;state.unknowns=0;state.retryTrigger=undefined;}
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
    const current=()=>isCurrentContext(context)&&state.attemptId===attemptId&&idle?.current()&&cause()!=='host_update';
    let stopBlocker=idle?.blocker;
    if(isModAgentBlocker(stopBlocker)&&trigger==='status'&&current()){
      stopBlocker=await modAgentBlocker($);
      if(!current())return;
    }
    if(stopBlocker){
      if(action&&state.blockedAt!==completedAt&&idle.current()&&
        (await report($,context,action,{kind:'blocked',completed_at:completedAt,blocker:stopBlocker}))?.recorded===true){
        state.blockedAt=completedAt;state.accepted=true;
      }
      return;
    }
    const retryTrigger=state.retryTrigger??action?.retryTrigger;
    if(retryTrigger&&trigger!==retryTrigger)return;
    if(!idle?.current()||completedAt<=(state.completedAt??-1)||completedAt<=(action?.completedAfter??-1)){
      if(action&&!state.accepted)state.accepted=(await report($,context,action,{kind:'waiting'}))?.recorded===true;
      return;
    }
    const latest=action?undefined:status??await reloadStatus($);

    if(!action&&latest?.integrationReloadOutcome)return;
    const need=!!action||versionNeeded(latest);
    if(need===false){state.manual=false;return;}
    if(!need||await $.session.id()!==context.sessionId||!current())return;
    if(action){
      if((await report($,context,action,{kind:'reserve',completed_at:completedAt}))?.recorded!==true)return;
      if(state.attemptId===attemptId)state.accepted=true;
    }
    state.completedAt=completedAt;
    const sameSession=await $.session.id()===context.sessionId;
    const blocker=sameSession&&current()?await modAgentBlocker($):undefined;
    const result=sameSession&&current()&&!blocker?await runReload($,action?.force||state.force):{kind:'deferred',...(blocker?{blocker}:{})};
    if(await captureContext($)!==context)return;

    if(state.attemptId===attemptId){
      if(result.kind!=='unknown')state.unknowns=0;
      if(result.kind==='force_required'){
        state.force=true;state.outcome=undefined;
      }else if(result.kind==='auto_refused'&&!retryTrigger){
        state.retryTrigger=trigger==='turn'?'status':'turn';
        state.outcome=undefined;
      }else{
        if(!action&&result.kind==='unknown')state.unknowns=(state.unknowns??0)+1;
        state.outcome=result.kind==='deferred'?undefined
          :result.kind==='auto_refused'||result.kind==='manual_required'?{...result,kind:'unavailable'}
          :result.kind==='unknown'&&state.unknowns>=UNKNOWN_LIMIT?{...result,kind:'unconfirmed_limit'}:result;
        if(terminal(state.outcome))state.manual=false;
      }
    }
    if(action){
      const update={...result,completed_at:completedAt,...(result.kind==='auto_refused'?{trigger}:{})};
      state.result={action,update};
      try{await report($,context,action,update);state.result=undefined;}
      catch(error){if(error?.code==='reload_attempt_stale')state.result=undefined;}
    }
  }catch{}finally{state.inFlight=false;}
}
