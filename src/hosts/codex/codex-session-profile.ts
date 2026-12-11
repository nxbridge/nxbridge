import {closeSync,fstatSync,globSync,openSync,type BigIntStats} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {BridgeError,RuntimeRecoveryHold,describeError} from '../../shared/errors.js';
import { sameDirectory } from '../../shared/files.js';
import {settleFileRead,type FileReadOptions} from '../../shared/file-observation.js';
import {remainingTime} from '../../shared/time-budget.js';
import type { RpcClient } from '../../ipc/rpc.js';
import {CodexServiceTierError,nativeServiceTier,observedServiceTier} from './codex-service-tier.js';
import type {TakeoverModelSettings,TakeoverPermission} from '../takeover-permission.js';
import { timeCodexRestart } from './codex-restart-timing.js';
import {codexRates,mergeCodexRates,type CodexRates} from '../provider-reset-signals.js';
import {currentRollout,matchesRolloutSeam,parseCodexRolloutRecord,readRolloutSeam,rolloutMetadata,rolloutReads,rolloutRecordPrefix,RolloutFrames,ROLLOUT_HEADER_BYTES,sameRollout,sameRolloutVersion,scanRollout,settleRollout,type RolloutFrame,type RolloutSeam} from './codex-rollout.js';

export interface SessionPolicy {
  source:'persisted'|'conservative';sandbox:unknown;approval:unknown;reviewer:unknown;
  unknown:string[];narrowed:{rule:string;effect:string}[];reason?:'policy_unknown'|'policy_partial';
}
export interface SessionProfile {
  sessionId:string;file?:string;offset:number;settingsOffset?:number;complete:boolean;verified:boolean;meta:Record<string,any>;settings:Record<string,any>;
  pendingTail?:true;
  readFailure?:'missing'|'changed'|'unavailable';
  invalidUtf8?:true;
  recoveredHistory?:{fragments:number;bytes:number};
  live?:Record<string,any>;livePermissionConfig?:Record<string,unknown>;
  activePermission?:{id:string;extends?:string}|null;
  appliedServiceTier?:{offset:number;present:boolean;value?:string|null};
  appliedTakeoverPermission?:{offset:number;policy:TakeoverPermission;cwd:string;roots:unknown[];sandbox?:Record<string,unknown>;modelSettings?:TakeoverModelSettings};
  takeoverPermissionConflict?:true;
  turn?:{id:string;state:'running'|'ready'|'paused';at:number};
  rolloutWork?:{turnOffset:number;lastWorkOffset:number;lastWorkAt?:number};
  usage?:{inputTokens:number;at:number};
  rateLimits?:{value:CodexRates;at:number};
  compaction?:{id:string;at:number};
}
interface Cache {profile:SessionProfile;stat:BigIntStats;invalid:boolean;frames:RolloutFrames;seam:RolloutSeam}

export interface SessionProfileReadOptions extends FileReadOptions {deadline?:number}
interface ReadProfileOptions extends SessionProfileReadOptions {trackWork?:boolean;abandonedTail?:true}
const caches=new Map<string,Cache>();
const pendingProfiles=new Map<string,{stat:BigIntStats;work:Promise<SessionProfile>}>();
const fields={model:'model',model_provider:'modelProvider',model_provider_id:'modelProvider',approval_policy:'approvalPolicy',approvals_reviewer:'approvalsReviewer',permission_profile:'permissionProfile',sandbox_policy:'sandbox',cwd:'cwd',runtime_workspace_roots:'runtimeWorkspaceRoots',effort:'reasoningEffort',reasoning_effort:'reasoningEffort',collaboration_mode:'collaborationMode',service_tier:'serviceTier',disabled_plugin_ids:'disabledPluginIds'} as const;
function knownTier(profile:SessionProfile):string|undefined{
  const live=profile.live&&Object.hasOwn(profile.live,'serviceTier'),applied=profile.appliedServiceTier;

  const value=live&&profile.live!.serviceTier===null&&applied?(applied.present?applied.value:null):live?profile.live!.serviceTier:profile.settings.serviceTier;
  const observed=observedServiceTier(value);

  return observed===undefined?undefined:nativeServiceTier(observed??'standard');
}
async function verifyResumedTier(rpc:RpcClient,id:string,profile:SessionProfile,resumed:any,current:SessionProfile,file?:string,options:SessionProfileReadOptions={}):Promise<SessionProfile>{
  const expected=knownTier(profile);
  if(expected===undefined||observedServiceTier(resumed.serviceTier)===observedServiceTier(expected))return current;
  const saved=observedServiceTier(expected)!;
  const mismatch=(value:string|null|undefined)=>new CodexServiceTierError({code:value===undefined?'service_tier_unverified':'service_tier_mismatch',saved,...(typeof value==='string'?{live:value}:{})});
  if(resumed.serviceTier!==null)throw mismatch(observedServiceTier(resumed.serviceTier));
  if(!file)throw new CodexServiceTierError({code:'service_tier_unverified',saved});
  let actual:Awaited<ReturnType<typeof readLiveServiceTier>>;
  try{actual=await readLiveServiceTier(rpc,id,resumed,current,options.guard,options);}
  catch(error){checkProfileRead(options);if(error instanceof RuntimeRecoveryHold||error instanceof BridgeError&&['profile_unavailable','policy_verification_failed'].includes(error.code))throw error;throw new CodexServiceTierError({code:'service_tier_unverified',saved},describeError(error));}
  if(actual.serviceTier!==observedServiceTier(expected))throw mismatch(actual.profile?.appliedServiceTier?.present?actual.serviceTier:undefined);
  resumed.serviceTier=nativeServiceTier(actual.serviceTier!);
  return actual.profile!;
}


