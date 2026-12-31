import { prepareRead, attachRead, closeRead, smallRead } from './mod-read.js';
import { smallWrite } from './mod-write.js';
import { stopDeadline } from './mod-deadline.js';
import { bindContextError, hadModelRefusal, processError } from './errors.js';
import { runHelper, helperValue, resetHelperHome } from './mod-helper.js';
import {observeInvocation,failInvocation} from './mod-outcome.js';
import { checkIdleMemberRules, disposeMemberRules, observeMemberRulesModel } from './member-rule-adoption.js';
import { restoreRateLimits } from './progress.js';
import { beginScopeRead, bindRootProgress, disableTurnReceipts, endRootProgress, firstTurnBinding, observedTurnFloor, observeTurnFloor, observeTurnScope, turnInput, turnScope, turnStarted } from './turn-state.js';

export const modelTime = value => { const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN, date = new Date(ms); return Number.isNaN(date.getTime()) ? value : date.toISOString().replace(/\.\d{3}Z$/, 'Z'); };
let active,activeReady,ending,modVersion,modRevision,retire,carried,sessionFacts,windowInteractive,windowUserSurface,generation=0;
const diagnostics=new WeakMap(),readDiagnostics=new WeakMap();

export function noteReceiptFailure(op,error,consecutive,context){if(isCurrentContext(context))diagnostics.set(context,{consecutive,last_error:{op,code:typeof error?.code==='string'?error.code:'unknown',at:Date.now()}});}

export function noteReadFailure(op,error,context){if(isCurrentContext(context))readDiagnostics.set(context,{last_error:{op,code:typeof error?.code==='string'?error.code:'unknown',at:Date.now()}});}

export function setModVersion(version,revision,onRetire){
  if(isCurrentContext(active))retireLocal(active);
  resetHelperHome();markOff(false);imageReceiver=undefined;receiverSent=undefined;
  modVersion=typeof version==='string'&&version?version:undefined;modRevision=revision;
  generation++;active=activeReady=ending=undefined;retire=onRetire;
}
export const currentContext=()=>active;
export const currentLoad=()=>generation;
export const isCurrentContext=context=>!!context&&active===context&&ending?.context!==context;
function retireLocal(context,switched,reload){
  diagnostics.delete(context);readDiagnostics.delete(context);
  disposeMemberRules(context);closeRead(context);
  return retire?.(context,switched,reload);
}

function retireContext($,context,switched=false,reload=false){
  const held=retireLocal(context,switched,reload)??[];
  const closing=!reload&&endRootProgress($,context);
  for(const notice of held)call($,'monitor-ack',{context,notice_id:notice.id,state:'denied',error:'对话已切换，提醒未附上',
    ...(notice.attemptId?{attempt_id:notice.attemptId}:{})}).catch(()=>{});
  return closing;
}
export function retireLoad($){
  if(!isCurrentContext(active))return;
  ending={context:active};
  retireContext($,active,false,true);
}
export const rootTurnFloor=()=>observedTurnFloor(active);
export const isModAgentBlocker=blocker=>blocker==='subagent'||blocker==='teammate';
export async function modAgentBlocker($){
  let agents;
  try{agents=await $.agent.list();}catch{return 'unknown';}
  if(!Array.isArray(agents))return 'unknown';
  for(const agent of agents){
    const {kind,taskStatus}=agent??{};
    if(['completed','failed','killed'].includes(taskStatus))continue;
    if(kind!=='local_agent'&&kind!=='in_process_teammate')return 'unknown';
    if(taskStatus==='running'||taskStatus==='pending')return kind==='local_agent'?'subagent':'teammate';
    if(taskStatus!=='paused')return 'unknown';
  }
}
export async function captureContext($,event=false){
  const owner=active;
  const sessionId=await $.session.id();
  if(event&&owner&&owner!==active)return;


  const reopened=event==='start'&&owner&&owner===ending?.context;
  if(!active||active.sessionId!==sessionId||reopened){

    const loadGeneration=generation,boundaryAt=reopened&&sessionId===owner.sessionId?contextOrigins.get(owner):Date.now();
    const cwd=await $.session.cwd(),inbox=await $.env.get('CLAUDE_CODE_MESSAGING_SOCKET');
    if(await $.session.id()!==sessionId||loadGeneration!==generation)return event?undefined:captureContext($);
    if(event&&owner&&owner!==active)return;
    if(active?.sessionId!==sessionId||reopened&&active===owner){
      const contextReason=ending&&ending.context===active?ending.reason:undefined;
      const clearing=active&&!contextReason&&retireContext($,active,true);
      if(active)carried=sessionFacts=undefined;
      active=newContext(sessionId,cwd,inbox,boundaryAt,contextReason);
      ending=undefined;
      activeReady=Promise.all([clearing,observeContextMemberRules($,active)]);
    }
  }
  const context=active;
  await activeReady;
  if(event&&!isCurrentContext(context))return;
  return active===context?protocolContext(context):captureContext($);
}

