





import {hostLabel,type Host} from '../../types.js';
import {launchFailureText,memberRecoveryHostingLines,recoveryAutoWait,recoveryOwnsLaunchStep,stripStatusSelfPointer,type StatusProblem} from '../../integration/room-copy.js';
import {providerStatusCause} from '../../hosts/codex/codex-model-request.js';
import {CLAUDE_BACKGROUND_NOTICE} from '../../hosts/claude/claude-capability.js';
import type {OutageLedgerIssue} from '../../broker/broker-outage.js';
import {visibleStatusProblems} from '../../shared/status-visibility.js';

const DIAGNOSTIC_EVIDENCE_TEXT={
  runtimeDriftStep:(buildId?:string)=>({
    zh:`等各窗口的工作都结束后，在独立终端运行 node "<发布目录>/nxbridge.mjs" uninstall（<发布目录> 例如重新下载并解压的同版本${buildId?'（'+buildId+'）':''}发布包）；看到卸载全部成功后，再运行 node "<发布目录>/nxbridge.mjs" setup 重装。配置和消息记录都会保留。也可以直接换装另一个版本：nxbridge update --from <那个版本的发布目录>。`,
    en:`After work in all windows finishes, use an intact publish directory in an independent terminal (eg a freshly downloaded and extracted release package of the same version${buildId?'; installed build '+buildId:''}): run \`node "<publish directory>/nxbridge.mjs" uninstall\`; only after uninstall fully succeeds, run \`node "<publish directory>/nxbridge.mjs" setup\`. Configuration and message history are kept. Alternatively, install a different verified build with \`nxbridge update --from <publish directory>\`.`,
  }),
  repairRecordOnly:{
    zh:'有进程归属记录读不出来，拿不到可以核对的进程信息。',
    en:'Some custody records cannot be verified and yielded no process identity.',
  },
  repairRecordAccess:{
    zh:'不要删这些记录；用原来运行 nxbridge 的系统账户检查这些文件能不能读，权限被改过就改回去。',
    en:'Keep the files. Check their read access under the original OS account and restore the original permissions if changed.',
  },
  custodyUnverified:(zhDetails:string,enDetails:string)=>({
    zh:`${zhDetails}；nxbridge 不会仅凭这些信息结束任何进程`,
    en:`Custody facts without a PID remain unverified (${enDetails}); no process is stopped on the basis of these facts.`,
  }),
  outageBusy:{zh:'中断记录正被占用，稍后会自动重读；在这之前，服务中断后的自动提醒是否已发出暂时没法确认。',en:'outage ledger busy; normal observation retries; recovery-notice claim unverified meanwhile'},
  outageUnreadable:(file:string)=>({
    zh:`中断记录读不出来（${file}）。原文件保留着；服务中断后给各窗口的自动提醒先停发，普通消息不受影响。`,
    en:`The outage ledger is unreadable (${file}). It is kept in place. Automatic recovery notices are withheld; ordinary messages are unaffected.`,
  }),
  outageBootstrap:{
    zh:'协调器确认没在运行。想现在恢复服务，在独立终端运行 nxbridge bootstrap；它不会修复这份中断记录。',
    en:'The broker is verified offline. To restore service now, run nxbridge bootstrap in an independent terminal. This does not repair the outage ledger.',
  },
  outageAccess:{
    zh:'用原来运行 nxbridge 的系统账户检查这个文件能不能读；权限被改过就改回去，之后会自动重读。',
    en:'Check file read access from the original OS account. If permissions changed, restore the original permissions; normal observation will retry.',
  },
  outagePreserve:{
    zh:'不要删除这个文件，也不要用旧副本覆盖。自动提醒一直恢复不了的话，把文件路径和这次诊断结果报告给 nxbridge 维护者。',
    en:'Keep this file in place. Do not delete it or overwrite it with an older copy. Give the path and diagnostic result to the maintainer if automatic recovery remains unavailable.',
  },
  geminiMissing:(executable?:string)=>({
    zh:executable?`找不到配置里指定的 Gemini 程序（${executable}）。`:'没有找到 Gemini 的 agy 程序。',
    en:executable?`The configured Gemini native executable is missing (${executable}).`:'The Gemini native agy executable was not found.',
  }),
  geminiCommandMissing:(entry:string)=>({
    zh:`找不到 hosts.agy.command 指定的程序（${entry}）；这项设置优先于 hosts.agy.binary，所以只改 binary 不起作用。`,
    en:`The entry selected by hosts.agy.command was not found (${entry}). This setting overrides hosts.agy.binary.`,
  }),
  geminiCommandManaged:{
    zh:'想改用官方 agy：在独立终端运行 nxbridge config unset hosts.agy.command；之后还找不到的话，安装官方 agy，或用 hosts.agy.binary 指定它的位置。',
    en:'To use the native agy executable, run nxbridge config unset hosts.agy.command in an independent terminal. If the native executable is still missing, install the official agy CLI or set hosts.agy.binary.',
  },
  geminiEntryUser:(file:string,key:string)=>({
    zh:`把 ${file} 里的 ${key} 改成能运行的程序路径，改完运行 nxbridge reload。`,
    en:`Set ${key} in ${file} to a valid entry. Run nxbridge reload after editing.`,
  }),
  geminiCommandSourceUnknown:{
    zh:'运行 nxbridge config get hosts.agy.command 看这项设置从哪来：自己写在 config.toml 里的，就去改 config.toml；nxbridge 自动保存的，在独立终端运行 nxbridge config unset hosts.agy.command，改用官方 agy。',
    en:'Run nxbridge config get hosts.agy.command to find its source. Edit config.toml for a handwritten setting. For a managed setting, run nxbridge config unset hosts.agy.command in an independent terminal to use the native agy executable.',
  },
  geminiInstall:{
    zh:'安装官方 agy，或在独立终端运行 nxbridge config set hosts.agy.binary <程序完整路径> 指定已装好的 agy。',
    en:'Install the official agy CLI, or point nxbridge to its installed executable with nxbridge config set hosts.agy.binary <absolute path> in an independent terminal.',
  },
  geminiVersionUnverified:{
    zh:'Gemini（没能核对 agy 的版本）',
    en:'Gemini (native executable version unverified)',
  },
  geminiRosterUnavailable:{
    zh:'Gemini（读不到房间成员名单，没法确认有没有 Gemini 成员）',
    en:'Gemini (roster unavailable; room membership unverified)',
  },
};

export interface DoctorIssue {
  severity:'error'|'warning'|'info';
  area:string;
  code:string;
  zh:string;
  en:string;
  step_zh?:string;
  step_en?:string;
  command?:string;
}

export interface UncheckedItem {
  section:string;
  zh:string;
  en:string;
}

export interface DiagnosticVerdict {
  ok:boolean;
  status:'ok'|'partial'|'issues';
  summary_zh:string;
  summary_en:string;
  unchecked:UncheckedItem[];
  issues:DoctorIssue[];
}

export interface RepairVerdictItem {
  severity:'error'|'warning'|'info';
  zh:string;
  en:string;
}

export interface RepairVerdict {
  ok:boolean;
  action_needed:boolean;
  summary_zh:string;
  summary_en:string;
  next_command?:string;
  items:RepairVerdictItem[];
}