export function readSessionProfile(file:unknown,sessionId:string,options:ReadProfileOptions={}):Promise<SessionProfile>{
  return timeCodexRestart('profile_read',()=>readSessionProfileInner(file,sessionId,options));
}
async function readSessionProfileInner(file:unknown,sessionId:string,options:ReadProfileOptions):Promise<SessionProfile>{
  checkProfileRead(options);
  if(typeof file!=='string'||!file)return{...emptyProfile(sessionId),complete:false,readFailure:'missing'};
  const key=JSON.stringify([file,sessionId,!!options.trackWork,!!options.abandonedTail]);
  let fd:number|undefined,stat:BigIntStats;
  try{fd=openSync(file,'r');stat=fstatSync(fd,{bigint:true});}
  catch(error){if(fd!==undefined)closeSync(fd);return{...emptyProfile(sessionId),file,complete:false,readFailure:(error as NodeJS.ErrnoException).code==='ENOENT'?'missing':'unavailable'};}

  const shared=!options.signal&&!options.guard&&options.deadline===undefined,pending=shared?pendingProfiles.get(key):undefined;
  if(pending){
    closeSync(fd);
    if(sameRolloutVersion(pending.stat,stat))return structuredClone(await pending.work);

    await pending.work;
    return readSessionProfileInner(file,sessionId,options);
  }
  const work=readProfile(file,sessionId,key,fd,stat,options).finally(()=>{if(shared)pendingProfiles.delete(key);});
  if(shared)pendingProfiles.set(key,{stat,work});
  const profile=await work;checkProfileRead(options);return structuredClone(profile);
}
const emptyProfile=(sessionId:string):SessionProfile=>({sessionId,offset:0,complete:true,verified:false,meta:{},settings:{}});
function checkProfileBudget(options:SessionProfileReadOptions):void{
  options.signal?.throwIfAborted();
  if(options.deadline!==undefined)remainingTime(options.deadline,Infinity);
}
function checkProfileRead(options:SessionProfileReadOptions):void{options.signal?.throwIfAborted();options.guard?.();checkProfileBudget(options);}
async function readProfile(file:string,sessionId:string,key:string,fd:number,stat:BigIntStats,options:ReadProfileOptions):Promise<SessionProfile>{
  const {trackWork,abandonedTail}=options;
  const empty=()=>emptyProfile(sessionId);
  let interrupted=false;
  const check=(admit=false)=>{try{if(admit)checkProfileRead(options);else checkProfileBudget(options);}catch(error){interrupted=true;throw error;}};
  try{
    const size=Number(stat.size),previous=caches.get(key),source=rolloutReads(fd);

    const read:ReturnType<typeof rolloutReads>=options.signal||options.deadline!==undefined?
      async(position,length)=>{check();const bytes=await source(position,length);check();return bytes;}:source;
    if(!stat.isFile()||!Number.isSafeInteger(size))return{...empty(),file,complete:false,readFailure:'unavailable'};
    if(previous&&sameRolloutVersion(previous.stat,stat)){
      currentRollout(file,stat);return previous.invalid?{...empty(),file,complete:previous.profile.complete}:previous.profile;
    }

    const append=!abandonedTail&&previous&&sameRollout(previous.stat,stat)&&stat.size>previous.stat.size&&await matchesRolloutSeam(read,previous.seam);
    const cache=append?structuredClone(previous.profile):{...empty(),file};
    let frames=append?previous.frames.clone():new RolloutFrames(0);
    const seam=await readRolloutSeam(read,size);
    let invalid=append?previous.invalid:false;
    const accept=(row:Record<string,any>|null|undefined,length:number)=>{
      if(row===undefined)return;
      if(row===null){
        if(!cache.verified)invalid=true;
        else{
          const recovered=cache.recoveredHistory??={fragments:0,bytes:0};recovered.fragments++;recovered.bytes+=length;

          if(trackWork)(cache.rolloutWork??={turnOffset:0,lastWorkOffset:0}).lastWorkOffset=cache.offset;
        }
        return;
      }

      if(!cache.verified){
        const m=rolloutMetadata(row,sessionId);if(!m){invalid=true;return;}
        cache.meta={id:m.id,cwd:m.cwd,model_provider:m.model_provider,cli_version:m.cli_version,history_mode:m.history_mode,
          ...(m.forked_from_id===undefined?{}:{forked_from_id:m.forked_from_id}),
          ...(trackWork?{session_id:m.session_id,parent_thread_id:m.parent_thread_id,attached_thread:m.attached_thread,thread_source:m.thread_source,source:m.source}:{})};cache.verified=true;
      }else if(row.type==='session_meta')return;
      else{
        const at=Date.parse(row.timestamp);
        if(row.type==='compacted'&&Number.isFinite(at)){cache.compaction={id:[stat.dev,stat.ino,cache.offset].join(':'),at};delete cache.usage;}
        if(row.type==='event_msg'&&row.payload?.type==='token_count'&&Number.isFinite(at)){
          const inputTokens=row.payload.info?.last_token_usage?.input_tokens;
          if(Number.isSafeInteger(inputTokens)&&inputTokens>=0&&at>=(cache.compaction?.at??0))cache.usage={inputTokens,at};
          if(row.payload.rate_limits){
            const next=codexRates(row.payload.rate_limits),prior=cache.rateLimits;
            cache.rateLimits={at,value:mergeCodexRates(prior&&at-prior.at<=120000&&
              (next.limitId===undefined||next.limitId===prior.value.limitId)?prior.value:undefined,next)};
          }
        }
        if(row.type==='event_msg'&&['task_started','task_complete','turn_complete','turn_aborted'].includes(row.payload?.type)&&typeof row.payload.turn_id==='string'){
          if(Number.isFinite(at)){
            cache.turn={id:row.payload.turn_id,state:row.payload.type==='task_started'?'running':row.payload.type==='turn_aborted'?'paused':'ready',at};
            if(trackWork)(cache.rolloutWork??={turnOffset:0,lastWorkOffset:0}).turnOffset=cache.offset;
          }
        }
        if(trackWork&&(row.type==='event_msg'&&/^(?:exec_command|mcp_tool_call|patch_apply)_(?:begin|end)$/.test(row.payload?.type)
          ||row.type==='response_item'&&/^(?:function_call|custom_tool_call)(?:_output)?$/.test(row.payload?.type))){
          const work=cache.rolloutWork??={turnOffset:0,lastWorkOffset:0};
          work.lastWorkOffset=cache.offset;
          if(Number.isFinite(at))work.lastWorkAt=at;
        }
        if(trackWork&&Number.isFinite(at)&&(row.type==='event_msg'&&['agent_message','agent_reasoning'].includes(row.payload?.type)
          ||row.type==='response_item'&&(row.payload?.type==='reasoning'||row.payload?.type==='message'&&row.payload?.role==='assistant'))){

          const work=cache.rolloutWork??={turnOffset:0,lastWorkOffset:0};
          work.lastWorkAt=Math.max(work.lastWorkAt??0,at);
        }
        const value=row.type==='turn_context'?row.payload:row.type==='event_msg'&&row.payload?.type==='thread_settings_applied'&&row.payload.thread_id===sessionId?row.payload.thread_settings:undefined;
        if(!value||typeof value!=='object')return;
        if(row.type==='turn_context'&&cache.appliedTakeoverPermission&&takeoverContextChanged(cache.appliedTakeoverPermission,value)){
          delete cache.appliedTakeoverPermission;
          cache.takeoverPermissionConflict=true;
        }
        cache.settingsOffset=cache.offset;
        if(row.type==='event_msg'){
          const tier=observedServiceTier(value.service_tier);
          cache.appliedServiceTier={offset:cache.offset,present:Object.hasOwn(value,'service_tier'),...(tier===undefined?{}:{value:tier})};

          if(!cache.appliedServiceTier.present)delete cache.settings.serviceTier;
        }

        if(Object.hasOwn(value,'active_permission_profile')){
          const active=value.active_permission_profile;
          cache.activePermission=active===null||active===undefined?null:
            typeof active.id==='string'&&active.id?{id:active.id,...(typeof active.extends==='string'?{extends:active.extends}:{})}:undefined;
        }else if(row.type==='event_msg'||Object.hasOwn(value,'permission_profile')||Object.hasOwn(value,'sandbox_policy'))cache.activePermission=null;
        for(const [source,target] of Object.entries(fields))if(Object.hasOwn(value,source))cache.settings[target]=value[source];

        if(Object.hasOwn(value,'permission_profile')&&!Object.hasOwn(value,'sandbox_policy'))delete cache.settings.sandbox;
        if(row.type==='event_msg'){
          const active=cache.activePermission;
          if(value.permission_profile&&value.approval_policy!=null&&value.approvals_reviewer!=null&&active!==undefined
            &&typeof value.cwd==='string'&&Array.isArray(value.runtime_workspace_roots)){
            delete cache.takeoverPermissionConflict;
            const provider=value.model_provider_id??value.model_provider,effort=value.reasoning_effort??value.effort??null;
            const tier=cache.appliedServiceTier?.present?cache.appliedServiceTier.value:null;
            const modelSettings=typeof value.model==='string'&&typeof provider==='string'&&(typeof effort==='string'||effort===null)&&tier!==undefined
              ?{model:value.model,modelProvider:provider,reasoningEffort:effort,serviceTier:tier}:undefined;
            cache.appliedTakeoverPermission={offset:cache.offset,policy:{approval:value.approval_policy,reviewer:value.approvals_reviewer,sandbox:value.permission_profile,active},
              cwd:value.cwd,roots:value.runtime_workspace_roots,...(value.sandbox_policy?{sandbox:value.sandbox_policy}:{}),...(modelSettings?{modelSettings}:{})};
          }else delete cache.appliedTakeoverPermission;
        }
      }
    };
    const settle=(frame:RolloutFrame)=>{
      cache.offset=frame.end;
      if(frame.kind==='line')accept(parseCodexRolloutRecord(frame.bytes),frame.bytes.length);
      else if(frame.kind==='oversize'){
        if(frame.nul)accept(null,frame.end-frame.start-1);
        else{
          const info=rolloutRecordPrefix(frame.head);

          if(!cache.verified||!info.type||info.type==='turn_context'||info.type==='event_msg'&&(!info.payload.type||info.payload.type==='thread_settings_applied'))invalid=true;
          else if(info.type==='compacted'){

            delete cache.usage;
          }else if(trackWork&&info.type==='response_item'){
            const work=cache.rolloutWork??={turnOffset:0,lastWorkOffset:0},at=Date.parse(info.timestamp??'');
            if(!info.payload.type||/^(?:function_call|custom_tool_call)(?:_output)?$/.test(info.payload.type))work.lastWorkOffset=cache.offset;
            else if(Number.isFinite(at))work.lastWorkAt=Math.max(work.lastWorkAt??0,at);
          }else if(trackWork&&info.type==='event_msg'&&info.payload.type!=='agent_message'&&info.payload.type!=='agent_reasoning'){
            (cache.rolloutWork??={turnOffset:0,lastWorkOffset:0}).lastWorkOffset=cache.offset;
          }
        }
      }
      if(!cache.verified&&invalid)return false as const;
    };
    if(!cache.verified&&frames.offset<Math.min(size,ROLLOUT_HEADER_BYTES+1))await scanRollout(read,frames,Math.min(size,ROLLOUT_HEADER_BYTES+1),settle,options.deadline);
    check();
    if(!cache.verified&&frames.offset===ROLLOUT_HEADER_BYTES+1){

      invalid=true;
      frames=new RolloutFrames(frames.offset);
    }
    if(cache.verified)await scanRollout(read,frames,size,settle,options.deadline);
    check();
    if(abandonedTail&&frames.partial&&frames.offset===size)frames.finish(settle);
    const current=abandonedTail?currentRollout(file,stat):await settleRollout(file,stat,read,seam);
    check(true);

    cache.complete=size>0&&cache.offset===size&&current.size===stat.size;
    if(cache.complete)delete cache.pendingTail;else cache.pendingTail=true;

    if(caches.get(key)===previous){caches.delete(key);caches.set(key,{profile:cache,stat,invalid,frames,seam});while(caches.size>24)caches.delete(caches.keys().next().value!);}
    if(invalid)return{...empty(),file,complete:cache.complete};
    return cache;
  }catch(error){
    if(interrupted)throw error;

    if(error instanceof BridgeError&&error.code==='history_invalid_utf8'){
      try{currentRollout(file,stat);return{...empty(),file,invalidUtf8:true};}
      catch{return{...empty(),file,complete:false,readFailure:'changed'};}
    }
    const code=(error as {code?:string}).code;
    return{...empty(),file,complete:false,readFailure:code==='ENOENT'?'missing':code==='history_changed'?'changed':'unavailable'};
  }finally{closeSync(fd);}
}