export function protocolContext(context){publication(context);restoreRateLimits(context);return context;}
function observeContextMemberRules($,context){
  return observeMemberRulesModel($,context,undefined,false,async()=>{
    if(!isOff()&&active===context)await observeMemberRulesModel($,context);
    if(!isOff()&&active===context&&publication(context).started)await call($,'register',{context});
  });
}
function newContext(sessionId,cwd,inbox,boundaryAt,contextReason){
  const context={sessionId,cwd,inbox,contextStart:true,...(contextReason?{contextReason}:{})};
  contextOrigins.set(context,boundaryAt);

  if(carried?.sessionId===sessionId&&!carried.hasEngineMode)context.nativePermission=carried.value;
  applySessionFacts(context);
  return context;
}

const recoveryHolds=new WeakMap();
export async function recoverContextRegistration($,original,completedAt,idle,stopBlocker){

  const began=Date.now(),loadGeneration=generation;
  const sameSession=async()=>isCurrentContext(original)&&await $.session.id()===original.sessionId;
  const current=()=>active===original&&generation===loadGeneration&&idle();
  if(!await sameSession()||!current())return;
  const blocker=!stopBlocker||isModAgentBlocker(stopBlocker)?await modAgentBlocker($):stopBlocker;
  if(!current())return;

  const previous=recoveryHolds.get(original);
  if(blocker&&previous?.completedAt===completedAt&&previous.blocker===blocker)return previous.copy;
  const hold=blocker?{completedAt,blocker}:undefined;
  if(hold)recoveryHolds.set(original,hold);else recoveryHolds.delete(original);
  const proof=await call($,'context-recovery-check',{context:original,completed_at:completedAt,...(blocker?{blocker}:{})});
  if(hold){
    if(current()&&proof?.human_message)hold.copy={human_message:proof.human_message};
    return hold.copy;
  }
  if(!proof?.binding||!proof?.boundary||!await sameSession()||!current())return;
  const context=newContext(original.sessionId,original.cwd,original.inbox,began);
  context.binding=proof.binding;
  const ready=observeContextMemberRules($,context);
  await ready;
  const value=await callOnce($,'context-start',{context,recovery_boundary:proof.boundary},undefined,false,current);
  if(value?.registered!==true||context.contextStart!==false||context.binding?.key!==proof.binding.key||context.binding?.epoch!==proof.binding.epoch||
    !await sameSession()||await modAgentBlocker($)||!current()){disposeMemberRules(context);return;}
  retireContext($,original);
  active=context;activeReady=ready;ending=undefined;
  return{context,value,refusedCalls:hadModelRefusal(original)};
}



function noteSessionFacts(sessionId,facts){
  const base=sessionFacts?.sessionId===sessionId?sessionFacts:{sessionId};
  sessionFacts={...base,...facts};
  if(active?.sessionId===sessionId)applySessionFacts(active);
}
function applySessionFacts(context){
  const facts=sessionFacts?.sessionId===context.sessionId?sessionFacts:undefined;
  const value={...(typeof facts?.transcriptPath==='string'?{transcriptPath:facts.transcriptPath}:{}),
    ...(typeof windowInteractive==='boolean'?{interactive:windowInteractive}:{}),...(windowUserSurface?{userSurface:windowUserSurface}:{})};
  if(Object.keys(value).length)context.nativeSession=value;else delete context.nativeSession;
}
export function observeInteractive($,value){

  windowInteractive=value===true;
  windowUserSurface=windowInteractive?'composer':undefined;
  if(active)applySessionFacts(active);
}

let windowManualReload;
export function observeManualReload(value){if(typeof value==='boolean')windowManualReload=value;}



let formEverShown=false,formFailed=false,sdkOnlyInput=false;
export function observeFormOutcome(shown){if(shown===true){formEverShown=true;formFailed=false;}else formFailed=true;}
export function observeUserTurn(){formFailed=false;}

export const formsShown=()=>formEverShown&&!formFailed;
export function observeSdkInput(){sdkOnlyInput=true;}

export const sdkInputOnly=()=>sdkOnlyInput;
const formationForm=()=>formFailed?false:formEverShown?true:windowInteractive===true?true:sdkOnlyInput?false:undefined;
export function resetWindowCapabilities(){windowManualReload=undefined;formEverShown=formFailed=sdkOnlyInput=false;}

const CAPABILITY_OPERATIONS=new Set(['register','context-start','status','state','prompt','send','formation-prepare','formation-get','formation-refresh','formation-form','reload-attempt']);
export function windowCapabilities(){
  const form=formationForm();
  return{...(windowManualReload!==undefined?{manual_reload:windowManualReload}:{}),...(form!==undefined?{formation_form:form}:{})};
}
export function observeUserSurface(surface){

  windowUserSurface=surface;
  if(active)applySessionFacts(active);
}




