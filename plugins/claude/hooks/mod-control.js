import { prepareRead, attachRead, closeRead, smallRead } from './mod-read.js';
import { smallWrite } from './mod-write.js';
import { stopDeadline } from './mod-deadline.js';
import { bindContextError, hadModelRefusal, processError } from './errors.js';
import { runHelper, helperValue, resetHelperHome } from './mod-helper.js';
import {observeInvocation,failInvocation} from './mod-outcome.js';
import { checkIdleMemberRules, disposeMemberRules, observeMemberRulesModel } from './member-rule-adoption.js';

export const modelTime = value => { const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN, date = new Date(ms); return Number.isNaN(date.getTime()) ? value : date.toISOString().replace(/\.\d{3}Z$/, 'Z'); };
let active,activeReady,ending,modVersion,modRevision,diagnostics,carried,sessionFacts,windowInteractive,windowUserSurface,generation=0;
const readDiagnostics=new WeakMap();

export function noteReceiptFailure(op,error,consecutive){diagnostics={consecutive,last_error:{op,code:typeof error?.code==='string'?error.code:'unknown',at:Date.now()}};}

export function noteReadFailure(op,error,context){readDiagnostics.set(context,{last_error:{op,code:typeof error?.code==='string'?error.code:'unknown',at:Date.now()}});}

export function setModVersion(version,revision){disposeMemberRules(active);resetHelperHome();setOff(false);imageReceiver=undefined;receiverSent=undefined;modVersion=typeof version==='string'&&version?version:undefined;modRevision=revision;generation++;active=activeReady=ending=undefined;}
export const isCurrentContext=context=>active===context;
export const isModAgentBlocker=blocker=>blocker==='subagent'||blocker==='teammate';
export async function modAgentBlocker($){
  let agents;
  try{agents=await $.agent.list();}catch{return 'unknown';}
  if(!Array.isArray(agents))return 'unknown';
  for(const agent of agents){
    const {kind,taskStatus}=agent??{};
    if(kind!=='local_agent'&&kind!=='in_process_teammate')return 'unknown';
    if(taskStatus==='running'||taskStatus==='pending')return kind==='local_agent'?'subagent':'teammate';
    if(!['paused','completed','failed','killed'].includes(taskStatus))return 'unknown';
  }
}
export async function captureContext($){
  const sessionId=await $.session.id();
  if(!active||active.sessionId!==sessionId){
    const loadGeneration=generation,boundaryAt=Date.now(),cwd=await $.session.cwd(),inbox=await $.env.get('CLAUDE_CODE_MESSAGING_SOCKET');
    if(await $.session.id()!==sessionId||loadGeneration!==generation)return captureContext($);
    if(active?.sessionId!==sessionId){
      const contextReason=ending&&ending.context===active?ending.reason:undefined;
      disposeMemberRules(active);
      active=newContext(sessionId,cwd,inbox,boundaryAt,contextReason);
      ending=undefined;
      activeReady=observeContextMemberRules($,active);
    }
  }
  const context=active;
  await activeReady;
  return active===context?context:captureContext($);
}
function observeContextMemberRules($,context){
  return observeMemberRulesModel($,context,undefined,false,async()=>{
    if(!isOff()&&active===context)await observeMemberRulesModel($,context);
    if(!isOff()&&active===context&&publishing.get(context)?.started)await call($,'register',{context});
  });
}
function newContext(sessionId,cwd,inbox,boundaryAt,contextReason){
  const context={sessionId,cwd,inbox,contextStart:true,...(contextReason?{contextReason}:{})};
  contextOrigins.set(context,boundaryAt);
  if(carried?.sessionId===sessionId)context.nativePermission=carried.value;
  applySessionFacts(context);
  return context;
}