export const VERDICT_TEXT_TABLE={

  doctorOk:'All checked items OK.',

  doctorCurrentOk:(hooks:boolean)=>`Current-window checks OK (broker build/state${hooks?', Codex hooks':''}); full machine check: \`nxbridge doctor\`.`,

  doctorPartial:(unchecked:number)=>`Checked items OK; ${unchecked} unchecked.`,

  doctorIssues:(errors:number,warnings:number,unchecked:number)=>
    errors
      ?`Found ${errors} error(s)${warnings?`, ${warnings} warning(s)`:''}${unchecked?`, ${unchecked} unchecked`:''}.`
      :`Found ${warnings} warning(s), no errors${unchecked?`, ${unchecked} unchecked`:''}.`,

  repairServing:(pid:number)=>`Broker serving (PID ${pid}); no repair needed.`,

  repairOffline:'Broker offline (idle); starts on demand; no repair needed.',

  repairStarting:'Broker is starting (transient); re-check shortly; no repair needed.',

  doctorBrokerInspectFirst:'Broker issue found; run `nxbridge repair` first to verify ownership before applying.',

  repairFixable:'Fixable broker/legacy process issue(s) found; run `nxbridge repair --apply`.',

  repairUnverifiedOnly:(count:number,killCommand?:string)=>`${count} process(es) not verified as nxbridge's; not stopped. User: end them if not needed${killCommand?` (${killCommand})`:''}, then run \`nxbridge repair --apply\`.`,

  repairStateUnverified:'Broker state unverifiable; nothing force-stopped. Re-run `nxbridge repair` later.',

  repairApplied:'Broker repair completed.',

  repairNoop:'No repair needed.',

  repairFailed:(code:string,message:string)=>`Repair failed (${code}): ${message}`,

  memberRepairFixable:(peerId:string,count:number)=>`Member ${peerId} has ${count} removable runtime(s); run \`nxbridge repair --member ${peerId} --apply\`.`,

  memberRepairHeld:(peerId:string,count:number)=>`Member ${peerId} has ${count} unverified runtime(s) kept untouched.`,

  memberRepairClean:(peerId:string)=>`Member ${peerId} has no extra runtimes; no repair needed.`,

  memberRepairCompleted:(peerId:string)=>`Member ${peerId} runtime repair completed.`,

  memberRemovableItem:(count:number,pids:readonly number[])=>`${count} removable runtime(s)${pids.length?` (PID ${pids.join(', ')})`:''}`,

  memberHeldItem:(count:number,pids:readonly number[])=>`${count} runtime(s) kept untouched due to unverified endpoint ownership${pids.length?` (PID ${pids.join(', ')})`:''}`,

  repairErrorItem:(code:string,msg:string)=>`error (${code}): ${msg}`,

  repairStoppedOwnerItem:(pid:number)=>`stopped previous owner broker (PID ${pid})`,

  repairStoppedLegacyItem:(pids:readonly number[])=>`stopped legacy broker(s) (PID ${pids.join(', ')})`,

  brokerStartingItem:'broker is starting (transient); re-check shortly',

  brokerAbnormalItem:(state:string,ipcError?:string)=>`broker state=${state}${ipcError?` (${ipcError})`:''}`,

  brokerTokenInvalidItem:'broker IPC token invalid (ipc_token_invalid)',

  brokerOwnerRecoveryItem:(pid:number,verified:boolean)=>`lock owner PID ${pid} (${verified?'verified, auto-cleanable':'unverified, not auto-stopped'})`,

  brokerVerifiedLegacyItem:(count:number,pids:readonly number[])=>`${count} verified legacy broker(s) (PID ${pids.join(', ')})`,

  brokerUnverifiedLegacyItem:(count:number,detail:string)=>`${count} unverified legacy candidate(s) (${detail})`,

  geminiUnprobed:'Gemini (agy binary not probed by doctor)',

  doctorAdvisories:(count:number)=>` ${count} informational item(s).`,

  configLoadFailed:(msg:string)=>`config load failed: ${msg}`,

  stepFixConfig:'Fix the config file at the location named in the error; nxbridge reloads it automatically after save.',

  configWarning:(msg:string)=>`config warning: ${msg}`,

  notInstalled:'nxbridge installation not recorded.',

  uninstalled:'nxbridge is uninstalled/disabled.',

  managedFilesDrift:(count:number)=>`${count} managed file(s) missing or modified.`,

  stepManagedFilesModified:'Modified files block update: user deletes them if the edits are not needed, then runs `nxbridge update` (missing files are restored).',

  runtimeNotIndependent:'independent runtime directory not active.',

  runtimeMismatchCurrent:(running:string,disk:string)=>`running broker (${running}) differs from disk (${disk}).`,

  runtimeMismatchGlobal:'running broker build differs from installed disk build.',

  runtimeDrift:(detail:string)=>`runtime drift: ${detail}`,

  windowsHelperUnprepared:'Windows native identity helper not prepared.',

  nodeRuntimeIssue:(reason:string)=>`Node runtime issue: ${reason}`,

  nodeReasonMissing:'recorded Node path no longer exists',

  nodeReasonUnsupported:(version:string)=>`Node version unsupported (${version})`,

  nodeReasonPathChanged:'Node installation path changed',

  ipcTokenMissing:'local IPC token file missing; recreated automatically on next broker start.',

  outageLedgerIssue:(msg:string)=>`outage ledger issue: ${msg}`,

  backgroundLaunchFailed:(msg:string)=>`last background launch failed: ${msg}`,

  launchSelectionError:(host:string,msg:string)=>`${host} launch entry check failed: ${msg}`,

  stepFixLaunchEntry:(host:string)=>`Verify the launch entry runs \`--version\`, or set \`nxbridge config set hosts.${host}.binary <full-path>\`.`,

  claudeBypassConsentRequired:(dir:string)=>`background Claude bypass mode requires one-time native consent${dir?` (${dir})`:''}.`,

  stepClaudeBypassConsent:'Tell user: in an independent terminal, with CLAUDE_CONFIG_DIR set to that config dir if non-default, run `claude --dangerously-skip-permissions` once, accept the prompt, then `/exit` (background Claude only).',

  claudeAutonomyUnreadable:(dir:string)=>`unable to read or parse Claude user settings${dir?` (${dir})`:''}.`,

  stepFixClaudeSettings:'Inspect and fix settings.json / .claude.json in that Claude config directory and retry.',

  claudeAutonomyBlocked:(code:string,msg:string)=>`Claude background autonomy blocked (${code}): ${msg}`,

  pluginCacheLag:(host:string,cache:string,native:string)=>`${host} plugin cache (${cache}) differs from native inventory at last update (${native}); no impact.`,

  stepPluginCacheLag:'Optional: once this install\'s registered Codex processes have exited, re-run `nxbridge update` (plugin must stay enabled).',

  codexRegistrationIssue:(code:string,msg:string)=>`Codex registration (${code}): ${msg}`,

  codexRegistrationState:(state:string)=>`Codex registration state: ${state}.`,

  claudePluginMissing:'nxbridge plugin not found in Claude.',

  claudePluginDisabled:'nxbridge plugin disabled in Claude.',

  stepEnableClaudePlugin:'Tell user: in Claude, `/plugin` -> re-enable nxbridge, then `/reload-plugins` (or reopen the Claude window).',

  codexPluginMissing:'nxbridge plugin not found in Codex.',

  codexPluginDisabled:'nxbridge plugin disabled in Codex.',

  stepEnableCodexPlugin:'Re-enable nxbridge plugin in Codex.',

  codexHooksUntrusted:(count:number,where:string)=>`Codex${where} has ${count} disabled/untrusted nxbridge hook(s).`,

  stepTrustCodexHooks:'Open `/hooks` in Codex and trust nxbridge.',

  codexMcpMissing:'Codex did not report nxbridge MCP server.',

  stepCheckCodexMcp:'Verify nxbridge plugin enabled in Codex, then restart the Codex windows that use this config home.',

  brokerDegraded:(stages:string)=>`broker degraded stage(s): ${stages}`,

  transportIncident:(code:string,msg:string)=>`incident ${code}: ${msg}`,

  codexIdentityIssue:(msg:string)=>`Codex identity issue: ${msg}`,

  runtimeDuplicates:(memberId:string,count:number)=>`managed member ${memberId} has ${count} duplicate runtime(s).`,

  profileWarning:(msg:string)=>`profile warning: ${msg}`,

  memberLaunchFailed:(host:string,name:string,code:string)=>`${host} "${name}" launch failed (${code}).`,

  memberRecoveryHosting:(memberId:string,msg:string)=>`member ${memberId} recovery/hosting: ${msg}`,

  retirementPending:(peerId:string,pids:readonly number[])=>`retired member ${peerId} pending cleanup${pids.length?` (PID ${pids.join(', ')})`:''}.`,

  stepRetire:(cmd:string)=>`Run \`${cmd}\` to re-verify cleanup.`,

  nativeLaunchIntent:(peerId:string)=>`member ${peerId} has unsettled native launch intent.`,

  processStateUnknown:(count:number)=>`${count} owned process record(s) in unknown state.`,

  managedRuntimeIssue:(id:string,reason:string)=>`managed runtime ${id}: ${reason}.`,

  loopbackProxy:(host:string,pid:number,variable:string)=>`${host} PID ${pid} loopback proxy ${variable}.`,

  claudeBackgroundUnavailable:()=>`Cannot start background Claude on this machine. Foreground Claude collaboration remains available.`,

  platformUnsupported:(platform:string)=>`platform compatibility warning: ${platform}`,

  hostCompatIssue:(host:string,status:string,entry?:string,err?:string)=>`${host} compatibility ${status}${entry?` (${entry})`:''}${err?`: ${err}`:''}.`,

  stepUpgradeHost:(host:string,tested:string)=>`Upgrade ${host} to a tested version (${tested}) or newer.`,

  stepRunCommand:(cmd:string)=>`Run \`${cmd}\`.`,

  stepSetupReenable:'Run `nxbridge setup` to re-enable.',

  stepUpdateOrdinaryTerminal:'Run `nxbridge update` in an independent terminal (outside Claude/Codex/Gemini).',

  stepBootstrapOrdinaryTerminal:'Run `nxbridge bootstrap` in an independent terminal (outside Claude/Codex/Gemini).',

  stepRunRepairPreview:'Run `nxbridge repair` to verify ownership and inspect the repair plan.',

  stepRecheckBroker:'Usually turns to serving shortly by itself; no action needed.',

  sections:{

    elevated:'elevation check',

    installation:'installation record',

    runtime:'runtime directory',

    windowsHelper:'Windows identity helper',

    controlProcesses:'control processes',

    outageLedger:'outage ledger',

    launches:'host launch config',

    configuration:'configuration',

    codexRegistration:'Codex registration',

    pluginCaches:'plugin caches',

    processes:'owned process audit',

    managedRuntimes:'managed runtimes',

    background:'background state',

    ownedEnvironment:'owned environment',

    codexVersion:'Codex version',

    claudeVersion:'Claude version',

    claudePlugin:'Claude plugin list',

    bridge:'live broker status',

    codexCapabilities:'Codex capabilities & hooks',

    claudeBackground:'Claude background capability',

    broker:'broker process probe',

    hooks:'current pair Codex hooks',
  },
} as const;

const BROKER_STATE_ZH:Record<string,string>={
  serving:'运行中',offline:'未运行',conflict:'锁与监听进程冲突',starting:'启动中',
  degraded:'异常降级',unreachable:'持锁但无响应',legacy:'旧版协调器仍在运行',unknown:'状态无法核验',
};


const IPC_ERROR_ZH:Record<string,string>={
  ENOENT:'找不到通信入口',ECONNREFUSED:'连接被拒绝',ECONNRESET:'连接被中断',EPIPE:'连接被中断',ETIMEDOUT:'没有响应',timeout:'没有响应',broker_timeout:'没有响应',
  EACCES:'没有访问权限',EPERM:'没有访问权限',ipc_token_invalid:'本地通信令牌无效',broker_generation_unknown:'没有返回可核验的身份',
};