function takeoverContextChanged(applied:NonNullable<SessionProfile['appliedTakeoverPermission']>,value:Record<string,any>):boolean{
  const active=value.active_permission_profile;
  const activePolicy=active==null?null:{id:active.id,...(typeof active.extends==='string'?{extends:active.extends}:{})};
  return Object.hasOwn(value,'approval_policy')&&!isDeepStrictEqual(value.approval_policy,applied.policy.approval)
    ||Object.hasOwn(value,'approvals_reviewer')&&!isDeepStrictEqual(value.approvals_reviewer,applied.policy.reviewer)
    ||Object.hasOwn(value,'active_permission_profile')&&!isDeepStrictEqual(activePolicy,applied.policy.active)
    ||Object.hasOwn(value,'permission_profile')&&!isDeepStrictEqual(normalizedPermission(value.permission_profile),normalizedPermission(applied.policy.sandbox))
    ||Object.hasOwn(value,'sandbox_policy')&&(applied.sandbox!==undefined||!Object.hasOwn(value,'permission_profile'))&&!isDeepStrictEqual(value.sandbox_policy,applied.sandbox)
    ||Object.hasOwn(value,'cwd')&&(typeof value.cwd!=='string'||!sameDirectory(value.cwd,applied.cwd))
    ||Object.hasOwn(value,'runtime_workspace_roots')&&!isDeepStrictEqual(value.runtime_workspace_roots,applied.roots);
}

export function sessionFile(home:string,sessionId:string):string|undefined{
  if(!home||!path.isAbsolute(home))return;
  if(!/^[a-zA-Z0-9_-]+$/.test(sessionId))throw new BridgeError('session_invalid','会话 ID 不能包含路径或通配符。');
  const files=[...new Set(['sessions/**/rollout-*-'+sessionId+'.jsonl','sessions/'+sessionId+'.jsonl','archived_sessions/**/rollout-*-'+sessionId+'.jsonl'].flatMap(pattern=>globSync(pattern,{cwd:home}).map(file=>path.resolve(home,file))))];
  if(files.length>1)throw new BridgeError('session_ambiguous','原配置目录存在多个同 ID 历史文件，请核对后再托管。');
  return files[0];
}