const publishing=new WeakMap(),contextOrigins=new WeakMap();
function publication(context){
  const {key,epoch}=context.binding??{};
  let state=publishing.get(context);
  if(!state||state.key!==key||state.epoch!==epoch){
    if(state?.epoch){

      if(carried?.value===context.nativePermission)carried=undefined;
      delete context.nativePermission;delete context.nativeDecision;delete context.nativeInbound;delete context.nativeProfile;
    }
    state={key,epoch,hasEngineMode:carried?.sessionId===context.sessionId&&carried.hasEngineMode};
    publishing.set(context,state);
  }
  return state;
}
const openContext=context=>active===context&&ending?.context!==context&&!selfOff;
export const ownedProfileContext=context=>!!context&&publication(context).owner==='nxbridge';

export const userOwnedContext=context=>!!context&&publication(context).owner==='user';
export function markContextStarted(context){if(openContext(context))publication(context).started=true;}
function factKey(context){
  const mode=context.nativePermission?.mode,decision=context.nativeDecision,inbound=context.nativeInbound;

  if(!inbound||!decision&&!mode)return;
  const profile=context.nativeProfile,key=JSON.stringify([context.binding?.epoch??null,context.nativeSession?.interactive??null,context.nativeSession?.userSurface??null,mode??null,decision?.bash??null,decision?.rule??null,inbound.policy,inbound.source??null,profile?.model??null,profile?.flag??null,profile?.effective??null,profile?.effortOverride??null,profile?.effortUnverified??false,profile&&Object.hasOwn(profile,'runtimeEffort')?[profile.runtimeEffort]:[]]);
  return key;
}
export function contextPublication(context){
  const {started,published}=publication(context);
  return {started:!!started,published:!!published&&published===factKey(context)&&context.nativeInbound?.policy!=='unknown'};
}
export async function publishFacts($,context,repair=false){
  if(!context||!openContext(context))return;
  const state=publication(context),key=factKey(context);
  if(!state.started&&!repair&&!state.pending)return;
  if(state.pending?state.pending.key===key:state.started&&(!key||state.published===key))return;

  const pending=state.pending={key};
  try{
    const result=await call($,'register',{context});
    if(!result||result.disabled||!openContext(context)||publication(context)!==state||state.pending!==pending||
      state.epoch&&result.registered!==true)return;
    if(!state.started)state.firstReceipt=result;
    state.started=true;
    state.published=key;
  }catch{}finally{if(state.pending===pending)delete state.pending;}
}

export async function refreshLaunchFacts($,context,heartbeat=false,periodic=false){
  if(!openContext(context))return;
  const state=publication(context);
  const repair=heartbeat&&context.contextStart===false&&state.key&&state.epoch&&!contextPublication(context).published;
  if(heartbeat&&!repair&&!periodic&&!state.firstReceipt)return;
  const {nativeProfile,nativePermission,nativeDecision,nativeInbound}=context,snapshot={nativeProfile};
  const [permission]=await Promise.all([engineMode($,state),observeInbound($,snapshot),observeProfile($,snapshot),observeDecision($,snapshot)]);
  if(await $.session.id()!==context.sessionId||!openContext(context)||publication(context)!==state)return;
  if(nativeProfile===context.nativeProfile)context.nativeProfile=snapshot.nativeProfile;
  if(nativePermission===context.nativePermission&&!state.readingMode){
    if(permission)recordMode(context,permission);
    if(nativeDecision===context.nativeDecision)context.nativeDecision=snapshot.nativeDecision;
  }
  if(nativeInbound===context.nativeInbound)context.nativeInbound=snapshot.nativeInbound;
  await publishFacts($,context,repair);

  if(heartbeat&&openContext(context)&&publication(context)===state&&state.firstReceipt){
    const value=state.firstReceipt;
    delete state.firstReceipt;
    return value;
  }
}


const PROBE_COMMAND='nxbridge-permission-probe --noop';
async function observeDecision($,context){
  const permission=context.nativePermission;
  try{
    const verdict=await $.tool.check({tool:'Bash',input:{command:PROBE_COMMAND}});
    if(permission===context.nativePermission&&['allow','ask','deny'].includes(verdict?.decision))context.nativeDecision={bash:verdict.decision,...(typeof verdict.rule==='string'?{rule:verdict.rule.slice(0,200)}:{}),observedAt:Date.now()};
  }catch{}
}