const LEGACY_REASON_ZH:Record<string,string>={
  broker_resource_in_use:'仍占用协调器文件',
  broker_resource_unverified:'无法确认它是否占用协调器文件',
  broker_legacy_unverified:'无法确认是 nxbridge 的旧协调器',
  process_owned_by_user:'已交给你自己的窗口使用',
};
const legacyReasonZh=(reason:unknown)=>{
  const text=String(reason??'');
  return LEGACY_REASON_ZH[text]??(/^[a-z][a-z0-9_]*$/i.test(text)?'无法确认归属':clipText(text,80));
};
const PIDLESS_CUSTODY_REASON_ZH:Record<string,string>={
  broker_resource_in_use:'协调器文件仍被占用，查不到是哪个进程',
  broker_resource_unverified:'没法确认协调器文件是否还被占用',
  broker_legacy_unverified:'有旧协调器记录没法核实',
  unknown:'有归属没法核实',
};
const pidlessCustodyReasonZh=(reason:unknown)=>{
  const text=String(reason??'');
  return PIDLESS_CUSTODY_REASON_ZH[text]??(/^[a-z][a-z0-9_]*$/i.test(text)?PIDLESS_CUSTODY_REASON_ZH.unknown!:clipText(text,80));
};
const killCommand=(pids:readonly number[])=>process.platform==='win32'
  ?pids.map(pid=>`taskkill /PID ${pid} /T /F`).join('；')
  :`kill ${pids.join(' ')}`;

const REPAIR_TRANSIENT_CODES=new Set(['broker_owner_unverified','broker_owner_changed','broker_start_pending','broker_startup_busy','restart_in_progress','timeout']);


const DEDUPED_ISSUE_CODES=new Set(['codex_plugin_missing','codex_plugin_disabled']);
const samePath=(a:string,b:string)=>{
  const norm=(value:string)=>{const text=value.replace(/\\/g,'/').replace(/\/+$/,'');return process.platform==='win32'?text.toLowerCase():text;};
  return norm(a)===norm(b);
};

const DOCTOR_POINTER=/nxbridge doctor(?!\s*--(?:json|current))/;




export function stripDoctorSelfPointer(text:string|undefined):string|undefined{
  if(!text)return undefined;
  if(!DOCTOR_POINTER.test(text))return text.trim()||undefined;
  const source=text.replace(/[（(][^（）()]*nxbridge doctor[^（）()]*[）)]/g,'');
  const parts:{text:string;sep:string}[]=[];
  let depth=0,buffer='';
  for(const ch of source){
    if(ch==='（'||ch==='(')depth++;
    else if(ch==='）'||ch===')')depth=Math.max(0,depth-1);
    if(depth===0&&'，；。：,;'.includes(ch)){parts.push({text:buffer,sep:ch});buffer='';}
    else buffer+=ch;
  }
  if(buffer)parts.push({text:buffer,sep:''});
  const kept:typeof parts=[];
  for(const part of parts){
    if(DOCTOR_POINTER.test(part.text)){

      const previous=kept[kept.length-1];
      if(previous&&(previous.sep==='：'&&/^\s*nxbridge doctor\s*$/.test(part.text)||/的话\s*$/.test(previous.text)))kept.pop();
      continue;
    }
    if(part.text.trim())kept.push(part);
  }
  if(!kept.length)return undefined;
  kept[0]={...kept[0]!,text:kept[0]!.text.replace(/^\s*(?:或者|或)\s*/,'')};
  const out=kept.map(part=>part.text+part.sep).join('').trim().replace(/[，；：,;]+$/,'。');
  return out||undefined;
}

const SECTION_ZH:Record<keyof typeof VERDICT_TEXT_TABLE.sections,string>={
  elevated:'管理员权限状态',
  installation:'安装记录',
  runtime:'运行目录',
  windowsHelper:'Windows 身份助手',
  controlProcesses:'控制进程记录',
  outageLedger:'中断账本',
  launches:'宿主启动配置',
  configuration:'配置文件',
  codexRegistration:'Codex 插件注册',
  pluginCaches:'插件缓存清单',
  processes:'自有进程记录',
  managedRuntimes:'托管运行时',
  background:'后台启动状态',
  ownedEnvironment:'代理与环境检查',
  codexVersion:'Codex 版本',
  claudeVersion:'Claude 版本',
  claudePlugin:'Claude 插件清单',
  bridge:'运行中的协调器状态',
  codexCapabilities:'Codex 能力与 hooks',
  claudeBackground:'Claude 后台能力',
  broker:'协调器进程检查',
  hooks:'当前配对 Codex hooks',
};
const CODEX_CHECK_LABELS:Record<string,{zh:string;en:string}>={
  'config/read':{zh:'读取配置',en:'configuration'},
  'configRequirements/read':{zh:'读取配置要求',en:'configuration requirements'},
  'hooks/list':{zh:'hooks 列表',en:'hook list'},
  'mcpServerStatus/list':{zh:'MCP 状态',en:'MCP status'},
  'plugin list':{zh:'插件列表',en:'plugin list'},
};

const clipText=(value:unknown,max=160)=>{
  const text=String(value??'').replace(/\s+/g,' ').trim();
  return text.length>max?text.slice(0,max-1)+'…':text;
};

const sectionError=(value:unknown):string|undefined=>
  value&&typeof value==='object'&&!Array.isArray(value)&&typeof (value as {error?:unknown}).error==='string'
    ?(value as {error:string}).error:undefined;