function canonical(value:any):any{
  if(Array.isArray(value))return value.map(canonical);
  if(!value||typeof value!=='object')return value;
  const output:Record<string,unknown>={};for(const key of Object.keys(value).sort())output[key]=canonical(value[key]);return output;
}

export function normalizedPermission(value:any):any{
  if(!value||typeof value!=='object')return value;
  const result=structuredClone(value);
  if(Array.isArray(result.file_system?.entries))result.file_system.entries=[...new Map(result.file_system.entries.map((entry:any)=>{const v=canonical(entry);return[JSON.stringify(v),v];})).entries()].sort(([a],[b])=>String(a).localeCompare(String(b))).map(([,v])=>v);
  return canonical(result);
}
const samePermission=(a:unknown,b:unknown)=>isDeepStrictEqual(normalizedPermission(a),normalizedPermission(b));
const rank:Record<string,number>={none:0,read:1,write:2};
function permissionPlan(profile:SessionProfile){
  const saved=profile.settings,unknown:string[]=[],narrowed:SessionPolicy['narrowed']=[],filesystem:Record<string,string>={};
  let permission=saved.permissionProfile,network=false;
  if(permission?.type==='disabled')return{options:{sandbox:'danger-full-access'},permission,policy:{source:'persisted',sandbox:permission,approval:saved.approvalPolicy??'on-request',reviewer:saved.approvalsReviewer??'user',unknown,narrowed} as SessionPolicy};
  if(permission?.type==='managed'&&permission.file_system?.type==='restricted'&&Array.isArray(permission.file_system.entries)){
    for(const entry of permission.file_system.entries){
      const key=entry.path?.type==='path'&&typeof entry.path.path==='string'?entry.path.path:entry.path?.type==='special'&&['root','slash_tmp','tmpdir','project_roots'].includes(entry.path.value?.kind)?':'+entry.path.value.kind:undefined;
      if(!key||rank[entry.access]===undefined){unknown.push('filesystem');break;}
      if(entry.missing_path_behavior&&entry.missing_path_behavior!=='skip'){unknown.push('filesystem');break;}
      if(entry.missing_path_behavior==='skip'){
        narrowed.push({rule:key,effect:entry.access==='write'?'省略仅对现存路径生效的写权限':'将仅对现存路径生效的限制保持为固定限制'});
        if(entry.access==='write')continue;
      }
      if(filesystem[key]!==undefined&&filesystem[key]!==entry.access){narrowed.push({rule:key,effect:'同路径规则取较严格权限'});if(rank[filesystem[key]!]!<rank[entry.access]!)continue;}
      filesystem[key]=entry.access;
    }
    if(permission.network==='enabled'||permission.network==='restricted')network=permission.network==='enabled';else unknown.push('network');
    if(Object.keys(permission).some(key=>!['type','file_system','network'].includes(key))){unknown.push('network');network=false;}
  }else if(permission?.type==='managed'&&permission.file_system?.type==='unrestricted'){
    filesystem[':root']='write';network=permission.network==='enabled';if(!['enabled','restricted'].includes(permission.network))unknown.push('network');
  }else unknown.push('filesystem','network');
  if(unknown.includes('filesystem')){for(const key of Object.keys(filesystem))delete filesystem[key];filesystem[':root']='none';}

  if(!permission&&saved.sandbox){const sandbox=saved.sandbox;if(sandbox.type==='danger-full-access'||sandbox.type==='dangerFullAccess')return{options:{sandbox:'danger-full-access'},permission:{type:'disabled'},policy:{source:'persisted',sandbox,approval:saved.approvalPolicy??'on-request',reviewer:saved.approvalsReviewer??'user',unknown:[],narrowed} as SessionPolicy};}
  if(saved.approvalPolicy===undefined)unknown.push('approval');if(saved.approvalsReviewer===undefined)unknown.push('reviewer');
  const entries=Object.entries(filesystem).map(([key,access])=>({path:key.startsWith(':')?{type:'special',value:{kind:key.slice(1)}}:{type:'path',path:key},access}));
  permission={type:'managed',file_system:{type:'restricted',entries},network:network?'enabled':'restricted'};
  const reason=unknown.includes('filesystem')?'policy_unknown':unknown.length||narrowed.length?'policy_partial':undefined;
  return{options:{permissions:'nxbridge_transfer',config:{'permissions.nxbridge_transfer':{filesystem,network:{enabled:network}},default_permissions:'nxbridge_transfer'}},permission,policy:{source:unknown.length?'conservative':'persisted',sandbox:permission,approval:saved.approvalPolicy??'on-request',reviewer:saved.approvalsReviewer??'user',unknown:[...new Set(unknown)],narrowed,...(reason?{reason}:{})} as SessionPolicy};
}

export function sandboxCandidate(profile:SessionProfile):any{
  if(profile.settings.sandbox){const p=structuredClone(profile.settings.sandbox);p.type=({read_only:'readOnly','read-only':'readOnly',workspace_write:'workspaceWrite','workspace-write':'workspaceWrite',danger_full_access:'dangerFullAccess','danger-full-access':'dangerFullAccess',external_sandbox:'externalSandbox','external-sandbox':'externalSandbox'} as any)[p.type]??p.type;
    for(const [a,b] of [['network_access','networkAccess'],['writable_roots','writableRoots'],['exclude_tmpdir_env_var','excludeTmpdirEnvVar'],['exclude_slash_tmp','excludeSlashTmp']])if(p[a!]!==undefined){p[b!]=p[a!];delete p[a!];}return p;
  }
  const p=profile.settings.permissionProfile,entries=p?.file_system?.entries;
  if(p?.type==='disabled')return{type:'dangerFullAccess'};
  if(p?.type!=='managed'||!Array.isArray(entries)||!['enabled','restricted'].includes(p.network))return;
  if(entries.length===1&&entries[0]?.path?.value?.kind==='root'&&entries[0].access==='read')return{type:'readOnly',networkAccess:p.network==='enabled'};

  if(entries.some((e:any)=>e.access==='none'||e.path?.type==='special'&&!['root','slash_tmp','tmpdir'].includes(e.path.value?.kind)))return;
  const cwd=profile.settings.cwd,protectedNames=new Set(['.git','.agents','.codex','.aws']);
  if(typeof cwd!=='string'||!cwd)return;
  const writes=entries.filter((e:any)=>e.access==='write'&&e.path?.type==='path').map((e:any)=>e.path.path);
  if(writes.some((root:unknown)=>typeof root!=='string'||!root))return;
  const writableRoots=writes.filter((root:string)=>!sameDirectory(root,cwd));
  if(!entries.some((e:any)=>e.path?.value?.kind==='root'&&e.access==='read')||writes.length===writableRoots.length)return;
  if(entries.some((e:any)=>e.access==='read'&&e.path?.type==='path'&&(e.missing_path_behavior!=='skip'||!protectedNames.has(path.basename(e.path.path)))))return;
  return{type:'workspaceWrite',writableRoots:[...new Set(writableRoots)],networkAccess:p.network==='enabled',excludeTmpdirEnvVar:!entries.some((e:any)=>e.path?.value?.kind==='tmpdir'&&e.access==='write'),excludeSlashTmp:!entries.some((e:any)=>e.path?.value?.kind==='slash_tmp'&&e.access==='write')};
}