async function engineMode($,state){
  try{
    const {value}=await $.state.get({plugin:'engine',key:'mode'});
    if(typeof value==='string'&&value&&value.length<=64){
      state.hasEngineMode=true;
      return {mode:value,observedAt:Date.now()};
    }
  }catch{}

  if(state.hasEngineMode)return {mode:'unknown',observedAt:Date.now()};
}
function recordMode(context,permission){
  context.nativePermission=permission;
  carried={sessionId:context.sessionId,value:context.nativePermission,hasEngineMode:publication(context).hasEngineMode};
}
export async function observePermission($,context,event,probe=true){
  if(!openContext(context))return;
  const changed=event?.plugin==='engine'&&event.key==='mode';
  if(event&&!changed){
    if(event.agent_id||event.agent_transcript_path||event.session_id!==context.sessionId)return;
    if(typeof event.transcript_path==='string'&&event.transcript_path)noteSessionFacts(context.sessionId,{transcriptPath:event.transcript_path});
  }
  const state=publication(context),before=context.nativePermission;

  if(changed){state.hasEngineMode=true;recordMode(context,{mode:'unknown',observedAt:Date.now()});}
  const reading=state.readingMode={};
  reading.done=(async()=>{
    const mode=changed?undefined:event?.permission_mode;
    if(typeof mode==='string'&&mode&&mode!=='unknown')recordMode(context,{mode,observedAt:Date.now()});
    else{
      const permission=await engineMode($,state);
      if(!event&&!permission)return;
      if(await $.session.id()!==context.sessionId||!openContext(context)||publication(context)!==state||state.readingMode!==reading)return;
      recordMode(context,permission??{mode:'unknown',observedAt:Date.now()});
    }
    const after=context.nativePermission.mode;
    if(probe&&after!==before?.mode&&after!=='unknown')await observeDecision($,context);
  })();
  try{await reading.done;}finally{if(state.readingMode===reading)delete state.readingMode;}

  if(!event)while(state.readingMode)await state.readingMode.done;
}


const INBOUND_RANK={accept:1,hold:2,refuse:3};


export function inboundDecision(values){
  const known=value=>Object.hasOwn(INBOUND_RANK,value);
  let policy,source;
  if(values.policy!==undefined){policy=known(values.policy)?values.policy:'refuse';source=known(values.policy)?'policy':'invalid';}
  else{const from=values.flag!==undefined?'flag':values.user!==undefined?'user':undefined;if(from){policy=known(values[from])?values[from]:'hold';source=known(values[from])?from:'invalid';}}
  for(const from of ['project','local']){
    const value=values[from];if(value===undefined)continue;
    const candidate=known(value)?value:'hold';
    if(policy===undefined?candidate!=='accept':INBOUND_RANK[candidate]>INBOUND_RANK[policy]){policy=candidate;source=known(value)?from:'invalid';}
  }
  if(values.policy===undefined&&[values.flag,values.user,values.project,values.local].some(value=>value!==undefined&&!known(value))&&INBOUND_RANK[policy??'accept']<INBOUND_RANK.hold){policy='hold';source='invalid';}
  return policy?{policy,source}:{policy:'default',source:'default'};
}
export async function observeInbound($,provided){
  const context=provided??await captureContext($);
  try{
    const sources=['policy','flag','user','project','local'],values={};
    for(const source of sources){const settings=await $.settings.read({source});if(settings&&Object.hasOwn(settings,'crossSessionInbound'))values[source]=settings.crossSessionInbound;}

    const expiry=await $.settings.read({key:'dialogExpiry'}),timeout=Number(await $.env.get('CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS'));
    const decision=inboundDecision(values);
    context.nativeInbound={policy:decision.policy,source:decision.source,...(typeof expiry==='string'&&expiry.length<=20?{dialogExpiry:expiry}:{}),...(Number.isSafeInteger(timeout)&&timeout>0?{dialogTimeoutMs:timeout}:{}),observedAt:Date.now()};
  }catch{context.nativeInbound={policy:'unknown',observedAt:Date.now()};}
}