export function buildRepairVerdict(result:any,options:{fromDoctor?:boolean}={}):RepairVerdict{
  if(result&&typeof result==='object'&&typeof result.peer_id==='string'&&Array.isArray(result.runtimes)){
    const peerId=result.peer_id as string;
    const runtimes=result.runtimes as {id:string;pid:number|null;retained:boolean;exit_recorded:boolean;retirement_hold?:string}[];
    const removable=runtimes.filter(r=>!r.retained&&!r.exit_recorded&&!r.retirement_hold);
    const held=runtimes.filter(r=>!r.retained&&!r.exit_recorded&&Boolean(r.retirement_hold));
    const items:RepairVerdictItem[]=[];
    if(removable.length){
      const pids=removable.map(r=>r.pid).filter((pid):pid is number=>Number.isSafeInteger(pid));
      items.push({
        severity:'warning',
        zh:`${removable.length} 个可清理的旧运行时${pids.length?`（PID：${pids.join('、')}）`:''}`,
        en:VERDICT_TEXT_TABLE.memberRemovableItem(removable.length,pids),
      });
    }
    if(held.length){
      const pids=held.map(r=>r.pid).filter((pid):pid is number=>Number.isSafeInteger(pid));
      items.push({
        severity:'warning',
        zh:`${held.length} 个旧运行时的监听归属无法核验，已保留未动${pids.length?`（PID：${pids.join('、')}）`:''}`,
        en:VERDICT_TEXT_TABLE.memberHeldItem(held.length,pids),
      });
    }
    if(result.preview){
      if(removable.length){
        const cmd=`nxbridge repair --member ${peerId} --apply`;
        return{ok:false,action_needed:true,summary_zh:`成员 ${peerId} 存在 ${removable.length} 个可清理的旧运行时。`,summary_en:VERDICT_TEXT_TABLE.memberRepairFixable(peerId,removable.length),next_command:cmd,items};
      }
      if(held.length)return{ok:false,action_needed:false,summary_zh:`成员 ${peerId} 有 ${held.length} 个旧运行时归属无法核验，已保留未动；无需运行 --apply。`,summary_en:VERDICT_TEXT_TABLE.memberRepairHeld(peerId,held.length),items};
      return{ok:true,action_needed:false,summary_zh:`成员 ${peerId} 没有多余的旧运行时，无需修复。`,summary_en:VERDICT_TEXT_TABLE.memberRepairClean(peerId),items};
    }
    if(held.length)return{ok:false,action_needed:false,summary_zh:`已处理成员 ${peerId} 可核验的旧运行时，仍有 ${held.length} 个无法核验的运行时保留未动。`,summary_en:VERDICT_TEXT_TABLE.memberRepairHeld(peerId,held.length),items};
    return{ok:true,action_needed:false,summary_zh:`成员 ${peerId} 的旧运行时已清理完成。`,summary_en:VERDICT_TEXT_TABLE.memberRepairCompleted(peerId),items};
  }

  const broker=result?.broker??{};
  const state=typeof broker.state==='string'?broker.state:'unknown';
  const stateZh=BROKER_STATE_ZH[state]??state;
  const items:RepairVerdictItem[]=[];

  if(result?.preview===false){
    if(result.error){
      const msg=clipText(result.message??result.error);

      const transient=REPAIR_TRANSIENT_CODES.has(String(result.error));
      items.push({severity:'error',zh:`原因：${msg}`,en:VERDICT_TEXT_TABLE.repairErrorItem(String(result.error),msg)});
      return{ok:false,action_needed:true,summary_zh:transient?'协调器修复没有完成，稍后再试一次。':'协调器修复没有完成。',summary_en:VERDICT_TEXT_TABLE.repairFailed(String(result.error),msg),next_command:transient?'nxbridge repair --apply':'nxbridge repair',items};
    }
    if(result.stopped?.owner?.pid)items.push({severity:'info',zh:`已停止异常持锁协调器（PID ${result.stopped.owner.pid}）`,en:VERDICT_TEXT_TABLE.repairStoppedOwnerItem(result.stopped.owner.pid)});
    if(Array.isArray(result.legacyStopped)&&result.legacyStopped.length){
      const pids=result.legacyStopped.map((v:any)=>v.pid).filter(Number.isSafeInteger);
      items.push({severity:'info',zh:`已停止旧协调器（PID ${pids.join('、')}）`,en:VERDICT_TEXT_TABLE.repairStoppedLegacyItem(pids)});
    }
    if(result.repaired){
      const pidNote=broker.serving?.pid?`（当前 PID ${broker.serving.pid}）`:'';
      return{ok:true,action_needed:false,summary_zh:`协调器修复完成，当前状态：${stateZh}${pidNote}。`,summary_en:VERDICT_TEXT_TABLE.repairApplied,items};
    }
    const pidNote=broker.serving?.pid?`（PID ${broker.serving.pid}）`:'';
    return{ok:true,action_needed:false,summary_zh:`没有需要修复的问题，协调器当前状态：${stateZh}${pidNote}。`,summary_en:VERDICT_TEXT_TABLE.repairNoop,items};
  }


  const verifiedLegacy:any[]=Array.isArray(result?.legacy?.verified)?result.legacy.verified:[];
  const unverifiedLegacy:any[]=Array.isArray(result?.legacy?.unverified)?result.legacy.unverified:[];
  const ownerRecovery=result?.ownerRecovery as {pid?:number;verified?:boolean}|undefined;
  const ipcError=typeof broker.ipcError==='string'?broker.ipcError:undefined;
  const lockHeld=broker.lock?.state==='held';
  const abnormalState=state!=='serving'&&state!=='offline';
  const tokenBroken=ipcError==='ipc_token_invalid';
  const transientStarting=state==='starting'&&!tokenBroken&&!verifiedLegacy.length&&!unverifiedLegacy.length&&!ownerRecovery?.pid;

  const ownerUnverified=Boolean((ownerRecovery&&!ownerRecovery.verified)||(options.fromDoctor&&lockHeld&&state!=='serving'));
  const recordOnly=unverifiedLegacy.length>0&&unverifiedLegacy.every(value=>typeof value.record_file==='string'&&!Number.isSafeInteger(value.pid))&&
    !verifiedLegacy.length&&!ownerRecovery?.pid&&!broker.lock?.owner?.pid&&!tokenBroken;

  if(transientStarting){
    items.push({severity:'warning',zh:'协调器正在启动中（瞬时状态），请稍后再核对',en:VERDICT_TEXT_TABLE.brokerStartingItem});
    return{ok:false,action_needed:false,summary_zh:'协调器正在启动中，请稍后重新运行 nxbridge status 或 nxbridge doctor 核对，暂无需修复。',summary_en:VERDICT_TEXT_TABLE.repairStarting,items};
  }

  if(abnormalState){
    const ipcZh=ipcError?IPC_ERROR_ZH[ipcError]??'连接失败':undefined;
    items.push({severity:'error',zh:`协调器状态异常：${stateZh}${ipcZh?`（${ipcZh}）`:''}`,en:VERDICT_TEXT_TABLE.brokerAbnormalItem(state,ipcError)});
  }else if(tokenBroken){
    items.push({severity:'error',zh:'协调器本地通信令牌无效',en:VERDICT_TEXT_TABLE.brokerTokenInvalidItem});
  }
  if(ownerRecovery?.pid){
    items.push({
      severity:ownerRecovery.verified?'warning':'error',
      zh:`检测到异常持锁协调器（PID ${ownerRecovery.pid}，${ownerRecovery.verified?'已核实归属，可自动清理':'归属未核实，不会自动结束'}）`,
      en:VERDICT_TEXT_TABLE.brokerOwnerRecoveryItem(ownerRecovery.pid,Boolean(ownerRecovery.verified)),
    });
  }
  if(verifiedLegacy.length){
    const pids=verifiedLegacy.map(v=>v.pid).filter(Number.isSafeInteger);
    items.push({severity:'warning',zh:`检测到 ${verifiedLegacy.length} 个已核实归属的旧协调器（PID ${pids.join('、')}，可自动清理）`,en:VERDICT_TEXT_TABLE.brokerVerifiedLegacyItem(verifiedLegacy.length,pids)});
  }
  if(recordOnly){
    const copy=DIAGNOSTIC_EVIDENCE_TEXT.repairRecordOnly,step=DIAGNOSTIC_EVIDENCE_TEXT.repairRecordAccess;
    const details=unverifiedLegacy.map(value=>String(value.reason));
    items.push({severity:'error',zh:[...details,step.zh].join('\n'),en:[...details,step.en].join('\n')});
    return{ok:false,action_needed:false,summary_zh:copy.zh,summary_en:copy.en,items};
  }
  if(unverifiedLegacy.length){

    const withPid=unverifiedLegacy.filter(v=>Number.isSafeInteger(v.pid));
    const notes=unverifiedLegacy.filter(v=>!Number.isSafeInteger(v.pid));
    const noteCopy=notes.length?DIAGNOSTIC_EVIDENCE_TEXT.custodyUnverified([...new Set(notes.map(v=>pidlessCustodyReasonZh(v.reason)))].join('；'),[...new Set(notes.map(v=>String(v.reason)))].join(', ')):undefined;
    const detailEn=withPid.map(v=>`PID ${v.pid}:${v.reason}`).join(', ');
    const zhParts=[
      withPid.length?`有 ${withPid.length} 个进程无法确认是不是 nxbridge 的旧协调器（${withPid.map(v=>`PID ${v.pid}：${legacyReasonZh(v.reason)}`).join('；')}），nxbridge 不会结束它们`:'',
      noteCopy?.zh??'',
    ].filter(Boolean);
    items.push({severity:'error',zh:zhParts.join('；'),en:[withPid.length?VERDICT_TEXT_TABLE.brokerUnverifiedLegacyItem(withPid.length,detailEn):'',noteCopy?.en].filter(Boolean).join('; ')});
  }

  if(!abnormalState&&!tokenBroken&&!ownerRecovery&&!verifiedLegacy.length&&!unverifiedLegacy.length){
    if(state==='serving'){
      const pid=Number(broker.serving?.pid??0);
      return{ok:true,action_needed:false,summary_zh:`协调器正常（运行中，PID ${pid}），无需修复。`,summary_en:VERDICT_TEXT_TABLE.repairServing(pid),items};
    }
    return{ok:true,action_needed:false,summary_zh:'协调器未运行（空闲状态），有命令或窗口使用时会自动启动，无需修复。',summary_en:VERDICT_TEXT_TABLE.repairOffline,items};
  }
  if(options.fromDoctor&&(ownerUnverified||unverifiedLegacy.length>0||abnormalState&&!tokenBroken&&!verifiedLegacy.length)){
    return{ok:false,action_needed:true,summary_zh:'检测到协调器异常，请先运行 nxbridge repair 核验进程归属后再决定是否修复。',summary_en:VERDICT_TEXT_TABLE.doctorBrokerInspectFirst,next_command:'nxbridge repair',items};
  }
  const autoFixable=!ownerUnverified&&Boolean(ownerRecovery?.verified||verifiedLegacy.length>0||tokenBroken||(abnormalState&&state!=='unknown'&&state!=='starting'&&!unverifiedLegacy.length));
  if(autoFixable){
    return{ok:false,action_needed:true,summary_zh:'检测到可修复的协调器或旧进程问题。',summary_en:VERDICT_TEXT_TABLE.repairFixable,next_command:'nxbridge repair --apply',items};
  }

  const unverifiedPids=[...unverifiedLegacy.map(v=>v.pid),...(ownerRecovery?.pid&&!ownerRecovery.verified?[ownerRecovery.pid]:[])]
    .filter((pid,index,all):pid is number=>Number.isSafeInteger(pid)&&all.indexOf(pid)===index);
  if(unverifiedPids.length){
    const kill=killCommand(unverifiedPids);
    return{ok:false,action_needed:true,summary_zh:`有 ${unverifiedPids.length} 个进程无法确认是不是 nxbridge 的，nxbridge 不会结束它们。确认不需要后手动结束（${kill}），再运行 nxbridge repair --apply。`,summary_en:VERDICT_TEXT_TABLE.repairUnverifiedOnly(unverifiedPids.length,kill),items};
  }
  return{ok:false,action_needed:true,summary_zh:'协调器状态无法核验，nxbridge 不会强行处理。稍后再运行一次 nxbridge repair 查看。',summary_en:VERDICT_TEXT_TABLE.repairStateUnverified,items};
}