export const builtinCodexPermission=(id:string)=>[':read-only',':workspace',':danger-full-access'].includes(id);

export function withPersistedCodexPermission(profile:SessionProfile):SessionProfile {
  const active=profile.activePermission;
  if(!active||active.extends)return profile;
  const live={activePermissionProfile:active};
  if(builtinCodexPermission(active.id))return {...profile,live};
  if(!/^[\w-]+$/.test(active.id))return profile;
  const plan=permissionPlan(profile),definition='config' in plan.options?plan.options.config?.['permissions.nxbridge_transfer']:undefined;
  if(!definition||plan.policy.unknown.length||plan.policy.narrowed.length||!samePermission(plan.permission,profile.settings.permissionProfile))return profile;
  return {...profile,live,livePermissionConfig:{['permissions.'+active.id]:definition}};
}

async function persistedAfter(rpc:RpcClient,id:string,file:string,offset:number,settings:Record<string,unknown>,options:SessionProfileReadOptions={}):Promise<SessionProfile>{
  await timeCodexRestart('native_settings_update',()=>rpc.request('thread/settings/update',{threadId:id,...settings},{mutation:true,timeout:remainingTime(options.deadline,15000),beforeSend:()=>checkProfileRead(options)}));
  return timeCodexRestart('settings_persisted',()=>readAppliedSessionSettings(file,id,offset,{...options,missing:true}));
}

const persistedProfile=(profile:SessionProfile,offset?:number)=>profile.verified&&profile.complete&&(offset===undefined||(profile.settingsOffset??0)>offset);
export const sessionProfilePending=(profile:SessionProfile)=>profile.pendingTail===true||profile.readFailure==='changed';

export function assertSessionProfileAvailable(profile:SessionProfile,unavailableCode='profile_unavailable'):void{
  if(profile.readFailure==='changed')throw new RuntimeRecoveryHold('history_read_unverified','原会话记录正在改写，原进程和消息已保留，稍后重新核验。');
  if(profile.readFailure){
    const Refusal=unavailableCode==='owned_profile_unverified'?RuntimeRecoveryHold:BridgeError;
    throw new Refusal(unavailableCode,profile.readFailure==='missing'?'原会话历史文件不存在，消息继续保留；请检查原配置目录和会话历史。':'原会话历史文件无法读取，消息继续保留；请检查文件权限或存储状态后重试。');
  }
  if(profile.pendingTail)throw new RuntimeRecoveryHold('restart_profile_pending_tail','原会话历史正在写入下一条记录，等待下一次核验。');
}
interface SessionProfileWaitOptions extends SessionProfileReadOptions {missing?:boolean}
export function settleSessionProfile(read:()=>Promise<SessionProfile>,deadline:number,offset?:number,options:SessionProfileWaitOptions={}):Promise<SessionProfile>{
  return settleFileRead(read,current=>!persistedProfile(current,offset)&&(sessionProfilePending(current)||options.missing&&!!current.file&&current.readFailure==='missing'||offset!==undefined&&current.verified),deadline,options);
}
export async function waitForSessionProfile(file:unknown,id:string,offset?:number,options:SessionProfileWaitOptions={}):Promise<SessionProfile>{

  checkProfileRead(options);
  const deadline=Math.min(options.deadline??Infinity,performance.now()+5000);

  const current=await settleSessionProfile(()=>readSessionProfile(file,id,options),deadline,offset,{...options,missing:typeof file==='string'&&!!file&&options.missing});
  checkProfileRead(options);return current;
}
export async function readAppliedSessionSettings(file:unknown,id:string,offset?:number,options:SessionProfileWaitOptions={}):Promise<SessionProfile>{
  const current=await waitForSessionProfile(file,id,offset,options);
  assertSessionProfileAvailable(current,'policy_verification_failed');
  if(persistedProfile(current,offset))return current;
  throw new BridgeError('policy_verification_failed','宿主设置尚未完整落盘，已暂停投递；请稍后重试。');
}

export function persistedServiceTier(profile:SessionProfile):string|undefined{return observedServiceTier(knownTier(profile))??undefined;}


export async function readLiveServiceTier(rpc:RpcClient,id:string,loaded:any,current?:SessionProfile,guard?:()=>void|Promise<void>,options:SessionProfileReadOptions={}):Promise<{serviceTier:string|null|undefined;profile?:SessionProfile}>{
  if(loaded.serviceTier!==null)return{serviceTier:observedServiceTier(loaded.serviceTier),profile:current};
  if(loaded.approvalPolicy===undefined)throw new BridgeError('profile_unverified','原生未回报当前审批策略，无法在保持原设置的前提下核验服务档位。');
  const file=current?.file??loaded.thread?.path;
  if(typeof file!=='string'||!file)return{serviceTier:null,profile:current};
  const previous=current&&persistedProfile(current)?current:await waitForSessionProfile(file,id,undefined,options);assertSessionProfileAvailable(previous);
  await guard?.();

  const profile=await persistedAfter(rpc,id,file,previous.offset,{approvalPolicy:loaded.approvalPolicy},options);
  const tier=profile.appliedServiceTier;
  if(!tier||tier.offset<=previous.offset)throw new BridgeError('profile_unverified','原生未提供新的服务档位生效记录，消息继续保留。');
  return{serviceTier:tier.present?tier.value:null,profile};
}