const recoveryHolds=new WeakMap();
export async function recoverContextRegistration($,original,completedAt,idle,stopBlocker){

  const began=Date.now(),loadGeneration=generation;
  const sameSession=async()=>active===original&&await $.session.id()===original.sessionId;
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
  disposeMemberRules(original);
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
export function observeUserSurface(surface){

  windowUserSurface=surface;
  if(active)applySessionFacts(active);
}




const publishing=new WeakMap(),contextOrigins=new WeakMap();
export const ownedProfileContext=context=>!!context&&publishing.get(context)?.owned===true;

export const userOwnedContext=context=>!!context&&publishing.get(context)?.userOwned===true;
export function markContextStarted(context){publishing.set(context,{...publishing.get(context),started:true});}
export async function publishFacts($,context){
  const mode=context?.nativePermission?.mode,decision=context?.nativeDecision,inbound=context?.nativeInbound,state=context&&publishing.get(context);
  if(!state?.started||!inbound||!decision&&(!mode||mode==='unknown'))return;

  const profile=context.nativeProfile,key=JSON.stringify([context.binding?.epoch??null,context.nativeSession?.interactive??null,context.nativeSession?.userSurface??null,mode??null,decision?.bash??null,decision?.rule??null,inbound.policy,inbound.source??null,profile?.model??null,profile?.flag??null,profile?.effective??null,profile?.effortOverride??null,profile?.effortUnverified??false,profile&&Object.hasOwn(profile,'runtimeEffort')?[profile.runtimeEffort]:[]]);
  if(state.published===key)return;
  state.published=key;
  try{await call($,'register',{context});}catch{if(state.published===key)delete state.published;}
}


const PROBE_COMMAND='nxbridge-permission-probe --noop';
export async function observeDecision($){
  const context=await captureContext($);
  try{
    const verdict=await $.tool.check({tool:'Bash',input:{command:PROBE_COMMAND}});
    if(['allow','ask','deny'].includes(verdict?.decision))context.nativeDecision={bash:verdict.decision,...(typeof verdict.rule==='string'?{rule:verdict.rule.slice(0,200)}:{}),observedAt:Date.now()};
  }catch{}
}
export async function observePermission($,event){
  if(event.agent_id||event.agent_transcript_path)return;
  const context=await captureContext($);
  if(event.session_id!==context.sessionId)return;

  context.nativePermission={mode:typeof event.permission_mode==='string'?event.permission_mode:'unknown',observedAt:Date.now()};
  carried={sessionId:context.sessionId,value:context.nativePermission};
  if(typeof event.transcript_path==='string'&&event.transcript_path)noteSessionFacts(context.sessionId,{transcriptPath:event.transcript_path});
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
export async function observeInbound($){
  const context=await captureContext($);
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
export async function observeProfile($){
  const context=await captureContext($);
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
export function markContextEnd(context,reason){
  if(active!==context)return false;
  ending={context,at:Date.now(),nativeReason:reason,reason:reason==='clear'?'reset':reason==='resume'?'switch':'unknown'};
  return ending.reason;
}
export function unpackContext(value,context){
  if(value?.context&&Object.hasOwn(value,'value')){
    Object.assign(context,value.context,{contextStart:false});
    return value.value;
  }
  return value;
}


const LONG_OPERATIONS=new Set(['send','selection-resolve','selection-commit','partner-profile','partner-recover','formation-prepare','formation-commit','formation-refresh']);
const CONTEXT_RECEIPTS=new Set(['register','context-start','state','prompt','observe','turn-stop-check','turn-completed']);

const READ_DIAGNOSTIC_OPERATIONS=new Set(['register','context-start','state','prompt','observe','status','room-status','send']);
async function processCall($,operation,context,input,deadline){
  const boundary_started_at=operation==='context-start'||context.contextStart===true?contextOrigins.get(context):undefined;
  const data=JSON.stringify({operation,...context,...(modVersion?{mod_version:modVersion}:{}),...(modRevision?{mod_revision:modRevision}:{}),
    ...(boundary_started_at!==undefined?{boundary_started_at}:{}),...input});

  const timeoutMs=deadline?deadline.check():LONG_OPERATIONS.has(operation)?135_000:operation==='context-end'?4_000:operation==='turn-stop-check'||operation==='turn-completed'||operation==='context-recovery-check'?6_000:operation==='image-capture'?5_000:operation==='room-status'?6_000:undefined;

  const result=await runHelper($,['node','--no-warnings',$.plugin.root+'/bridge.cjs','mod','-'],{...(timeoutMs!==undefined?{timeoutMs}:{}),stdin:data},deadline);
  if(result.exitCode!==0){

    const error=processError(result.stderr,'nxbridge call failed');
    throw CONTEXT_RECEIPTS.has(operation)?error:bindContextError(error,context);
  }
  return helperValue(result.stdout);
}

let selfOff=false;

const lifecycleCalls=new WeakMap();
const OFF_ALLOWED=new Set(['switch','status','status-human','monitor','control-open']);
const MEMBER_OFF={enabled:false,disabled:true,code:'member_disabled'},HOST_OFF={enabled:false,disabled:true,code:'host_disabled',host:'claude'};
let OFF_RESULT=MEMBER_OFF;

const MEMBER_OFF_TEXT='本窗口的 nxbridge 已关闭（输入 /nxbridge on 打开）';

const HOST_OFF_TEXT='nxbridge 已在配置里对 Claude 关闭（hosts.claude.enabled=false）；改回 true 后恢复。';

export let OFF_TEXT=MEMBER_OFF_TEXT;
function setOff(value,host=false){selfOff=value;OFF_RESULT=value&&host?HOST_OFF:MEMBER_OFF;OFF_TEXT=value&&host?HOST_OFF_TEXT:MEMBER_OFF_TEXT;}
export const isOff=()=>selfOff;
export const markOff=value=>{setOff(value);};

const hostOff=value=>value?.code==='host_disabled'&&value.host==='claude';

function noteOff(operation,value){if(value?.disabled===true&&value.code==='member_disabled')setOff(true);else if(value?.disabled===true&&hostOff(value))setOff(true,true);else if(operation==='status'&&value&&typeof value==='object')setOff(false);}
export async function call($,operation,payload={}){
  if(payload.invocation)payload.invocation.phase=operation;
  try{const value=await callChecked($,operation,payload);observeInvocation(payload.invocation,operation,value);return value;}
  catch(error){failInvocation(payload.invocation,operation,error);if(hostOff(error))setOff(true,true);throw error;}
}
async function callChecked($,operation,payload){
  if(selfOff&&!OFF_ALLOWED.has(operation))return operation==='monitor-prepare'?{...OFF_RESULT,notices:[]}:OFF_RESULT;
  let pending;
  if(operation==='state'||operation==='prompt'){
    const context=payload.context??await captureContext($),previous=lifecycleCalls.get(context)??Promise.resolve();
    pending=previous.catch(()=>{}).then(()=>callInner($,operation,{...payload,context}));
    lifecycleCalls.set(context,pending);
    try{const value=await pending;noteOff(operation,value);return value;}
    finally{if(lifecycleCalls.get(context)===pending)lifecycleCalls.delete(context);}
  }
  const deadline=stopDeadline(operation,payload);
  let value;
  if(deadline!==undefined){
    const remaining=deadline.check(),stop=new AbortController();
    try{value=await Promise.race([callInner($,operation,payload,deadline),$.clock.sleep(remaining,{signal:stop.signal}).then(()=>{deadline.cancel();deadline.check();})]);}
    finally{deadline.cancel();stop.abort();}
  }else value=await callInner($,operation,payload);
  noteOff(operation,value);return value;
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

const urlOrigin=value=>{try{const origin=new URL(value).origin;return origin&&origin!=='null'?origin:undefined;}catch{return undefined;}};
export async function observeImageReceiver($){
  const value={};
  try{const model=await $.session.model();if(typeof model==='string'&&model)value.model=model;}catch{}
  value.provider_mode=await providerMode($);
  try{const url=await $.env.get('ANTHROPIC_BASE_URL');if(typeof url!=='string'||!url.trim())value.base_url=null;else{const origin=urlOrigin(url.trim());if(origin)value.base_url=origin;}}catch{}
  imageReceiver=value;
  return value;
}

export async function publishImageReceiver($,idle){
  if(receiverPublishing)return;receiverPublishing=true;
  try{
    const context=await captureContext($);
    if(selfOff||!publishing.get(context)?.started)return;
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
const needsComposer=(operation,input)=>operation==='prompt'?!!input.human_turn_id:NATIVE_USER_OPERATIONS.has(operation)||COMPOSER_OPERATIONS.has(operation)&&input.origin==='composer';

async function callInner($,operation,payload,deadline){
  try{return await callOnce($,operation,payload,deadline);}
  catch(error){
    if(error?.code!=='composer_unverified'||deadline)throw error;
    return callOnce($,operation,payload,deadline,true);
  }
}
async function callOnce($,operation,payload,deadline,renewComposer=false,registrationCurrent){
  const {context:provided,invocation,...input}=payload,context=provided??await captureContext($);

  if(operation==='context-end'){
    const boundary=ending?.context===context?ending:undefined;
    const reason=boundary?.reason==='unknown'?boundary.nativeReason??input.reason:input.reason;
    try{return unpackContext(await processCall($,operation,context,{...input,reason,boundary_started_at:boundary?.at},deadline),context);}
    finally{closeRead(context);}
  }
  const open=()=>processCall($,'control-open',context,{},deadline);

  let state=registrationCurrent?{}:await prepareRead($,context,open,{retry:!deadline});
  const composer=!deadline&&needsComposer(operation,input);

  if(composer&&(renewComposer||!state.composer||state.composerEpoch!==undefined&&state.composerEpoch!==context.binding?.epoch))state=await prepareRead($,context,open,{renew:true,force:renewComposer});
  if(composer&&state.composer&&state.composerEpoch===undefined)state.composerEpoch=context.binding?.epoch;
  if(operation==='send'&&(await captureContext($))!==context)throw Object.assign(new Error('origin context changed; message not sent'),{code:'session_changed',uncertain:false});

  const credential=state.credential;
  const sent=diagnostics;
  const readSent=READ_DIAGNOSTIC_OPERATIONS.has(operation)?readDiagnostics.get(context):undefined;
  const registration=operation==='register'||operation==='context-start';
  const {room_credential:roomObserveCredential,...cleanInput}=input;
  const extra={...cleanInput,...(registration?{...ROOM_REGISTRATION,...(imageReceiver?{image_receiver:imageReceiver}:{})}:{}),...(sent?{mod_diagnostics:sent}:{}),...(readSent?{mod_read_diagnostics:readSent}:{}),...(credential&&(operation==='monitor'||operation==='context-recovery-check'||operation==='image-capture'||operation==='observe'&&(cleanInput.room_receipt||cleanInput.item_id||cleanInput.receipt_token||roomObserveCredential)||NATIVE_USER_OPERATIONS.has(operation)||!state.transport&&['register','context-start','status'].includes(operation))?{read_credential:credential}:{}),...(context.contextStart===true&&state.composer&&credential?{context_recovery_credential:credential}:{}),...(composer&&state.composer&&credential?{composer_credential:credential}:{})};
  let sentRulesRevision=ruleReport(context);
  const fast=await smallWrite($,context,{operation,...context,...(modVersion?{mod_version:modVersion}:{}),...(modRevision?{mod_revision:modRevision}:{}),...extra},deadline);
  if(registrationCurrent&&(await $.session.id()!==context.sessionId||await modAgentBlocker($)||!registrationCurrent()))return;
  if(!fast.handled)sentRulesRevision=ruleReport(context);
  const value=fast.handled?fast.value:await processCall($,operation,context,extra,deadline);
  if(sent&&diagnostics===sent)diagnostics=undefined;
  if(extra.image_receiver)receiverSent=extra.image_receiver;
  const result=unpackContext(value,context);
  if(readSent&&result?.disabled!==true&&readDiagnostics.get(context)===readSent)readDiagnostics.delete(context);
  if(registration){
    advertisedRules.set(context,sentRulesRevision);
    publishing.set(context,{...publishing.get(context),owned:result?.owner==='nxbridge',userOwned:result?.owner==='user'});
  }
  if(active===context&&value?.readTransport)attachRead(context,value.readTransport);
  return result;
}
export async function read($,operation){
  const context=await captureContext($),result=await smallRead($,context,operation,async()=>active===context&&await $.session.id()===context.sessionId);
  if(result.handled){noteOff(operation,result.value);return result.value??(operation==='monitor'?{notices:[]}:undefined);}
  const value=await call($,operation,{context,...(operation==='status'?{heartbeat:true}:{})});
  return active===context&&await $.session.id()===context.sessionId?value:operation==='monitor'?{notices:[]}:undefined;
}