export function buildDoctorVerdict(report:Record<string,any>,options:{current?:boolean}={}):DiagnosticVerdict{
  const issues:DoctorIssue[]=[];
  const unchecked:UncheckedItem[]=[];
  const addUnchecked=(section:string,reason?:string)=>{
    const codexCheck=section.startsWith('codexCapabilities.')?CODEX_CHECK_LABELS[section.slice('codexCapabilities.'.length)]:undefined;
    const zhLabel=codexCheck?`Codex 能力 · ${codexCheck.zh}`:section in SECTION_ZH?SECTION_ZH[section as keyof typeof SECTION_ZH]:section;
    const enLabel=codexCheck?`Codex capabilities · ${codexCheck.en}`:section in VERDICT_TEXT_TABLE.sections?VERDICT_TEXT_TABLE.sections[section as keyof typeof VERDICT_TEXT_TABLE.sections]:section;
    const detail=reason?clipText(reason,100):undefined;
    unchecked.push({
      section,
      zh:detail?`${zhLabel}（读取失败${section==='bridge'||codexCheck?'':'：'+detail}）`:zhLabel,
      en:detail?`${enLabel} (${detail})`:enLabel,
    });
  };

  const addIssue=(issue:DoctorIssue)=>{
    const twin=DEDUPED_ISSUE_CODES.has(issue.code)?issues.find(other=>other.code===issue.code):undefined;
    if(twin){

      if(issue.severity==='error')twin.severity='error';
      if(!twin.command&&issue.command)twin.command=issue.command;
      return;
    }
    const zh=stripDoctorSelfPointer(issue.zh)??issue.zh;
    const {step_zh:rawStep,...rest}=issue;
    const step=stripDoctorSelfPointer(rawStep);
    issues.push({...rest,zh,...(step?{step_zh:step}:{})});
  };


  const keysToAudit=options.current
    ?['hooks']
    :['elevated','installation','runtime','windowsHelper','controlProcesses','outageLedger','launches','configuration','codexRegistration','pluginCaches','processes','managedRuntimes','background','ownedEnvironment','codexVersion','claudeVersion','claudePlugin','bridge','codexCapabilities','claudeBackground','broker'];
  for(const key of keysToAudit){
    if(key==='bridge'&&report.broker?.state==='offline')continue;
    if(key==='claudeBackground'&&typeof report.claudeBackground?.available==='boolean')continue;
    const err=sectionError(report[key]);
    if(err)addUnchecked(key,err);
  }
  if(!options.current){
    const gemini=report.geminiHost;
    if(gemini?.state==='unverified'){
      const copy=gemini.reason==='roster_unavailable'?DIAGNOSTIC_EVIDENCE_TEXT.geminiRosterUnavailable:DIAGNOSTIC_EVIDENCE_TEXT.geminiVersionUnverified;
      unchecked.push({section:'gemini',...copy});
    }else if(gemini?.state==='not_installed'){
      const text=DIAGNOSTIC_EVIDENCE_TEXT,commandMissing=gemini.source==='command';
      const key=commandMissing?'hosts.agy.command':'hosts.agy.binary';
      const source=report.configuration?.entries?.find((entry:{key:string})=>entry.key===key)?.source;
      const step=source==='user-toml'?text.geminiEntryUser(report.configuration.userFile??'config.toml',key):!commandMissing?text.geminiInstall:
        source==='managed-toml'||source==='legacy-json'?text.geminiCommandManaged:text.geminiCommandSourceUnknown;
      const detail=commandMissing?text.geminiCommandMissing(gemini.executable):text.geminiMissing(gemini.executable);
      addIssue({severity:'warning',area:'Gemini',code:'agy_unavailable',...detail,step_zh:step.zh,step_en:step.en});
    }else if(!gemini?.state&&(report.geminiInUse??Boolean(report.compatibility?.hosts&&!('agy' in report.compatibility.hosts)))){
      unchecked.push({section:'gemini',zh:'Gemini（本次没有检查原生进程）',en:VERDICT_TEXT_TABLE.geminiUnprobed});
    }
  }


  if(typeof report.configError==='string'&&report.configError.trim()){
    const msg=clipText(report.configError);
    addIssue({severity:'error',area:'配置',code:'config_error',zh:`配置文件读取失败：${msg}`,en:VERDICT_TEXT_TABLE.configLoadFailed(msg),step_zh:'按上面写的文件和位置改正配置并保存；保存后 nxbridge 会自动读取新配置。',step_en:VERDICT_TEXT_TABLE.stepFixConfig});
  }
  if(Array.isArray(report.configuration?.warnings)&&report.configuration.warnings.length){
    for(const warning of report.configuration.warnings){
      const msg=clipText(warning);
      addIssue({severity:'warning',area:'配置',code:'config_warning',zh:msg,en:VERDICT_TEXT_TABLE.configWarning(msg)});
    }
  }


  if(report.installation&&!sectionError(report.installation)){
    if(report.installation.recorded===false){
      addIssue({severity:'error',area:'安装',code:'not_installed',zh:'尚未记录 nxbridge 安装状态。',en:VERDICT_TEXT_TABLE.notInstalled,step_zh:'运行 nxbridge setup 完成安装。',step_en:VERDICT_TEXT_TABLE.stepRunCommand('nxbridge setup'),command:'nxbridge setup'});
    }else if(report.installation.disabled===true){
      addIssue({severity:'warning',area:'安装',code:'uninstalled',zh:'nxbridge 当前处于已卸载/停用状态。',en:VERDICT_TEXT_TABLE.uninstalled,step_zh:'如需重新启用，运行 nxbridge setup。',step_en:VERDICT_TEXT_TABLE.stepSetupReenable,command:'nxbridge setup'});
    }else if(Array.isArray(report.installation.managedFiles)){
      const bad=report.installation.managedFiles.filter((f:any)=>f?.state&&f.state!=='current');
      if(bad.length){

        const missing=bad.filter((f:any)=>f.state==='missing').map((f:any)=>String(f.file));
        const modified=bad.filter((f:any)=>f.state!=='missing').map((f:any)=>String(f.file));

        const updateCommand=typeof report.nodeRuntime?.repairCommand==='string'&&!modified.some((file:string)=>/nxbridge\.cjs$/i.test(file))?report.nodeRuntime.repairCommand:undefined;
        const listed=[missing.length?`缺失：${clipText(missing.join('、'),160)}`:'',modified.length?`改动过：${clipText(modified.join('、'),160)}`:''].filter(Boolean).join('；');
        addIssue({severity:'warning',area:'安装',code:'managed_files_drift',zh:`有 ${bad.length} 个 nxbridge 写入的命令文件缺失或被改动（${listed}）。`,en:VERDICT_TEXT_TABLE.managedFilesDrift(bad.length),
          ...(modified.length
            ?{step_zh:`改动过的文件：确认不需要这些改动后删掉它，再${updateCommand?`用完整路径运行 ${updateCommand}`:'运行 nxbridge update（nxbridge 命令本身被删掉时，在发布包目录里运行 node nxbridge.mjs update）'}（update 不会覆盖改动过的文件）；缺失的文件 update 会自动补回。`,step_en:VERDICT_TEXT_TABLE.stepManagedFilesModified}
            :{step_zh:'运行 nxbridge update，缺失的文件会自动补回。',step_en:VERDICT_TEXT_TABLE.stepRunCommand('nxbridge update')}),
          command:'nxbridge update'});
      }
    }
  }
  if(report.runtime&&!sectionError(report.runtime)){
    if(!options.current&&report.runtime.independent===false){
      addIssue({severity:'warning',area:'运行时',code:'runtime_not_independent',zh:'当前未启用独立运行目录。',en:VERDICT_TEXT_TABLE.runtimeNotIndependent,step_zh:'运行 nxbridge update 安装独立运行时。',step_en:VERDICT_TEXT_TABLE.stepRunCommand('nxbridge update'),command:'nxbridge update'});
    }
    if(options.current&&report.runtime.matchesDisk===false){
      addIssue({severity:'warning',area:'运行时',code:'runtime_mismatch',zh:`运行中的协调器版本（${report.runtime.brokerBuildId??'未知'}）与磁盘版本（${report.runtime.buildId??'未知'}）不一致。`,en:VERDICT_TEXT_TABLE.runtimeMismatchCurrent(String(report.runtime.brokerBuildId??'unknown'),String(report.runtime.buildId??'unknown')),step_zh:'在独立终端运行 nxbridge update 完成切换。',step_en:VERDICT_TEXT_TABLE.stepUpdateOrdinaryTerminal,command:'nxbridge update'});
    }
    if(Array.isArray(report.runtime.drift)&&report.runtime.drift.length){
      const files=report.runtime.drift,missing=report.runtime.missingCacheFiles;
      const update=!report.runtime.activeDirectoryDrift&&Array.isArray(missing)&&files.every((file:unknown)=>missing.includes(file));
      const restore=DIAGNOSTIC_EVIDENCE_TEXT.runtimeDriftStep(report.runtime.buildId);
      addIssue({severity:'warning',area:'运行时',code:'runtime_drift',zh:`运行文件与安装记录不一致：${clipText(files.join('；'))}`,en:VERDICT_TEXT_TABLE.runtimeDrift(clipText(files.join('; '))),
        ...(update?{step_zh:'运行 nxbridge update 恢复缺失的插件缓存文件。',step_en:VERDICT_TEXT_TABLE.stepRunCommand('nxbridge update'),command:'nxbridge update'}:
          report.runtime.activeDirectoryDrift?{
            step_zh:restore.zh,
            step_en:restore.en,
          }:{})});
    }
  }


  if(report.windowsHelper&&!sectionError(report.windowsHelper)&&report.windowsHelper.prepared===false){
    const cmd=report.windowsHelper.repairCommand??'nxbridge update';
    addIssue({severity:'error',area:'Windows 助手',code:'windows_helper_unprepared',zh:'Windows 原生身份助手尚未准备好。',en:VERDICT_TEXT_TABLE.windowsHelperUnprepared,step_zh:`运行 ${cmd} 重新准备。`,step_en:VERDICT_TEXT_TABLE.stepRunCommand(cmd),command:cmd});
  }
  if(report.nodeRuntime&&!sectionError(report.nodeRuntime)){
    const nr=report.nodeRuntime;
    if(!nr.exists||nr.supported===false||nr.error||nr.pathChanged){
      const reasonZh=!nr.exists?'记录的 Node 路径已不存在':nr.supported===false?`Node 版本过低（${nr.version}）`:nr.error?clipText(nr.error):'Node 安装路径已变化';
      const reasonEn=!nr.exists?VERDICT_TEXT_TABLE.nodeReasonMissing:nr.supported===false?VERDICT_TEXT_TABLE.nodeReasonUnsupported(String(nr.version)):nr.error?clipText(nr.error):VERDICT_TEXT_TABLE.nodeReasonPathChanged;
      addIssue({severity:!nr.exists||nr.supported===false||nr.error?'error':'warning',area:'Node',code:'node_runtime_issue',zh:`Node 运行环境异常：${reasonZh}`,en:VERDICT_TEXT_TABLE.nodeRuntimeIssue(reasonEn),step_zh:`运行 ${nr.repairCommand} 修复入口。`,step_en:VERDICT_TEXT_TABLE.stepRunCommand(nr.repairCommand),command:nr.repairCommand});
    }
  }
  if(report.localIpc&&report.localIpc.tokenPresent===false&&report.installation?.disabled!==true){

    const brokerIdle=!report.broker||sectionError(report.broker)!==undefined||report.broker.state==='offline';
    addIssue({severity:'warning',area:'本地通信',code:'ipc_token_missing',
      zh:brokerIdle?'本地通信令牌文件不在了；协调器下次启动时会自动重建，无需操作。':'本地通信令牌文件不在了，运行中的协调器暂时连不上；按“协调器”一项处理后，协调器重新启动时会自动重建令牌。',
      en:VERDICT_TEXT_TABLE.ipcTokenMissing});
  }
  const outage=report.outageLedgerIssue as OutageLedgerIssue|undefined;
  if(outage){
    const text=DIAGNOSTIC_EVIDENCE_TEXT,offline=report.broker?.state==='offline'&&report.installation?.disabled!==true&&report.installation?.recorded!==false;
    const busy=outage.kind==='busy';
    const copy=busy?text.outageBusy:text.outageUnreadable(outage.file);
    const step=offline?text.outageBootstrap:busy?undefined:outage.kind==='access'?text.outageAccess:text.outagePreserve;
    addIssue({severity:busy?'info':'warning',area:'协调器',code:'outage_ledger',...copy,
      ...(step?{step_zh:step.zh,step_en:step.en}:{}),...(offline?{command:'nxbridge bootstrap'}:{})});
  }else if(typeof report.outageLedger==='string'&&report.outageLedger.trim()){
    const msg=clipText(report.outageLedger);

    const busy=/ledger busy/.test(report.outageLedger);
    addIssue({severity:'warning',area:'协调器',code:'outage_ledger',
      zh:busy?'协调器中断记录正被其他进程使用，这次没读到；它只影响协调器断开后的自动提醒，下次读取会自动重试，无需操作。':'协调器中断记录读不了，nxbridge 已暂停协调器断开后的自动提醒；收发消息等其他功能不受影响。',
      en:VERDICT_TEXT_TABLE.outageLedgerIssue(msg)});
  }
  if(report.background&&!sectionError(report.background)&&report.background.failure){
    const msg=clipText(report.background.failure.message??report.background.failure.code??'后台启动失败');
    addIssue({severity:'error',area:'后台启动',code:'background_failure',zh:`最近一次独立后台启动失败：${msg}`,en:VERDICT_TEXT_TABLE.backgroundLaunchFailed(msg),step_zh:'在独立终端运行 nxbridge bootstrap 重试。',step_en:VERDICT_TEXT_TABLE.stepBootstrapOrdinaryTerminal,command:'nxbridge bootstrap'});
  }
  if(report.launches&&!sectionError(report.launches)){
    if(report.launches.selections&&typeof report.launches.selections==='object'){
      for(const [host,sel] of Object.entries<any>(report.launches.selections)){
        if(sel&&typeof sel.error==='string'&&sel.error.trim()){
          const label=hostLabel(host as Host);
          const msg=clipText(sel.error,200);
          addIssue({severity:'error',area:'启动入口',code:`launch_selection_${host}`,zh:`${label} 启动入口检查失败：${msg}`,en:VERDICT_TEXT_TABLE.launchSelectionError(label,clipText(sel.error,160)),step_zh:`检查 ${label} 是否可正常运行 --version，或在独立终端运行 nxbridge config set hosts.${host}.binary <程序完整路径> 指定可用入口。`,step_en:VERDICT_TEXT_TABLE.stepFixLaunchEntry(host)});
        }
      }
    }
    const ca=report.launches.claudeAutonomy;
    if(ca&&(ca.accepted!==true||ca.code)){
      const code=String(ca.code??'claude_bypass_consent_required');
      const msg=clipText(ca.message??code,220);
      const dir=typeof ca.config_home==='string'?ca.config_home:'';
      if(code==='claude_bypass_consent_required'){

        addIssue({severity:'warning',area:'Claude 后台权限',code,zh:`新建后台 Claude 前，需要先在 Claude 里确认一次无人审批模式${dir?`（Claude 配置目录：${dir}）`:''}。不用后台 Claude 可以忽略这条。`,en:VERDICT_TEXT_TABLE.claudeBypassConsentRequired(dir),step_zh:`在独立终端用这套 Claude 配置${dir?`（${dir}；不是 Claude 默认配置目录时，先把环境变量 CLAUDE_CONFIG_DIR 设成它）`:''}运行一次 claude --dangerously-skip-permissions，接受提示后输入 /exit 退出；之后新建后台 Claude 不会再被这条拦下。`,step_en:VERDICT_TEXT_TABLE.stepClaudeBypassConsent,command:'claude --dangerously-skip-permissions'});
      }else if(code==='invalid_config'){
        addIssue({severity:'error',area:'Claude 后台权限',code:'claude_autonomy_config_unreadable',zh:msg,en:VERDICT_TEXT_TABLE.claudeAutonomyUnreadable(dir),step_zh:'检查并修复该配置目录下的 settings.json / .claude.json 后重试。',step_en:VERDICT_TEXT_TABLE.stepFixClaudeSettings});
      }else{
        addIssue({severity:'warning',area:'Claude 后台权限',code,zh:msg,en:VERDICT_TEXT_TABLE.claudeAutonomyBlocked(code,clipText(ca.message??code,160))});
      }
    }
  }


  if(report.broker&&!sectionError(report.broker)){
    const repair=buildRepairVerdict({preview:true,broker:report.broker,legacy:report.broker.legacy},{fromDoctor:true});
    if(!repair.ok){
      const isStarting=report.broker.state==='starting'&&!repair.next_command&&repair.items.every(item=>item.severity==='warning');
      for(const item of repair.items){
        const stepZh=isStarting
          ?'通常很快会自动转为运行中，无需操作。'
          :repair.next_command==='nxbridge repair'
            ?'先运行 nxbridge repair 核验进程归属并查看修复方案。'
            :repair.next_command?`运行 ${repair.next_command} 执行修复。`:undefined;
        const stepEn=isStarting
          ?VERDICT_TEXT_TABLE.stepRecheckBroker
          :repair.next_command==='nxbridge repair'
            ?VERDICT_TEXT_TABLE.stepRunRepairPreview
            :repair.next_command?VERDICT_TEXT_TABLE.stepRunCommand(repair.next_command):undefined;
        addIssue({
          severity:item.severity==='error'?'error':'warning',
          area:'协调器',
          code:isStarting?'broker_starting':'broker_repair_needed',
          zh:item.zh,
          en:item.en,
          ...(stepZh?{step_zh:stepZh,step_en:stepEn}:{}),
          ...(repair.next_command?{command:repair.next_command}:{}),
        });
      }
    }
  }


  if(Array.isArray(report.pluginCaches)){
    for(const cache of report.pluginCaches){
      if(cache?.nativeInventoryLag){
        const host=cache.host?hostLabel(cache.host as Host):'插件';

        addIssue({
          severity:'info',
          area:'插件缓存',
          code:'plugin_cache_lag',
          zh:`${host} 插件：上次更新时插件清单记录的版本（${cache.nativeVersionAtUpdate??'未知'}）和插件文件版本（${cache.cacheVersion??'未知'}）不一致；不影响使用，无需操作。`,
          en:VERDICT_TEXT_TABLE.pluginCacheLag(host,String(cache.cacheVersion??'?'),String(cache.nativeVersionAtUpdate??'?')),
          step_zh:'想让两者一致：等本次安装登记的 Codex 进程都退出后，再运行一次 nxbridge update（nxbridge 插件需保持启用）。',
          step_en:VERDICT_TEXT_TABLE.stepPluginCacheLag,
          command:'nxbridge update',
        });
      }
    }
  }


  if(report.codexRegistration&&!sectionError(report.codexRegistration)){
    const reg=report.codexRegistration;
    if(Array.isArray(reg.issues)&&reg.issues.length){
      for(const item of reg.issues){
        const msg=clipText(item.message??reg.state);
        addIssue({severity:reg.state==='repair_required'?'error':'warning',area:'Codex 插件',code:String(item.code??'codex_registration'),zh:msg,en:VERDICT_TEXT_TABLE.codexRegistrationIssue(String(item.code??reg.state),msg)});
      }
    }else if(reg.state&&reg.state!=='current'&&reg.state!=='unrecorded'){

      addIssue({severity:'warning',area:'Codex 插件',code:'codex_registration_'+reg.state,zh:reg.state==='unknown'?'无法确认 Codex 里 nxbridge 插件的登记情况（安装记录里没有 Codex 配置目录）。':'Codex 里 nxbridge 插件的登记需要修复。',en:VERDICT_TEXT_TABLE.codexRegistrationState(String(reg.state)),step_zh:'运行 nxbridge update 修复注册。',step_en:VERDICT_TEXT_TABLE.stepRunCommand('nxbridge update'),command:'nxbridge update'});
    }
  }
  if(Array.isArray(report.claudePlugin)){
    if(!report.claudePlugin.length){
      addIssue({severity:'error',area:'Claude 插件',code:'claude_plugin_missing',zh:'Claude 中未检测到 nxbridge 插件。',en:VERDICT_TEXT_TABLE.claudePluginMissing,step_zh:'运行 nxbridge setup 安装插件。',step_en:VERDICT_TEXT_TABLE.stepRunCommand('nxbridge setup'),command:'nxbridge setup'});
    }else if(!report.claudePlugin.some((p:any)=>p?.enabled!==false)){
      addIssue({severity:'error',area:'Claude 插件',code:'claude_plugin_disabled',zh:'Claude 中的 nxbridge 插件已禁用。',en:VERDICT_TEXT_TABLE.claudePluginDisabled,step_zh:'在 Claude 里输入 /plugin，把 nxbridge 重新启用，然后运行 /reload-plugins（或重开 Claude 窗口）。',step_en:VERDICT_TEXT_TABLE.stepEnableClaudePlugin});
    }
  }
  if(report.codexCapabilities&&!sectionError(report.codexCapabilities)){
    const cap=report.codexCapabilities;
    if(cap.errors&&typeof cap.errors==='object'){
      for(const [k,v] of Object.entries(cap.errors))addUnchecked(`codexCapabilities.${k}`,String(v));
    }
    if(Array.isArray(cap.plugin)&&cap.plugin.length===0&&!cap.errors?.['plugin list']){
      addIssue({severity:'error',area:'Codex 插件',code:'codex_plugin_missing',zh:'Codex 中未检测到 nxbridge 插件。',en:VERDICT_TEXT_TABLE.codexPluginMissing,step_zh:'运行 nxbridge setup 安装插件。',step_en:VERDICT_TEXT_TABLE.stepRunCommand('nxbridge setup'),command:'nxbridge setup'});
    }else if(Array.isArray(cap.plugin)&&cap.plugin.length&&!cap.plugin.some((p:any)=>p?.enabled!==false)){
      addIssue({severity:'error',area:'Codex 插件',code:'codex_plugin_disabled',zh:'Codex 中的 nxbridge 插件已禁用。',en:VERDICT_TEXT_TABLE.codexPluginDisabled,step_zh:'在 Codex 中重新启用 nxbridge 插件。',step_en:VERDICT_TEXT_TABLE.stepEnableCodexPlugin});
    }

    const codexHome=typeof report.launches?.selections?.codex?.configHome==='string'?report.launches.selections.codex.configHome:undefined;
    if(Array.isArray(cap.hooks)&&cap.hooks.length){
      const untrusted=cap.hooks.filter((h:any)=>!h?.enabled||!['trusted','managed'].includes(String(h?.trust??'')));

      const reportedByBroker=codexHome!==undefined&&!Array.isArray(report.bridge?.problems)&&(report.bridge?.integrationIssues??[]).some((issue:any)=>
        issue?.code==='hooks_trust_required'&&typeof issue.config_home==='string'&&samePath(issue.config_home,codexHome));
      if(untrusted.length&&!reportedByBroker){
        addIssue({severity:'error',area:'Codex hooks',code:'codex_hooks_untrusted',zh:`Codex${codexHome?`（${codexHome}）`:''}有 ${untrusted.length} 个 nxbridge hook 未启用或未信任。`,en:VERDICT_TEXT_TABLE.codexHooksUntrusted(untrusted.length,codexHome?` (${codexHome})`:''),step_zh:`在${codexHome?`使用这个配置目录（${codexHome}）的`:''} Codex 窗口里运行 /hooks 并信任 nxbridge。`,step_en:VERDICT_TEXT_TABLE.stepTrustCodexHooks});
      }
    }
    if(Array.isArray(cap.mcp)&&cap.mcp.length===0&&!cap.errors?.['mcpServerStatus/list']){
      addIssue({severity:'warning',area:'Codex MCP',code:'codex_mcp_missing',zh:'Codex 未报告 nxbridge MCP 服务。',en:VERDICT_TEXT_TABLE.codexMcpMissing,step_zh:`确认 nxbridge 插件在 Codex 里已启用，然后重启${codexHome?`使用这个配置目录（${codexHome}）的`:'所有'} Codex 窗口。`,step_en:VERDICT_TEXT_TABLE.stepCheckCodexMcp});
    }
  }

  const hookGroups:Array<{label?:string;hooks:any}>=Array.isArray(report.codexHooks)
    ?report.codexHooks.map((g:any)=>({label:g.configHome,hooks:g.hooks}))
    :report.hooks!==undefined?[{hooks:report.hooks}]:[];
  for(const group of hookGroups){
    const err=sectionError(group.hooks);
    if(err){addUnchecked(group.label?`hooks (${group.label})`:'hooks',err);continue;}
    if(Array.isArray(group.hooks)){
      const bad=group.hooks.filter((h:any)=>!h?.enabled||!['trusted','managed'].includes(String(h?.trust??'')));
      if(bad.length){
        const whereZh=group.label?`（${group.label}）`:'';
        const whereEn=group.label?` (${group.label})`:'';
        addIssue({severity:'error',area:'Codex hooks',code:'codex_hooks_untrusted',zh:`Codex${whereZh}有 ${bad.length} 个 nxbridge hook 未启用或未信任。`,en:VERDICT_TEXT_TABLE.codexHooksUntrusted(bad.length,whereEn),step_zh:'在对应 Codex 窗口运行 /hooks 并信任 nxbridge。',step_en:VERDICT_TEXT_TABLE.stepTrustCodexHooks});
      }
    }
  }


  const bridge=report.bridge&&!sectionError(report.bridge)?report.bridge:undefined;
  const addProblems=(problems:StatusProblem[],members:any[]=[])=>{
    for(const problem of visibleStatusProblems(problems)){
      if(!problem?.zh||!problem.en)continue;
      const member=members.find(value=>problem.member_id&&(value.id??value.member_id)===problem.member_id);
      const name=member?`${member.name??hostLabel(member.host)}（ID ${problem.member_id}）`:problem.member_id;
      addIssue({severity:problem.owner==='user'?'error':'info',area:'成员状态',code:'member_problem',
        zh:name?`${name}：${problem.zh}`:problem.zh,en:problem.en});
    }
  };
  const showFallbackMember=(peer:any,roomId?:string)=>{
    if(!peer||peer.enabled===false||peer.host_enabled===false)return;
    const id=peer.id??peer.member_id,code=peer.launchFailure?.code??peer.launch_failure?.code;
    const refresh=peer.mod_reload_restart?.status_text;
    if(refresh?.zh){
      addIssue({severity:peer.mod_reload_restart.state==='failed'?'warning':'info',area:'成员状态',code:'claude_mod_restart',zh:refresh.zh,en:refresh.en});
    }else if((code||peer.launchFailure?.message)&&!recoveryOwnsLaunchStep(peer.recovery)){
      const paired=options.current?report.status?.paired:bridge?.pairs?.some((pair:any)=>pair.claude===id||pair.codex===id);
      const copy=launchFailureText(code,roomId,{member_id:id,host:peer.host,
        ...(paired&&!roomId?{exit:{kind:'pair' as const,command:`nxbridge unpair --member ${id}`}}:{})});
      const pending=['formation_origin_disabled','formation_activation_held','formation_permission_changed'].includes(code);
      const authoritative=pending||['autonomous_policy_unavailable','session_unverified','claude_start_pending','claude_release_unresolved','process_identity_unknown'].includes(code);
      const msg=authoritative?copy?.zh:peer.launchFailure?.message??copy?.zh;
      addIssue({severity:pending?'info':'error',area:'成员启动',code:code??'launch_failed',
        zh:`${hostLabel(peer.host)}「${peer.name??id}」：${msg}`,
        en:copy?.en??VERDICT_TEXT_TABLE.memberLaunchFailed(hostLabel(peer.host),String(peer.name??id),code??'unknown')});
    }
    for(const line of memberRecoveryHostingLines({...peer,hosting:undefined})){
      const auto=peer.recovery?.state==='recovering'||peer.recovery?.state==='blocked'&&recoveryAutoWait(peer.recovery?.precondition,peer.recovery);
      addIssue({severity:auto?'info':'warning',area:'成员恢复',code:'member_recovery',zh:line,en:VERDICT_TEXT_TABLE.memberRecoveryHosting(String(id),clipText(line,160))});
    }
    for(const line of memberRecoveryHostingLines({...peer,recovery:undefined}))
      addIssue({severity:'warning',area:'会话交接',code:'member_hosting',zh:line,en:VERDICT_TEXT_TABLE.memberRecoveryHosting(String(id),clipText(line,160))});
    if(peer.host==='codex'&&peer.health?.state==='failed'){
      const cause=providerStatusCause(peer.health);
      if(cause)addIssue({severity:'info',area:'成员状态',code:'turn_failed',zh:`Codex 这一轮执行失败：${cause.zh}`,en:VERDICT_TEXT_TABLE.memberRecoveryHosting(String(id),cause.en)});
    }
  };
  if(options.current){
    if(Array.isArray(report.problems))addProblems(report.problems,report.status?.members);
    else for(const member of report.status?.members??[report.status?.self,report.status?.partner])showFallbackMember(member,report.status?.room?.id);
  }
  if(bridge){
    if(bridge.runtimeMatchesDisk===false){
      addIssue({severity:'warning',area:'协调器',code:'runtime_mismatch',zh:'运行中的协调器版本与磁盘安装版本不一致。',en:VERDICT_TEXT_TABLE.runtimeMismatchGlobal,step_zh:'在独立终端运行 nxbridge update 完成切换。',step_en:VERDICT_TEXT_TABLE.stepUpdateOrdinaryTerminal,command:'nxbridge update'});
    }
    if(Array.isArray(bridge.degraded)&&bridge.degraded.length){
      const stagesZh=bridge.degraded.map((d:any)=>d.stage).filter(Boolean).join('、')||`${bridge.degraded.length} 项`;
      const stagesEn=bridge.degraded.map((d:any)=>d.stage).filter(Boolean).join(', ')||String(bridge.degraded.length);
      addIssue({severity:'warning',area:'协调器',code:'broker_degraded',zh:`协调器有后台环节连续出错，正在自动重试（内部环节：${stagesZh}）`,en:VERDICT_TEXT_TABLE.brokerDegraded(stagesEn)});
    }
    if(Array.isArray(bridge.problems)){
      addProblems(bridge.problems,bridge.peers);
    }else{
      for(const issue of bridge.integrationIssues??[]){
        const msg=issue?.human_message??issue?.message;
        if(typeof msg==='string'&&msg.trim()){
          addIssue({severity:issue.owner==='user'||issue.code==='hooks_trust_required'?'error':'warning',area:'集成',code:String(issue.code??'integration_issue'),zh:clipText(msg,220),en:clipText(issue.model_message??msg,220)});
        }
      }
      for(const inc of bridge.capabilities?.incidents??[]){
        if(inc?.userText){
          addIssue({severity:inc.action?.owner==='user'?'error':'warning',area:'传输事故',code:String(inc.code??'incident'),zh:clipText(inc.userText,200),en:VERDICT_TEXT_TABLE.transportIncident(String(inc.code??'incident'),clipText(inc.message??inc.userText,160)),...(inc.action?.owner==='user'&&inc.action.text?{step_zh:stripStatusSelfPointer(inc.action.text)}:undefined)});
        }
      }
      for(const peer of bridge.peers??[]){
        const room=bridge.rooms?.find((room:any)=>room.kind==='room'&&room.members?.some((member:any)=>member.member_id===peer.id));
        showFallbackMember(peer,room?.id);
      }
    }
    for(const idIssue of bridge.capabilities?.identityIssues??[]){
        if(idIssue?.message)addIssue({severity:'error',area:'Codex 身份',code:'codex_identity',zh:clipText(idIssue.message,200),en:VERDICT_TEXT_TABLE.codexIdentityIssue(clipText(idIssue.message,160))});
      }
      for(const dup of bridge.capabilities?.runtime_duplicates??[]){
        const cmd=`nxbridge repair --member ${dup.member_id}`;
        addIssue({severity:'warning',area:'托管运行时',code:'runtime_duplicates',zh:`托管成员 ${dup.member_id} 存在 ${dup.others?.length??1} 个待核验的旧运行时。`,en:VERDICT_TEXT_TABLE.runtimeDuplicates(String(dup.member_id),dup.others?.length??1),step_zh:`运行 ${cmd} 查看并清理。`,step_en:VERDICT_TEXT_TABLE.stepRunCommand(cmd),command:cmd});
      }
      for(const warn of bridge.capabilities?.profile_warnings??[]){
        addIssue({severity:'warning',area:'默认模型',code:'profile_warning',zh:clipText(warn,200),en:VERDICT_TEXT_TABLE.profileWarning(clipText(warn,160))});
      }
  }
  if(options.current&&Array.isArray(report.degraded)&&report.degraded.length){
    const stagesZh=report.degraded.map((d:any)=>d.stage).filter(Boolean).join('、')||`${report.degraded.length} 项`;
    const stagesEn=report.degraded.map((d:any)=>d.stage).filter(Boolean).join(', ')||String(report.degraded.length);
    addIssue({severity:'warning',area:'协调器',code:'broker_degraded',zh:`协调器有后台环节连续出错，正在自动重试（内部环节：${stagesZh}）`,en:VERDICT_TEXT_TABLE.brokerDegraded(stagesEn)});
  }


  for(const ret of report.retirements??[]){
    if(!ret?.peerId||ret.exhausted!==true)continue;
    const pids=(ret.processes??[]).filter((p:any)=>p?.state==='alive').map((p:any)=>p.pid).filter(Number.isSafeInteger);
    const cmd=typeof ret.action==='string'?ret.action:undefined;
    const peer=bridge?.peers?.find((member:any)=>member.id===ret.peerId);
    const whom=peer?`${hostLabel(peer.host)}「${peer.name}」`:`成员 ${ret.peerId}`;
    addIssue({
      severity:cmd?'warning':'info',
      area:'后台回收',
      code:'retirement_pending',
      zh:`已离开的后台 ${whom}${pids.length?`仍在运行（PID ${pids.join('、')}）`:'的回收结果仍待核实'}。nxbridge 保留了记录，没有强行结束进程。`,
      en:VERDICT_TEXT_TABLE.retirementPending(String(ret.peerId),pids),
      ...(cmd?{step_zh:`不再需要时运行 ${cmd} 重新核验并回收，核验不通过会继续保留。`,
        step_en:VERDICT_TEXT_TABLE.stepRetire(cmd),command:cmd}:{}),
    });
  }
  if(report.processes&&!sectionError(report.processes)){
    for(const item of report.processes.native??[]){
      if(item?.phase==='intent'){
        const room=bridge?.rooms?.find((room:any)=>room.kind==='room'&&room.members?.some((member:any)=>member.member_id===item.peerId));
        const cmd=room&&!room.paused?`nxbridge room resume --room ${room.id}`:undefined;
        addIssue({severity:'warning',area:'原生进程',code:'native_launch_intent',zh:`后台成员 ${item.peerId} 有一次启动没有确认结果。nxbridge 保留原记录，不会按名称停止会话。`,en:VERDICT_TEXT_TABLE.nativeLaunchIntent(String(item.peerId)),
          ...(cmd?{step_zh:`若需重新核验房间里的原成员，在独立终端运行 ${cmd}。`,step_en:VERDICT_TEXT_TABLE.stepRunCommand(cmd),command:cmd}:{} )});
      }
    }
    const unknownRecords=(report.processes.records??[]).filter((r:any)=>r?.state==='unknown');
    if(unknownRecords.length){
      const pids=unknownRecords.map((r:any)=>r.pid).filter(Number.isSafeInteger);
      addIssue({severity:'info',area:'自有进程',code:'process_state_unknown',zh:`有 ${unknownRecords.length} 个登记进程状态暂无法核验${pids.length?`（PID ${pids.join('、')}）`:''}。未核实归属前，nxbridge 不会结束这些进程。`,en:VERDICT_TEXT_TABLE.processStateUnknown(unknownRecords.length)});
    }
  }
  if(Array.isArray(report.managedRuntimes)){
    for(const rt of report.managedRuntimes){
      if(rt?.state==='failed'||rt?.processState==='unknown'){
        const exited=rt.processState==='dead',unknown=rt.processState==='unknown';
        addIssue({severity:exited?'info':'warning',area:'托管运行时',code:'managed_runtime_issue',
          zh:`托管运行时 ${rt.id??''} ${exited?'已退出，仍保留记录':unknown?'的进程状态暂无法核验':'启动失败，进程仍在运行'}。`,
          en:VERDICT_TEXT_TABLE.managedRuntimeIssue(String(rt.id??''),exited?'process exited, record retained':unknown?'process identity unverified':'launch failed and process remains active')});
      }
    }
  }
  if(report.ownedEnvironment&&!sectionError(report.ownedEnvironment)&&Array.isArray(report.ownedEnvironment.warnings)){
    for(const w of report.ownedEnvironment.warnings){
      addIssue({severity:'warning',area:'环境代理',code:'loopback_proxy',zh:`${w.host?hostLabel(w.host as Host):'宿主'}（PID ${w.pid}）使用了本地代理 ${w.variable}：${clipText(w.message,160)}`,en:VERDICT_TEXT_TABLE.loopbackProxy(String(w.host??'host'),Number(w.pid),String(w.variable))});
    }
  }
  if(report.claudeBackground?.available===false&&report.claudeBackground.mode!=='child'){
    addIssue({severity:'warning',area:'Claude 后台',code:'claude_background_unavailable',zh:CLAUDE_BACKGROUND_NOTICE,en:VERDICT_TEXT_TABLE.claudeBackgroundUnavailable()});
  }
  if(report.compatibility){
    if(report.compatibility.platform?.accepted===false){
      addIssue({severity:'warning',area:'兼容性',code:'platform_unsupported',zh:clipText(report.compatibility.platform.notice??'当前平台未在支持范围内',160),en:VERDICT_TEXT_TABLE.platformUnsupported(String(report.compatibility.platform.platform))});
    }
    for(const [host,info] of Object.entries<any>(report.compatibility.hosts??{})){
      if(['unavailable','older-than-tested','unrecognized'].includes(String(info?.status??''))){
        const label=hostLabel(host as Host);
        const sel=report.launches&&!sectionError(report.launches)?report.launches.selections?.[host]:undefined;
        const entry=typeof sel?.executable==='string'?sel.executable:undefined;
        const versionErr=sectionError(report[`${host}Version`]);
        const detail=versionErr?clipText(versionErr,140):info.notice?clipText(info.notice,200):undefined;

        const headline=info.status==='unavailable'?`没能运行 ${label} 读取版本号`
          :info.status==='older-than-tested'?`${label} 版本${info.version?` ${info.version}`:''}比 nxbridge 测试过的版本旧`
          :`认不出 ${label} 的版本号`;
        const tested=Array.isArray(info.testedVersions)?info.testedVersions.join('、'):'';
        const fixEntry={
          step_zh:`检查 ${label} 是否可正常运行 --version，或在独立终端运行 nxbridge config set hosts.${host}.binary <程序完整路径> 指定可用入口。`,
          step_en:VERDICT_TEXT_TABLE.stepFixLaunchEntry(host),
        };
        addIssue({
          severity:info.status==='unavailable'?'error':'warning',
          area:'兼容性',
          code:`host_compat_${host}`,
          zh:`${headline}${entry?`（入口：${entry}）`:''}${detail?`。${detail.replace(/[。.]$/,'')}`:''}。`,
          en:VERDICT_TEXT_TABLE.hostCompatIssue(label,String(info.status),entry,detail),
          ...(info.status==='older-than-tested'&&tested?{
            step_zh:`把 ${label} 升级到 nxbridge 测试过的版本（${tested}）或更新的版本。`,
            step_en:VERDICT_TEXT_TABLE.stepUpgradeHost(label,Array.isArray(info.testedVersions)?info.testedVersions.join(', '):''),
          }:info.status==='older-than-tested'?{}:fixEntry),
        });
      }
    }
  }


  const errors=issues.filter(i=>i.severity==='error').length;
  const warnings=issues.filter(i=>i.severity==='warning').length,info=issues.length-errors-warnings;
  const infoZh=info?`另有 ${info} 项状态说明`:'';
  const infoEn=info?VERDICT_TEXT_TABLE.doctorAdvisories(info):'';
  const uncheckedTail=unchecked.length?`，${unchecked.length} 项未能检查`:'';
  if(errors||warnings){
    return{
      ok:false,
      status:'issues',
      summary_zh:(errors
        ?`发现 ${errors} 项需要处理${warnings?`，${warnings} 项提示`:''}`
        :`发现 ${warnings} 项提示，没有必须处理的问题`)+uncheckedTail+(infoZh?'，'+infoZh:'')+'。',
      summary_en:VERDICT_TEXT_TABLE.doctorIssues(errors,warnings,unchecked.length)+infoEn,
      unchecked,
      issues,
    };
  }
  if(unchecked.length){
    return{
      ok:true,
      status:'partial',
      summary_zh:infoZh?`已检查项未发现需要处理的问题，另有 ${unchecked.length} 项未能检查，${infoZh}。`:`已检查项正常，另有 ${unchecked.length} 项未能检查。`,
      summary_en:VERDICT_TEXT_TABLE.doctorPartial(unchecked.length)+infoEn,
      unchecked,
      issues,
    };
  }

  if(options.current)return{ok:true,status:'ok',summary_zh:`本窗口相关的检查正常（协调器版本与运行状态${hookGroups.length?'、Codex hooks':''}）${infoZh?'，'+infoZh:''}；要检查整台机器，运行 nxbridge doctor。`,
    summary_en:VERDICT_TEXT_TABLE.doctorCurrentOk(hookGroups.length>0)+infoEn,unchecked,issues};
  return{ok:true,status:'ok',summary_zh:infoZh?`没有需要处理的问题，${infoZh}。`:'正常（无异常项）。',summary_en:VERDICT_TEXT_TABLE.doctorOk+infoEn,unchecked,issues};
}