export async function snapshotLiveSession(rpc:RpcClient,id:string,file:string,verifyResume?:(profile:SessionProfile)=>Promise<void>,options:SessionProfileReadOptions={}):Promise<SessionProfile>{
  const previous=await waitForSessionProfile(file,id,undefined,options);
  const {args}=planCodexResume(id,previous,previous.settings.cwd??'',{exact:true});
  let live:any;
  try{live=await timeCodexRestart('native_snapshot_resume',()=>rpc.request('thread/resume',args,{mutation:true,timeout:remainingTime(options.deadline,15000),beforeSend:()=>checkProfileRead(options)}));}
  catch(error){

    if(error instanceof BridgeError&&error.code==='-32600'&&verifyResume)
      await timeCodexRestart('resume_prerequisites',()=>verifyResume(previous));
    throw error;
  }
  if(live.thread?.id!==id)throw new BridgeError('session_changed','实时快照返回了其他线程。');
  if(live.approvalPolicy===undefined)throw new BridgeError('profile_unavailable','原生未回报当前审批策略，无法安全保存重启快照；未停止原运行时。');
  const profile=await persistedAfter(rpc,id,file,previous.offset,{approvalPolicy:live.approvalPolicy},options);
  if(live.serviceTier===null&&(!profile.appliedServiceTier||profile.appliedServiceTier.offset<=previous.offset))
    throw new BridgeError('profile_unavailable','原生未提供新的服务档位生效记录，未停止原运行时。');
  profile.live=Object.fromEntries(['model','modelProvider','reasoningEffort','serviceTier','approvalPolicy','approvalsReviewer','cwd','runtimeWorkspaceRoots','activePermissionProfile','sandbox'].filter(key=>live[key]!==undefined).map(key=>[key,live[key]]));
  const active=profile.live.activePermissionProfile?.id;
  if(typeof active==='string'&&active.startsWith('nxbridge_')){
    const plan=permissionPlan(profile),definition='config' in plan.options?plan.options.config?.['permissions.nxbridge_transfer']:undefined;
    if(!definition||!samePermission(plan.permission,profile.settings.permissionProfile))throw new BridgeError('profile_unavailable','临时命名权限缺少可精确保留的完整定义，未停止运行时。');
    profile.livePermissionConfig={['permissions.'+active]:definition};
  }
  if(!profile.live.activePermissionProfile?.id&&!sandboxCandidate(profile))throw new BridgeError('profile_unavailable','实时权限既无命名 profile，也不能由原生旧策略精确保留，未停止运行时。');
  return profile;
}


const knownEffort=(value:unknown):value is string|null=>value===null||typeof value==='string'&&!!value;
export function requireExactRestartProfile(profile:SessionProfile):void{
  const live=profile.live;
  if(!profile.verified||!profile.complete||!live||!profile.settings.permissionProfile
    ||typeof live.model!=='string'||!live.model||!knownEffort(live.reasoningEffort)||knownTier(profile)===undefined
    ||!['model','reasoningEffort'].every(key=>isDeepStrictEqual(live[key],profile.settings[key])))
    throw new BridgeError('restart_profile_unverified','原线程缺少可精确保留的实时权限、模型、推理强度或服务档位，未自动停止。');
}


export async function verifyRestartProfileCurrent(profile:SessionProfile,options:SessionProfileReadOptions&{exact?:boolean;current?:SessionProfile}={}):Promise<void>{
  const current=options.current??await waitForSessionProfile(profile.file,profile.sessionId,undefined,options);
  checkProfileRead(options);
  assertRestartProfileCurrent(profile,current,options);
}

export function assertRestartProfileCurrent(profile:SessionProfile,current:SessionProfile,options:{exact?:boolean}={}):void{
  assertSessionProfileAvailable(current,'restart_profile_unverified');
  if(current.sessionId!==profile.sessionId||profile.file&&(!current.file||!sameDirectory(profile.file,current.file)))
    throw new BridgeError('restart_profile_unverified','当前历史与原重启档案的会话或文件不符，已保留消息。');
  const regressed=(current.settingsOffset??0)<(profile.settingsOffset??0);
  if(!current.verified||!current.complete||regressed){
    throw new BridgeError('restart_profile_unverified','原会话历史暂时无法完整核验，已保留消息，稍后再核对。');
  }
  if((options.exact||(current.settingsOffset??0)>(profile.settingsOffset??0))&&(
      !samePermission(current.settings.permissionProfile,profile.settings.permissionProfile)
      ||knownTier(current)!==knownTier(profile)
      ||options.exact&&profile.activePermission!==undefined&&!isDeepStrictEqual(current.activePermission,profile.activePermission)
      ||(options.exact?['model','modelProvider','reasoningEffort','cwd','approvalPolicy','approvalsReviewer','runtimeWorkspaceRoots','collaborationMode','disabledPluginIds']:
        ['model','modelProvider','reasoningEffort','cwd','approvalPolicy','approvalsReviewer','runtimeWorkspaceRoots']).some(key=>!isDeepStrictEqual(current.settings[key],profile.settings[key]))))
    throw new BridgeError('restart_profile_changed','原会话在自动重启快照后写入了不同的设置，已保留消息，等待确认原会话设置。');
}


export async function verifyResumedSession(rpc:RpcClient,id:string,original:SessionProfile,guard?:()=>void,cwd=original.settings.cwd??original.meta.cwd??'',options:SessionProfileReadOptions={}):Promise<{resumed:any;policy:SessionPolicy;profile:SessionProfile}>{
  const observation={...options,guard:options.guard??guard};
  const {args,plan}=planCodexResume(id,original,cwd,{exact:true});
  const resumed=await timeCodexRestart('native_resume',()=>rpc.request('thread/resume',args,{mutation:true,timeout:remainingTime(options.deadline,15000),beforeSend:()=>checkProfileRead(observation)}));
  if(resumed.thread?.id!==id)throw new BridgeError('session_changed','恢复结果的线程 ID 与原会话不符，未投递。');
  const file=original.file??resumed.thread?.path;
  const current=await waitForSessionProfile(file,id,undefined,{...observation,missing:true});assertSessionProfileAvailable(current,'policy_verification_failed');
  observedResumedTier(resumed,current,original);
  const exact=original.settings.permissionProfile&&samePermission(current.settings.permissionProfile,original.settings.permissionProfile);
  if(!current.verified||!current.complete||!exact&&!samePermission(current.settings.permissionProfile,plan.permission))throw new BridgeError('policy_verification_failed','上次权限核验被中断，当前权限与原始或严格恢复方案不符，消息继续保留。');
  if(original.live&&(!exact||resumed.activePermissionProfile?.id!==original.live.activePermissionProfile?.id))
    throw new BridgeError('policy_verification_failed','上次重启后的实时权限或原生命名 profile 已改变，消息继续保留。');
  if((current.settingsOffset??0)<=(original.settingsOffset??0))throw new BridgeError('policy_verification_incomplete','上次恢复尚无新的权限落盘证据，等待安全冷恢复；消息继续保留。');
  for(const key of ['model','modelProvider','reasoningEffort','cwd','approvalPolicy','approvalsReviewer','runtimeWorkspaceRoots'])if(original.settings[key]!==undefined&&!isDeepStrictEqual(resumed[key],original.settings[key]))throw new BridgeError('policy_verification_failed','中断后的运行设置与原会话不符：'+key+'。');
  return{resumed,profile:current,policy:exact?{...plan.policy,source:'persisted',sandbox:current.settings.permissionProfile,unknown:[],narrowed:[],reason:undefined}:plan.policy};
}