const profileModel=value=>typeof value==='string'&&value.length>0&&value.length<=200?value:undefined;
const profileEffort=value=>typeof value==='number'&&Number.isFinite(value)?value:typeof value==='string'&&value.length>0&&value.length<=40?value:undefined;
const profileValues=(model,effort)=>{const value={...(profileModel(model)?{model}:{}),...(profileEffort(effort)!==undefined?{effort}:{})};return Object.keys(value).length?value:undefined;};
async function readQuietly(run){try{return await run();}catch{return undefined;}}
export async function observeProfile($,provided){
  const context=provided??await captureContext($);
  const model=profileModel(await readQuietly(()=>$.session.model()))??context.nativeProfile?.model;
  const layer=await readQuietly(()=>$.settings.read({source:'flag'}));
  const flag=layer&&typeof layer==='object'?profileValues(layer.model,layer.effortLevel):undefined;
  const effective=profileValues(await readQuietly(()=>$.settings.read({key:'model'})),await readQuietly(()=>$.settings.read({key:'effortLevel'})));
  const override=profileEffort(await readQuietly(()=>$.env.get('CLAUDE_CODE_EFFORT_LEVEL')));
  const runtimeEffort=context.nativeProfile?.runtimeEffort,effortUnverified=context.nativeProfile?.effortUnverified;
  context.nativeProfile={...(model?{model}:{}),...(flag?{flag}:{}),...(effective?{effective}:{}),...(typeof override==='string'?{effortOverride:override}:{}),...(runtimeEffort!==undefined?{runtimeEffort}:{}),...(effortUnverified?{effortUnverified:true}:{}),observedAt:Date.now()};
}
const effortCommands=new WeakMap();
export async function beginEffortCommand($,args=''){
  const context=await captureContext($);
  if(!isOff()&&ownedProfileContext(context))effortCommands.set(context,{args:args.trim(),echo:false});
}
function confirmedEffort(text){
  if(/^(?:Effort level set to auto\b|Cleared effort from settings, but CLAUDE_CODE_EFFORT_LEVEL=|Effort set to auto for this session, but CLAUDE_CODE_EFFORT_LEVEL=)/.test(text))return null;
  const match=/^Set effort level to ([^\s]+) \(/.exec(text)??/^Effort '[^']+' exceeds[^\n]*; set to '([^']+)' instead/.exec(text);
  if(match)return profileEffort(/^\d+(?:\.\d+)?$/.test(match[1])?Number(match[1]):match[1]);
}
export function observeEffortAppend($,event,result,context){try{
  const pending=effortCommands.get(context),message=result?.message;
  if(!pending||event.agentId||event.door!=='command'||isOff()||active!==context||!ownedProfileContext(context)||message?.role!=='user')return;
  const text=typeof message.content==='string'?message.content:Array.isArray(message.content)?message.content.filter(block=>block.type==='text').map(block=>block.text).join('\n'):'';
  if(text.startsWith('<command-name>')){
    pending.echo=text.startsWith('<command-name>/effort</command-name>')&&(/<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]??'').trim()===pending.args;
    return;
  }
  if(!pending.echo)return;
  const stdout=/^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/.exec(text);
  if(!stdout)return;
  effortCommands.delete(context);
  const effort=confirmedEffort(stdout[1]);
  if(effort===undefined&&(/^(?:Cancelled$|Kept effort level as |Invalid argument: |Failed to set effort level: |Not applied: CLAUDE_CODE_EFFORT_LEVEL=|CLAUDE_CODE_EFFORT_LEVEL=|Usage: \/effort [\[<]|Current effort level: |Effort level: auto\b|Ultracode (?:needs dynamic workflows enabled|isn't available on |on \(this session only\):|off\. Effort stays ))/.test(stdout[1])||/^[^\s]+ is session-scoped and won't reach the remote process\./.test(stdout[1])))return;

  context.nativeProfile={...context.nativeProfile,...(effort!==undefined?{runtimeEffort:effort}:{}),effortUnverified:effort===undefined,observedAt:Date.now()};
  scheduleProfileRead($);
}catch{}}
export function scheduleProfileRead($){
  if(!ownedProfileContext(active))return;
  const context=active;

  $.clock.after(0,async()=>{try{
    if(isOff()||active!==context||!ownedProfileContext(context))return;
    await observeProfile($);
    if(active===context&&!isOff())await publishFacts($,context);
  }catch{}});
}
export async function refreshMemberRulesModel($){
  try{
    const context=await captureContext($);
    if(!isOff()&&await observeMemberRulesModel($,context)&&active===context)await call($,'register',{context});
  }catch{}
}

const bypassClass=mode=>mode==='bypassPermissions'||mode==='plan'||mode==='bypass';
export function predictedHold(context,fromMode){
  const policy=context?.nativeInbound?.policy,mode=context?.nativePermission?.mode;
  if(policy==='accept')return false;
  if(policy==='hold')return true;
  if(policy!=='default'||!mode||mode==='unknown')return undefined;
  return bypassClass(mode)!==bypassClass(fromMode);
}
export function markContextEnd($,context,reason){
  if(!isCurrentContext(context))return;
  ending={context,at:Date.now(),nativeReason:reason,reason:reason==='clear'?'reset':reason==='resume'?'switch':'unknown'};
  return {...ending,closing:retireContext($,context)};
}
export function unpackContext(value,context,order,onTurnScope){
  if(value?.context&&Object.hasOwn(value,'value')){
    const binding=value.context.binding;

    if(value.context.sessionId!==context.sessionId||context.binding&&
      (binding?.key!==context.binding.key||binding?.epoch!==context.binding.epoch))return value.value;
    const first=!context.binding&&binding;
    Object.assign(context,value.context,{contextStart:false});
    const admission=onTurnScope&&value.value?.inputAdmission;
    observeTurnFloor(context,value.turnFloor);
    if(admission)observeTurnFloor(context,admission.floor);
    if(onTurnScope)onTurnScope(admission,value.turnScope);
    else observeTurnScope(context,value.turnScope,order);
    if(first)firstTurnBinding(context);
    return value.value;
  }
  return value;
}


const LONG_OPERATIONS=new Set(['send','selection-resolve','selection-commit','partner-profile','partner-recover','formation-prepare','formation-commit','formation-refresh']);
const CONTEXT_RECEIPTS=new Set(['register','context-start','state','prompt','observe','turn-stop-check','turn-completed']);

const READ_DIAGNOSTIC_OPERATIONS=new Set(['register','context-start','state','prompt','observe','status','room-status','send']);
async function processCall($,operation,context,input,deadline,current){
  const boundary_started_at=operation==='context-start'||context.contextStart===true?contextOrigins.get(context):undefined;
  const data=JSON.stringify({operation,...protocolContext(context),...(modVersion?{mod_version:modVersion}:{}),...(modRevision?{mod_revision:modRevision}:{}),
    ...(boundary_started_at!==undefined?{boundary_started_at}:{}),...input});

  const timeoutMs=deadline?deadline.check():LONG_OPERATIONS.has(operation)?135_000:operation==='context-end'||operation==='compact'?4_000:operation==='turn-stop-check'||operation==='turn-completed'||operation==='context-recovery-check'?6_000:operation==='image-capture'?5_000:operation==='room-status'?6_000:undefined;

  const result=await runHelper($,['node','--no-warnings',$.plugin.root+'/bridge.cjs','mod','-'],{...(timeoutMs!==undefined?{timeoutMs}:{}),stdin:data},deadline,current);
  if(!result&&current)return;
  if(result.exitCode!==0){

    const error=processError(result.stderr,'nxbridge call failed');
    throw CONTEXT_RECEIPTS.has(operation)?error:bindContextError(error,context);
  }
  return helperValue(result.stdout);
}

function returningOperation(operation,input){
  return operation==='compact'&&input.phase==='finish'||operation==='reload-attempt'&&
    !!input.update?.lease_id&&input.update.kind!=='invoke';
}
let selfOff=false;

const lifecycleCalls=new WeakMap();
const OFF_ALLOWED=new Set(['switch','status','status-human','monitor','control-open']);
const MEMBER_OFF={enabled:false,disabled:true,code:'member_disabled'},HOST_OFF={enabled:false,disabled:true,code:'host_disabled',host:'claude'};
let OFF_RESULT=MEMBER_OFF;

const MEMBER_OFF_TEXT='本窗口的 nxbridge 已关闭（输入 /nxbridge on 打开）';

const HOST_OFF_TEXT='nxbridge 已在配置里对 Claude 关闭（hosts.claude.enabled=false）；改回 true 后恢复。';

export let OFF_TEXT=MEMBER_OFF_TEXT;
export function markOff(value,$,host=false){
  const changed=value!==selfOff&&active;
  if(changed){
    const state=publication(active);
    publishing.set(active,{...state,pending:false});
  }
  selfOff=value;OFF_RESULT=value&&host?HOST_OFF:MEMBER_OFF;OFF_TEXT=value&&host?HOST_OFF_TEXT:MEMBER_OFF_TEXT;
  if(changed&&value)return disableTurnReceipts($,active);
}
export const isOff=()=>selfOff;

const hostOff=value=>value?.code==='host_disabled'&&value.host==='claude';

function noteOff($,operation,value){
  if(value?.disabled===true&&(value.code==='member_disabled'||hostOff(value)))return markOff(true,$,hostOff(value));
  if(operation==='status'&&value&&typeof value==='object')markOff(false);
}
export async function call($,operation,payload={}){
  if(payload.invocation)payload.invocation.phase=operation;
  try{

    if(!payload.context&&(!selfOff||OFF_ALLOWED.has(operation)))payload={...payload,context:await captureContext($)};
    const value=await callChecked($,operation,payload);
    if(isCurrentContext(payload.context))await noteOff($,operation,value);
    observeInvocation(payload.invocation,operation,value);return value;
  }catch(error){failInvocation(payload.invocation,operation,error);if(hostOff(error)&&isCurrentContext(payload.context))await markOff(true,$,true);throw error;}
}
async function callChecked($,operation,payload){
  if(selfOff&&!OFF_ALLOWED.has(operation)&&!returningOperation(operation,payload))return operation==='monitor-prepare'?{...OFF_RESULT,notices:[]}:OFF_RESULT;
  let pending;
  if(operation==='state'||operation==='prompt'){
    const context=payload.context,previous=lifecycleCalls.get(context)??Promise.resolve();

    const health=context.nativeHealth,epoch=context.binding?.epoch,started=turnStarted(health);
    const unbound=operation==='prompt'&&!epoch&&turnInput(context);
    pending=previous.catch(()=>{}).then(async()=>{
      if(started){
        if(!await started||context.nativeHealth!==health||ending?.context===context)return;

        if(!epoch&&!context.binding&&!publishing.get(context)?.started)
          await callInner($,'register',{context,nativeHealth:undefined,nativeBackground:undefined,onFirstBinding:payload.onFirstBinding});

        const bound=bindRootProgress($,context)??turnStarted(health);
        if(bound!==started&&!await bound)return;
      }
      if(context.nativeHealth!==health||ending?.context===context||epoch&&epoch!==context.binding?.epoch)return;
      if(unbound&&(!unbound.current()||unbound.floor!==undefined&&unbound.floor!==health?.turnFloor))return;
      if(payload.waitRevision!==undefined&&(health?.terminal||health?.waitRevision!==payload.waitRevision))return;

      const turn=health?.turnSeq===undefined?{}:{turnId:health.turnId,turnSeq:health.turnSeq,nativeHealth:{...health},nativeBackground:context.nativeBackground};
      if(turn.turnSeq&&(operation==='prompt'||payload.waitRevision))turn.turnScope=payload.turnScope??turnScope(context);
      return callInner($,operation,{...payload,context,...turn});
    });
    lifecycleCalls.set(context,pending);
    try{return await pending;}
    finally{if(lifecycleCalls.get(context)===pending)lifecycleCalls.delete(context);}
  }
  const deadline=stopDeadline(operation,payload);
  let value;
  if(deadline!==undefined){
    const remaining=deadline.check(),stop=new AbortController();
    try{value=await Promise.race([callInner($,operation,payload,deadline),$.clock.sleep(remaining,{signal:stop.signal}).then(()=>{deadline.cancel();deadline.check();})]);}
    finally{deadline.cancel();stop.abort();}
  }else value=await callInner($,operation,payload);
  return value;
}


const ROOM_REGISTRATION={room_capability:1,formation_capability:1};


let imageReceiver,receiverSent,receiverPublishing=false;
const advertisedRules=new WeakMap();
const ruleReport=context=>context.neutral_rules_revision??context.neutral_rules_gap?.code;
const envFlag=value=>typeof value==='string'&&/^(1|true|yes|on)$/i.test(value.trim());
async function providerMode($){
  try{if(envFlag(await $.env.get('CLAUDE_CODE_USE_BEDROCK')))return'bedrock';}catch{}
  try{if(envFlag(await $.env.get('CLAUDE_CODE_USE_VERTEX')))return'vertex';}catch{}
  try{if(envFlag(await $.env.get('CLAUDE_CODE_USE_FOUNDRY')))return'foundry';}catch{}
  return'anthropic';
}

function observeBaseUrl(value,raw){
  if(typeof raw!=='string'||!raw.trim()){value.base_url=null;return;}
  const url=new URL(raw.trim());
  if(!url.origin||url.origin==='null')return;
  value.base_url=url.origin;
  if(!url.username&&!url.password&&!url.search&&!url.hash&&['/','/v1','/v1/'].includes(url.pathname))
    value.base_path=url.pathname==='/'?'/':'/v1';
}
export async function observeImageReceiver($){
  const value={};
  try{const model=await $.session.model();if(typeof model==='string'&&model)value.model=model;}catch{}
  value.provider_mode=await providerMode($);
  try{observeBaseUrl(value,await $.env.get('ANTHROPIC_BASE_URL'));}catch{}
  imageReceiver=value;
  return value;
}

export async function publishImageReceiver($,idle){
  if(receiverPublishing)return;receiverPublishing=true;
  try{
    const context=await captureContext($);
    if(!openContext(context)||!publication(context).started)return;
    if(idle)await checkIdleMemberRules($,context);
    let model;try{model=await $.session.model();}catch{}
    if(typeof model==='string'&&model)await observeMemberRulesModel($,context,model);
    if(selfOff||active!==context)return;
    const receiverChanged=typeof model==='string'&&model&&model!==receiverSent?.model;
    if(!receiverChanged&&advertisedRules.get(context)===ruleReport(context))return;
    if(receiverChanged)await observeImageReceiver($);
    try{await call($,'register',{context});}catch{}
  }finally{receiverPublishing=false;}
}

const COMPOSER_OPERATIONS=new Set(['config','switch','pair-code-commit']);


const NATIVE_USER_OPERATIONS=new Set(['formation-form','formation-commit','formation-cancel','native-user-status','native-user-claim','native-user-answer','native-user-release']);

const needsComposer=(operation,input)=>operation==='prompt'?!!input.human_turn_id&&input.sdk_user_prompt!==true:NATIVE_USER_OPERATIONS.has(operation)||COMPOSER_OPERATIONS.has(operation)&&input.origin==='composer';

async function callInner($,operation,payload,deadline){
  try{return await callOnce($,operation,payload,deadline);}
  catch(error){
    if(error?.code!=='composer_unverified'||deadline&&!payload.onTurnScope)throw error;
    return callOnce($,operation,payload,deadline,true);
  }
}
async function callOnce($,operation,payload,deadline,renewComposer=false,registrationCurrent){
  const {context,invocation,onFirstBinding,onTurnScope,...input}=payload;
  const registration=operation==='register'||operation==='context-start';
  const lease=registration||operation==='status'?publication(context):undefined;
  const pending=registration&&lease.pending;
  const stale=()=>lease&&(lease!==publication(context)||pending&&(lease.pending!==pending||pending.key!==factKey(context))||
    (registrationCurrent?!registrationCurrent():active!==context||registration&&(ending?.context===context||selfOff)));
  const current=registration?()=>!stale():undefined;

  if(operation==='context-end'){
    const boundary=ending?.context===context?ending:undefined;
    const reason=boundary?.reason==='unknown'?boundary.nativeReason??input.reason:input.reason;
    try{return unpackContext(await processCall($,operation,context,{...input,reason,boundary_started_at:input.boundary_started_at??boundary?.at},deadline),context);}
    finally{closeRead(context);}
  }


  if(returningOperation(operation,input))return unpackContext(await processCall($,operation,context,operation==='reload-attempt'&&windowManualReload!==undefined?{...input,manual_reload:windowManualReload}:input,deadline),context);
  const open=()=>processCall($,'control-open',context,{},deadline);

  let state=registrationCurrent?{}:await prepareRead($,context,open,{retry:!deadline});
  const composer=needsComposer(operation,input);

  if(composer&&(renewComposer||!state.composer||state.composerEpoch!==undefined&&state.composerEpoch!==context.binding?.epoch))state=await prepareRead($,context,open,{renew:true,force:renewComposer});
  if(composer&&state.composer&&state.composerEpoch===undefined)state.composerEpoch=context.binding?.epoch;

  if(['send','formation-prepare','formation-commit','formation-refresh','selection-commit'].includes(operation)&&!input.via&&!input.agentId)
    await observePermission($,context);
  if(operation==='send'&&(await captureContext($))!==context)throw Object.assign(new Error('origin context changed; message not sent'),{code:'session_changed',uncertain:false,operation:'send.preflight'});

  const credential=state.credential;
  const sent=diagnostics.get(context);
  const readSent=READ_DIAGNOSTIC_OPERATIONS.has(operation)?readDiagnostics.get(context):undefined;
  if(stale())return;
  const {room_credential:roomObserveCredential,...cleanInput}=input;
  const extra={...cleanInput,...(CAPABILITY_OPERATIONS.has(operation)?windowCapabilities():{}),...(registration?{...ROOM_REGISTRATION,...(imageReceiver?{image_receiver:imageReceiver}:{})}:{}),...(sent?{mod_diagnostics:sent}:{}),...(readSent?{mod_read_diagnostics:readSent}:{}),...(credential&&(operation==='monitor'||operation==='context-recovery-check'||operation==='image-capture'||operation==='observe'&&(cleanInput.room_receipt||cleanInput.item_id||cleanInput.receipt_token||roomObserveCredential)||NATIVE_USER_OPERATIONS.has(operation)||!state.transport&&['register','context-start','status'].includes(operation))?{read_credential:credential}:{}),...(context.contextStart===true&&state.composer&&credential?{context_recovery_credential:credential}:{}),...(composer&&state.composer&&credential?{composer_credential:credential}:{})};
  let sentRulesRevision=ruleReport(context);
  if(onTurnScope||['register','context-start','status','state','prompt'].includes(operation))extra.latchProtocol=1;
  const order=beginScopeRead();
  const fast=await smallWrite($,context,{operation,...protocolContext(context),...(modVersion?{mod_version:modVersion}:{}),...(modRevision?{mod_revision:modRevision}:{}),...extra},deadline,current);
  if(registrationCurrent&&(await $.session.id()!==context.sessionId||await modAgentBlocker($)||!registrationCurrent()))return;
  if(stale())return;
  if(!fast.handled)sentRulesRevision=ruleReport(context);
  const value=fast.handled?fast.value:await processCall($,operation,context,extra,deadline,current);
  if(onTurnScope)deadline.check();
  if(lease){

    if(await $.session.id()!==context.sessionId||stale()||ending?.context===context)return;
    const receipt=value?.context;
    if(receipt&&(receipt.sessionId!==context.sessionId||lease.epoch&&
      (receipt.binding?.key!==lease.key||receipt.binding?.epoch!==lease.epoch)))return;
  }
  if(sent&&diagnostics.get(context)===sent)diagnostics.delete(context);
  if(extra.image_receiver)receiverSent=extra.image_receiver;
  const result=unpackContext(value,context,order,onTurnScope);

  if(lease&&!lease.epoch&&context.binding?.key&&context.binding.epoch)onFirstBinding?.(context);
  const binding=bindRootProgress($,context);
  if(binding)await binding;
  if(readSent&&result?.disabled!==true&&readDiagnostics.get(context)===readSent)readDiagnostics.delete(context);
  if(registration&&result?.disabled!==true){
    advertisedRules.set(context,sentRulesRevision);
    if(result?.owner==='user'||result?.owner==='nxbridge')publication(context).owner=result.owner;
  }
  if(active===context&&value?.readTransport)attachRead(context,value.readTransport);
  return result;
}
export async function read($,operation,onFirstBinding){
  const context=await captureContext($),state=operation==='status'?publication(context):undefined;
  const result=await smallRead($,context,operation,async()=>active===context&&await $.session.id()===context.sessionId);
  if(state&&(active!==context||publication(context)!==state))return;
  if(result.handled){if(isCurrentContext(context))await noteOff($,operation,result.value);return result.value;}
  const value=await call($,operation,{context,...(operation==='status'?{heartbeat:true,onFirstBinding}:{})});
  return active===context&&await $.session.id()===context.sessionId?value:undefined;
}