export function planCodexResume(id:string,original:SessionProfile,cwd:string,options:{exact?:boolean}={}){
  assertSessionProfileAvailable(original,options.exact?'owned_profile_unverified':'profile_unavailable');
  if(original.verified&&!original.complete)throw new BridgeError('policy_verification_failed','原会话权限记录尚未写完，未恢复或投递。');
  const plan=permissionPlan(original),saved=original.settings,effort=typeof saved.reasoningEffort==='string'?{model_reasoning_effort:saved.reasoningEffort}:{},config={...('config' in plan.options?plan.options.config:{}),...effort};
  const args:Record<string,unknown>={threadId:id,excludeTurns:true,...plan.options,config,cwd:saved.cwd??cwd,approvalPolicy:plan.policy.approval,approvalsReviewer:plan.policy.reviewer};
  const candidate=sandboxCandidate(original);
  if(original.live||options.exact&&candidate){
    const active=original.live?.activePermissionProfile;
    delete args.sandbox;delete args.permissions;args.config={...original.livePermissionConfig,...effort};
    if(active?.id)args.permissions=active.id;
    else{
      const legacy=candidate,mode=legacy&&({readOnly:'read-only',workspaceWrite:'workspace-write',dangerFullAccess:'danger-full-access'} as Record<string,string>)[legacy.type];
      if(!mode)throw new BridgeError('profile_unavailable','实时权限缺少可精确保留的原生表示。');
      args.sandbox=mode;
      if(legacy.type==='workspaceWrite')Object.assign(args.config!,{sandbox_workspace_write:{writable_roots:legacy.writableRoots??[],network_access:legacy.networkAccess??false,exclude_tmpdir_env_var:legacy.excludeTmpdirEnvVar??false,exclude_slash_tmp:legacy.excludeSlashTmp??false}});
      if(legacy.type==='readOnly')Object.assign(args.config!,{sandbox_read_only:{network_access:legacy.networkAccess??false}});
    }
  }
  for(const key of ['model','modelProvider','runtimeWorkspaceRoots'])if(saved[key]!==undefined)args[key]=saved[key];
  const tier=knownTier(original);if(tier!==undefined)args.serviceTier=tier;
  if(options.exact&&(!original.verified||!original.complete||original.sessionId!==id||!args.cwd||typeof saved.model!=='string'||!saved.model||!knownEffort(saved.reasoningEffort)
    ||tier===undefined||saved.approvalPolicy===undefined||saved.approvalsReviewer===undefined
    ||!original.live&&!candidate&&(!saved.permissionProfile||!samePermission(saved.permissionProfile,plan.permission))))
    throw new RuntimeRecoveryHold('owned_profile_unverified','还没能确认后台 Codex 原来的模型、推理强度、服务档位和安全设置，为免换成别的设置，暂不恢复；消息已保留。');
  return{args,plan};
}


export function observedResumedTier(resumed:any,current:SessionProfile,original:SessionProfile):string|null|undefined{
  const expected=observedServiceTier(knownTier(original)),wire=observedServiceTier(resumed.serviceTier);
  const actual=wire===null&&current.verified&&current.complete?observedServiceTier(knownTier(current)):wire;
  if(expected!==undefined&&actual!==expected)throw new CodexServiceTierError({code:actual===undefined||actual===null?'service_tier_unverified':'service_tier_mismatch',saved:expected??undefined,...(typeof actual==='string'?{live:actual}:{})});
  if(wire===null&&typeof actual==='string')resumed.serviceTier=nativeServiceTier(actual);
  return actual;
}

function resumeAckFile(original:SessionProfile,ack:any):string{
  const id=original.sessionId;
  if(ack?.thread?.id!==id||ack.thread.status?.type==='notLoaded')
    throw new BridgeError('session_changed','原生恢复没有确认加载原会话，消息继续保留。');
  const file=ack.thread.path;
  if(typeof file!=='string'||!original.file||!sameDirectory(file,original.file))
    throw new BridgeError('policy_verification_failed','恢复回执没有指向原会话历史，消息继续保留。');
  return file;
}
function firstResumeAck(original:SessionProfile,ack:any,cwd:string){
  const {plan}=planCodexResume(original.sessionId,original,cwd,{exact:true});
  for(const key of ['model','modelProvider','reasoningEffort','cwd','approvalPolicy','approvalsReviewer','runtimeWorkspaceRoots']){
    if(original.settings[key]===undefined||!isDeepStrictEqual(ack[key],original.settings[key]))
      throw new BridgeError('policy_verification_failed','恢复回执未核验原会话设置：'+key+'。');
  }
  const active=original.live?.activePermissionProfile??original.activePermission??null,returned=ack.activePermissionProfile;
  if((returned?.id??null)!==(active?.id??null)||(returned?.extends??null)!==(active?.extends??null))
    throw new BridgeError('policy_verification_failed','恢复回执未核验原生命名权限，消息继续保留。');
  return {plan};
}

export function recordedTakeoverModelSettings(original:SessionProfile,current:SessionProfile):SessionProfile{
  const values=Object.fromEntries(['model','reasoningEffort','serviceTier'].filter(key=>current.settings[key]!==undefined).map(key=>[key,current.settings[key]]));
  const settings={...original.settings,...values};
  const collaboration=original.settings.collaborationMode,mirrored=collaboration?.settings;

  const collaborationMode=mirrored?{...collaboration,settings:{...mirrored,
    ...(Object.hasOwn(mirrored,'model')?{model:settings.model}:{}),
    ...(Object.hasOwn(mirrored,'reasoning_effort')?{reasoning_effort:settings.reasoningEffort}:{})}}:collaboration;
  return {...original,settings:{...settings,...(collaboration?{collaborationMode}:{})},
    ...(Object.hasOwn(values,'serviceTier')?{appliedServiceTier:current.appliedServiceTier}:{}),
    ...(original.live?{live:{...original.live,...values}}:{})};
}

export function planTakenOverCodexResume(id:string,original:SessionProfile,current:SessionProfile,cwd:string){
  const profile=recordedTakeoverModelSettings(original,current);
  return {...planCodexResume(id,profile,cwd,{exact:true}),profile};
}

function takenOverModelSettings(original:SessionProfile,ack:any,current:SessionProfile):SessionProfile{
  const tier=ack.serviceTier===null?knownTier(current):ack.serviceTier;
  if(!['model','reasoningEffort'].every(key=>isDeepStrictEqual(ack[key],current.settings[key]))
    ||observedServiceTier(tier)===undefined||observedServiceTier(tier)!==observedServiceTier(knownTier(current)))
    throw new BridgeError('takeover_profile_unverified','接手窗口的模型设置尚未在原会话历史中得到确认，消息继续保留。');
  return recordedTakeoverModelSettings(original,current);
}


export async function materializeCodexResumeSettings(rpc:RpcClient,original:SessionProfile,ack:any,cwd:string,guard:()=>void,options:SessionProfileReadOptions={}):Promise<void>{
  const id=original.sessionId,file=resumeAckFile(original,ack),{plan}=firstResumeAck(original,ack,cwd);
  await persistedAfter(rpc,id,file,original.offset,{approvalPolicy:plan.policy.approval},{...options,guard});
}


export async function verifyCodexResumeAck(original:SessionProfile,ack:any,options:SessionProfileReadOptions&{
  cwd:string;guard?:()=>void;requireFreshSettings?:boolean;adoptLiveModelSettings?:true;
}):Promise<{profile:SessionProfile;policy:SessionPolicy}>{
  const id=original.sessionId,file=resumeAckFile(original,ack);
  options.guard?.();
  const current=await readAppliedSessionSettings(file,id,options.requireFreshSettings?original.offset:undefined,{...options,missing:true});
  const expected=options.adoptLiveModelSettings?takenOverModelSettings(original,ack,current):original;
  const {plan}=firstResumeAck(expected,ack,options.cwd);
  await verifyRestartProfileCurrent(expected,{exact:true,current});
  options.guard?.();
  observedResumedTier(ack,current,expected);
  return {profile:current,policy:{...plan.policy,source:'persisted',sandbox:current.settings.permissionProfile,unknown:[],narrowed:[],reason:undefined}};
}


export async function resumeSession(rpc:RpcClient,id:string,options:SessionProfileReadOptions&{file?:string;home?:string;cwd:string;profile?:SessionProfile;verify?:boolean;beforeResume?:()=>void;writeAheadResume?:()=>void;onResponse?:()=>void;onResumed?:(thread:any)=>void}):Promise<{resumed:any;policy:SessionPolicy;profile:SessionProfile}>{

  const beforeAck={deadline:options.deadline,signal:options.signal};
  const original=options.profile??await waitForSessionProfile(options.file??(options.home?sessionFile(options.home,id):undefined),id,undefined,beforeAck),saved=original.settings;
  const {args,plan}=planCodexResume(id,original,options.cwd,{exact:!!options.beforeResume});
  let resumed:any;
  try{resumed=await timeCodexRestart('native_resume',()=>{
    checkProfileRead(beforeAck);

    return rpc.request('thread/resume',args,{timeout:remainingTime(options.deadline,30000),mutation:!!options.beforeResume,beforeSend:options.beforeResume,writeAhead:options.writeAheadResume,onResponse:options.onResponse});
  });}
  catch(error){if(plan.policy.unknown.includes('filesystem')&&/sandbox helper|codex-linux-sandbox|failed to load AGENTS/i.test(String((error as Error).message)))throw new BridgeError('policy_unknown_unstartable','原会话权限未知，原生宿主无法在禁止读取的策略下初始化。消息继续保留；请在正常窗口明确设置权限并完成一次交互后重试。');throw error;}
  if(resumed.thread?.id!==id)throw new BridgeError('session_changed','恢复结果的线程 ID 与原会话不符，未投递。');
  options.onResumed?.(resumed.thread);
  for(const key of ['model','modelProvider','reasoningEffort','cwd','approvalPolicy','approvalsReviewer','runtimeWorkspaceRoots'])if(saved[key]!==undefined&&!isDeepStrictEqual(resumed[key],saved[key]))throw new BridgeError('policy_verification_failed','宿主未保留原会话的 '+key+'，已暂停投递。');
  const file=options.file??resumed.thread.path??original.file;
  let current=await waitForSessionProfile(file,id,undefined,{...options,missing:true});assertSessionProfileAvailable(current,'policy_verification_failed');current=await verifyResumedTier(rpc,id,original,resumed,current,file,options);
  if(options.verify===false)return{resumed,policy:plan.policy,profile:original};
  if(typeof file!=='string'||!file)throw new BridgeError('policy_verification_failed','无法读取原生权限生效证据，已暂停投递。');
  const candidate=original.live?.activePermissionProfile?.id?undefined:sandboxCandidate(original);
  const settings:Record<string,unknown>={approvalPolicy:plan.policy.approval};
  for(const key of ['collaborationMode','disabledPluginIds'])if(saved[key]!==undefined)settings[key]=saved[key];

  if(candidate)settings.sandboxPolicy=candidate;
  options.guard?.();
  current=await persistedAfter(rpc,id,file,current.offset,settings,options);
  if(original.live){
    if(!samePermission(current.settings.permissionProfile,original.settings.permissionProfile)||resumed.activePermissionProfile?.id!==original.live.activePermissionProfile?.id)throw new BridgeError('policy_verification_failed','重启后的实时权限或原生命名 profile 已改变，已暂停投递。');
    return{resumed,profile:current,policy:{...plan.policy,source:'persisted',sandbox:current.settings.permissionProfile,unknown:[],narrowed:[],reason:undefined}};
  }
  if(candidate&&samePermission(current.settings.permissionProfile,original.settings.permissionProfile)){
    const policy={...plan.policy,source:'persisted' as const,sandbox:current.settings.permissionProfile,narrowed:[],...(plan.policy.unknown.length?{reason:'policy_partial' as const}:{reason:undefined})};return{resumed,policy,profile:current};
  }
  if(candidate&&!samePermission(current.settings.permissionProfile,plan.permission)){
    if(options.beforeResume)throw new BridgeError('policy_verification_failed','恢复后 Codex 报告的权限设置和原来的不一致，为安全起见暂停投递；消息已保留（运行 nxbridge status 查看）。');

    options.guard?.();
    const repaired=await rpc.request('thread/resume',args,{timeout:remainingTime(options.deadline,30000),mutation:!!options.beforeResume,beforeSend:()=>checkProfileRead(options)});if(repaired.thread?.id!==id)throw new BridgeError('session_changed','重新核对时 Codex 会话已经变了，消息没有送出。');
    current=await waitForSessionProfile(file,id,undefined,{...options,missing:true});assertSessionProfileAvailable(current,'policy_verification_failed');current=await persistedAfter(rpc,id,file,current.offset,{approvalPolicy:plan.policy.approval},options);
    current=await verifyResumedTier(rpc,id,original,repaired,current,file,options);
  }
  if(!samePermission(current.settings.permissionProfile,plan.permission)||current.settings.approvalPolicy!==undefined&&!isDeepStrictEqual(current.settings.approvalPolicy,plan.policy.approval)||current.settings.approvalsReviewer!==undefined&&!isDeepStrictEqual(current.settings.approvalsReviewer,plan.policy.reviewer))throw new BridgeError('policy_verification_failed','无法核验不放宽权限的恢复结果，已暂停投递。');
  return{resumed,policy:plan.policy,profile:current};
}
