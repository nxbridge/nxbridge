
import path from 'node:path';
import { homedir } from 'node:os';
import {exitWaitingStep,type RecoveryExit} from '../../shared/recovery-exit.js';
import type {CodexServiceTierPauseDetail} from './codex-service-tier.js';

export const trustRequiredAdvice='nxbridge hooks need re-trust: user opens /hooks in a Codex window using this config dir and trusts nxbridge; tell user';

export function configHookTrustMessage(configHome:string,human=false):string{
  return human
    ?`Codex 配置目录 ${configHome} 里 nxbridge 的 hooks 还没信任：在使用这个配置目录的任意一个 Codex 窗口里打开 /hooks，信任 nxbridge。`
    :trustRequiredAdvice;
}


export function codexResumeCommand(sessionId:string,configHome?:string,platform:NodeJS.Platform=process.platform,cwd?:string):string{
  const fallback=path.join(homedir(),'.codex'),win=platform==='win32';
  const same=(a:string,b:string)=>win?path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase():path.resolve(a)===path.resolve(b);
  const quote=(value:string)=>`'${value.replace(/'/g,win?"''":"'\\''")}'`;
  const command=`codex${cwd?' --cd '+quote(cwd):''} resume ${sessionId}`;
  if(!configHome||same(configHome,fallback))return command;
  return win?`$env:CODEX_HOME=${quote(configHome)}; ${command}`:`CODEX_HOME=${quote(configHome)} ${command}`;
}

export type HookRefreshState='waiting_idle'|'restarting'|'blocked'|'held'|'bootstrap_required'|'service_outdated';

const RESTART_PAUSE_TEXT={

  incomplete:{zh:'后台 Codex 的重启没有完整完成，已暂停投递，消息已保留',
    en:'Background Codex restart incomplete. Delivery is paused and messages are kept.'},

  service_tier_unverified:{zh:'后台 Codex 重启后没能确认服务档位和原来一致，为免改用别的档位已暂停投递，消息已保留',
    en:'The original service tier could not be verified after the background Codex restart. Delivery is paused to preserve the original tier. Messages are kept.'},

  service_tier_mismatch:(detail:CodexServiceTierPauseDetail)=>{
    const known=detail.saved!==undefined||detail.live!==undefined;
    return{zh:'后台 Codex 重启后服务档位和原来对不上'+(known?`（原来 ${detail.saved??'未指定'}，现在 ${detail.live??'未指定'}）`:'')+'，为免改用别的档位已暂停投递，消息已保留',
      en:'The service tier changed after the background Codex restart'+(known?` (was ${detail.saved??'unset'}, now ${detail.live??'unset'})`:'')+'. Delivery is paused to preserve the original tier. Messages are kept.'};
  },

  step:(command:string)=>({zh:`要接着用原会话，在独立终端运行 ${command}。`,
    en:`To continue with the original session, run \`${command}\` in an independent terminal.`}),
};


export function restartPauseStatus(detail?:CodexServiceTierPauseDetail,command?:string):{zh:string;en:string}{
  const cause=detail?.code==='service_tier_mismatch'?RESTART_PAUSE_TEXT.service_tier_mismatch(detail):
    detail?.code==='service_tier_unverified'?RESTART_PAUSE_TEXT.service_tier_unverified:RESTART_PAUSE_TEXT.incomplete;
  if(!command)return cause;
  const step=RESTART_PAUSE_TEXT.step(command);
  return{zh:cause.zh+'。'+step.zh,en:cause.en+' '+step.en};
}

export function restartPauseText(detail?:CodexServiceTierPauseDetail):string{return restartPauseStatus(detail).zh;}

export interface HookRefreshBlocker {pid:number;image?:string}

export interface HookRefreshWorkBlocker {kind:string;thread_id:string;child_peer?:string;child_name?:string;process_id?:string;item_id?:string;command_name?:string;first_observed_at:number;count?:{observed:number;complete:boolean;scope:'thread'};verdict:'unverified'}

const terminalWork=(work:HookRefreshWorkBlocker)=>work.kind==='root_terminal'||work.kind==='child_terminal';

export const hookRefreshWorkBlocker=(raw:any):HookRefreshWorkBlocker|undefined=>
  raw&&typeof raw.thread_id==='string'&&Number.isFinite(raw.first_observed_at)?raw:undefined;
const blockedFor=(since:number,now:number,human:boolean)=>{
  const minutes=Math.max(0,Math.floor((now-since)/60_000));
  if(human)return minutes<1?'刚开始':minutes<60?`${minutes} 分钟`:minutes<2880?`${Math.floor(minutes/60)} 小时`:`${Math.floor(minutes/1440)} 天`;
  return minutes<60?`${minutes}m`:minutes<2880?`${Math.floor(minutes/60)}h`:`${Math.floor(minutes/1440)}d`;
};

function workBlockerMessage(work:HookRefreshWorkBlocker,human:boolean,now:number):string{
  const n=work.count&&work.count.observed>1?work.count.observed:1,atLeast=n>1&&work.count?.complete===false;
  const command=work.command_name?` ${work.command_name}`:'';
  const age=blockedFor(work.first_observed_at,now,human);
  if(human){
    const owner=work.kind==='child_terminal'?`子代理${work.child_name?`「${work.child_name}」`:''}的`:'自己的';
    const tasks=n>1?`${atLeast?'至少 ':''}${n} 个后台终端任务${command?`（其中一个是${command}）`:''}`:`后台终端任务${command?`${command} `:''}`;
    return `这个后台 Codex 要等${owner}${tasks}结束才能自动重启：Codex 记录它${n>1?'们':''}还没结束（nxbridge 已经等了${age==='刚开始'?'一会儿':` ${age}`}），但它${n>1?'们':''}是不是真的还在运行核实不了。nxbridge 不会去结束${n>1?'它们':'它'}，结束后会自己重试，投递不受影响。`;
  }
  const owner=work.kind==='child_terminal'?`child${work.child_name?` ${work.child_name}`:''}`:'own';
  return `auto-restart of this bg codex waits for ${owner} bg terminal${n>1?`s (${atLeast?'>=':''}${n})`:''}${command} to end: codex says not exited, OS liveness unverified, blocking ${age}; nxbridge never ends it; retries itself; delivery unaffected`;
}
const imageName=(image:string)=>image.split(/[\\/]/).pop()||image;
const blockerName=(blocker:HookRefreshBlocker,human:boolean)=>human
  ?`进程 ${blocker.pid}${blocker.image?`（${imageName(blocker.image)}）`:''}`
  :`PID ${blocker.pid}${blocker.image?` (${imageName(blocker.image)})`:''}`;
export function hookRefreshRetryLimitMessage(command:string,human=false):string{
  return human
    ?'后台 Codex 的自动刷新几次都没成功，已停止自动重试；它仍在运行原来的版本。'+(command?`想现在换到新版本，可以等它空闲时在 Codex 之外的终端运行 ${command}；`:'')+'一直这样的话，告诉 Claude，由它帮你处理。'
    :'Automatic refresh failed repeatedly; automatic retries stopped. The original Codex process keeps running on its current version. Find and fix the cause (restart --result, doctor)'+(command?`, then run ${command} outside Codex while the session is idle`:'')+'. Involve the user only for steps only they can do.';
}


export function hookRefreshMessage(state:HookRefreshState,action:string|RecoveryExit,human=false,blocker?:HookRefreshBlocker,reason?:string,work?:HookRefreshWorkBlocker,now=Date.now()):string{
  let command=typeof action==='string'?action:'';
  if(work&&terminalWork(work)&&(state==='blocked'||state==='waiting_idle'))return workBlockerMessage(work,human,now);
  if(state==='restarting')return human
    ?'正在按原会话重启这个后台 Codex，加载更新后的插件（会话和历史保留，期间的消息排队等它重启好再送）。'
    :'nxbridge restarting this bg codex (same session) to load updated plugin; msgs queued meanwhile; wait';

  if(state==='blocked')return blocker
    ?(human
      ?`这个后台 Codex 要等${blockerName(blocker,true)}退出才能自动重启，退出后 nxbridge 会自己重试，投递不受影响。`+(command?`如果它是一直在跑、可以停掉的进程（比如 MCP 服务），等 Codex 空闲后在 Codex 之外的终端运行 ${command}（这个进程可能会被一并结束）。`:'')
      :`auto-restart of this bg codex waits for ${blockerName(blocker,false)} to exit, then retries itself; delivery unaffected`+(command?`; tell user: if that process is long-lived and can be stopped (eg MCP server), run ${command} outside codex when idle (that process may be stopped too); don't run it yourself`:''))
    :(human
      ?`没法确认这个后台 Codex 能安全重启（${reason||'空闲状态或运行条件核验不了'}），所以没有自动重启；状态变化后 nxbridge 会再试，投递不受影响。`+(command?`也可以等它空闲后在 Codex 之外的终端运行 ${command}。`:'')
      :`auto-restart of this bg codex not attempted: could not verify it is idle/safe to restart${reason?` (${reason})`:''}; retries when state changes; delivery unaffected`+(command?`; tell user: to refresh now, run ${command} outside codex when idle; don't run it yourself`:''));

  if(state==='held'&&typeof action!=='string')return human
    ?'这个后台 Codex 暂时还不能按原来的设置恢复，已暂停给它投递，消息保留着；nxbridge 不会换别的设置硬接，核实原启动结果或原因修好后会自动恢复。不想等的话，'+exitWaitingStep(action)
    :'bg codex cannot resume with its original settings yet; delivery held (msgs kept); auto-resumes once launch outcome is verified or cause fixed. To stop waiting, '+exitWaitingStep(action,false)+". Don't run it yourself";
  if(state==='held')return human
    ?'这个后台 Codex 的自动重启没能确认完成，已暂停给它投递，消息都保留着，核实结果或原因修好后会自动恢复。'+(command?`等它空闲后在 Codex 之外的终端运行 ${command}，或查看 nxbridge status。`:'运行 nxbridge status 查看详情。')
    :'auto-restart of this bg codex not confirmed; delivery held (msgs kept) until restart result verified; tell user: '+(command?`when idle run ${command} outside codex, or check nxbridge status`:'check nxbridge status for details')+"; don't retry yourself";

  if(state==='service_outdated'){command||='nxbridge update';return human
    ?`nxbridge 后台服务还是旧版本，暂时没法自动重启这个后台 Codex：在 Codex 之外的普通终端运行一次 ${command} 让新版接手，之后会在它空闲时自动按原会话重启；如果更新本身报错，按它给出的提示处理，或运行 nxbridge doctor 查看。`
    :`nxbridge service still runs old build; bg codex auto-restart waits for new service; tell user: run ${command} once from a normal terminal outside codex, then auto-restart at idle; if update itself errors, follow its message or nxbridge doctor`;}
  if(state==='bootstrap_required'){command||='nxbridge bootstrap';return human
    ?`这个后台 Codex 要重启才能用上更新后的插件，但 nxbridge 的独立后台还没启动，没法自动重启：在普通 PowerShell 运行一次 ${command}，之后 nxbridge 会在它空闲时自动按原会话重启。`
    :`bg codex needs restart to load updated plugin; auto-restart unavailable until bootstrap; tell user: run ${command} once in a normal PowerShell, then nxbridge auto-restarts it when idle`;}
  return human
    ?'Codex 插件更新前这个后台会话就已经在运行；它空闲后，nxbridge 会按原会话自动重启它（会话和历史保留），这一步不用你操作。'
    :'codex plugin changed after this bg session started; nxbridge auto-restarts it (same session) once hooks trusted + idle; no action';
}

interface HookRefreshIssue {
  state?:HookRefreshState;
  error_code?:string;
  retry_command?:string;
  exit_command?:string;
  exit_scope?:RecoveryExit['kind'];
  blocker?:HookRefreshBlocker;
  error?:string;
  work_blocker?:unknown;
}

export function hookRefreshIssueMessage(issue:HookRefreshIssue,human=false):string{

  const exit=issue.exit_command&&(issue.exit_scope==='pair'||issue.exit_scope==='room')?{kind:issue.exit_scope,command:issue.exit_command}:undefined;
  return issue.error_code==='hooks_refresh_retry_limit'?hookRefreshRetryLimitMessage(issue.retry_command??'',human):
    hookRefreshMessage(issue.state??'waiting_idle',exit??issue.retry_command??'',human,issue.blocker,issue.error,hookRefreshWorkBlocker(issue.work_blocker));
}


export function hookOpenRestartNotice(human=true):string{
  return human?'Codex 已信任新版 hooks，但这个后台会话还在用旧的信任状态：先按原会话重启它（会话和历史保留），再打开。'
    :'hooks trusted on disk but this bg session runs old snapshot; restarting it (same session) before opening';
}

export type HookRefreshUnavailableReason='records_invalid'|'attempts_invalid'|'user_records_invalid'|'user_records_quarantined'|'user_records_busy';
const unavailableReasons=new Set<unknown>(['attempts_invalid','user_records_invalid','user_records_quarantined','user_records_busy']);
export const hookRefreshUnavailableReason=(reason:unknown):HookRefreshUnavailableReason=>unavailableReasons.has(reason)?reason as HookRefreshUnavailableReason:'records_invalid';

const staleFallback=(human:boolean)=>human
  ?'哪个窗口一直报“plugin contents changed; hook approval required”：独立窗口等它空闲后退出再恢复原会话；在 Codex 共用后台里运行的窗口，可能还要等后台本身重新加载或重启（nxbridge 不会替你操作）。'
  :'if a user window keeps showing "plugin contents changed; hook approval required", tell user: standalone window -> exit when idle, resume same session; window in codex shared backend -> may also need that backend reloaded/restarted by user (nxbridge won\'t)';

export function hookRefreshUnavailableMessage(reason:HookRefreshUnavailableReason,file:string,human=false,archiveKey?:string):string{

  if(reason==='attempts_invalid'){const where=archiveKey?(human?`${file}（记录 ${archiveKey}）`:`${file} (key ${archiveKey})`):file;return human
    ?`nxbridge 的 Codex 自动重启记录损坏，原内容保留在 ${where}。为安全已暂停给相关后台 Codex 投递，消息都保留着：等它们空闲后，按 nxbridge status 里每个后台给出的命令在 Codex 之外的终端各运行一次，完成后自动恢复投递。`
    :`codex auto-restart state corrupt; original state kept at ${where}; delivery to affected bg codex held, msgs kept; tell user: when idle run each member's command from nxbridge status outside codex; don't retry yourself`;}

  if(reason==='user_records_invalid')return human
    ?`nxbridge 记录“插件更新或信任之前就开着的你自己的 Codex 窗口”的文件有部分读不了（${file}），旧窗口清单可能不全，文件原样保留；后台 Codex 的自动重启和消息投递不受影响。${staleFallback(true)}`
    :`part of nxbridge records of user's pre-update codex windows unreadable (${file}); stale-window list may be incomplete; file kept; bg auto-restart + delivery unaffected; ${staleFallback(false)}`;

  if(reason==='user_records_quarantined')return human
    ?`nxbridge 把一条读不了的旧窗口记录另存到了 ${file}，旧窗口清单可能漏掉个别窗口；后台 Codex 的自动重启和消息投递不受影响。${staleFallback(true)}确认不需要这个文件后把它删掉，这条提示就会消失。`
    :`one unreadable record of user's pre-update codex windows set aside at ${file}; stale-window list may miss some windows; bg auto-restart + delivery unaffected; ${staleFallback(false)}; notice clears once user deletes that file (tell user, don't delete it yourself)`;

  if(reason==='user_records_busy')return human
    ?`nxbridge 记录你自己旧 Codex 窗口的文件（${file}）被占用了较长时间，旧窗口清单暂时没法更新（可能还列着已关掉的窗口，或漏掉新的）；后台 Codex 的自动重启和消息投递不受影响。占用解除后会自动恢复；一直不恢复的话，看看是不是有别的程序一直打开着这个文件。`
    :`nxbridge records of user's pre-update codex windows locked for a long time (${file}); stale-window list not updating (may show closed windows or miss new ones); bg auto-restart + delivery unaffected; recovers by itself once released; if it persists, tell user another program may hold that file`;
  return human
    ?`nxbridge 读不了 Codex 插件刷新记录（${file}），后台 Codex 的自动重启已停用，记录原样保留，消息投递不受影响。插件更新后要让后台 Codex 用上新插件：等它空闲后在 Codex 之外的终端运行 nxbridge restart codex --member <成员 ID>（成员 ID 见 nxbridge status）。`
    :`codex hooks refresh records unreadable (${file}); auto-restart off, file kept, delivery unaffected; tell user: to load updated plugin, when bg codex idle run nxbridge restart codex --member <id> outside codex`;
}


export function mcpCleanupMessage(processes:readonly {pid:number;image?:string}[],human=false):string{
  const list=processes.map(item=>human?`${item.pid}${item.image?`（${imageName(item.image)}）`:''}`:`${item.pid}${item.image?` (${imageName(item.image)})`:''}`).join(human?'、':', ');
  return human
    ?`后台 Codex 重启后，旧的 MCP 服务进程 ${list} 退出尚未确认（可能还在运行），nxbridge 没法确认能安全结束它；不需要的话可以自己结束，确认退出后这条提示会自动消失。`
    :`after bg codex restart, exit of old MCP process(es) ${list} not confirmed (may still run); nxbridge could not safely end them; info only, user may end them if unneeded`;
}


export type UserWindowRecovery='resume_window'|'unload_then_resume'|'reload_backend_then_resume';
export interface StaleUserWindow {name:string;cwd?:string;session_id?:string;pid?:number;certainty:'possible'|'confirmed';recovery:UserWindowRecovery;resume_command?:string}
const resumeTail=(window:StaleUserWindow,human:boolean)=>window.resume_command
  ?(human?`运行 ${window.resume_command}`:`run ${window.resume_command}`)
  :window.session_id?(human?`按会话 ID ${window.session_id} 恢复`:`resume session ${window.session_id}`):(human?'恢复原会话':'resume same session');
const windowStep=(window:StaleUserWindow,human:boolean)=>{
  const tail=resumeTail(window,human);


  const backend=window.pid?(human?`（后台进程 ${window.pid}）`:` (backend pid ${window.pid})`):'';
  const lifetime=human?`这条提示要等这个后台进程${window.pid?` ${window.pid} `:''}结束才会消失`:`this notice stays until that backend process${window.pid?` ${window.pid}`:''} ends`;
  if(window.recovery==='unload_then_resume')return human?`退出这个窗口，等 Codex 共用后台卸载这个会话（要它空闲、且没有别的窗口或程序还连着）后再${tail}，一般就不再报错；恢复后还报错说明还没卸载，稍后再试。${lifetime}`:`exit it; codex shared backend unloads the session only when idle with no other client attached; after unload ${tail}, usually stops the error; still failing -> not unloaded yet, retry later; ${lifetime}`;
  if(window.recovery==='reload_backend_then_resume')return human?`它在 Codex 的共用后台${backend}里运行，后台本身重新加载或重启后才会用上新插件，nxbridge 不会替你操作：等这个后台上的工作都可以中断时，由你重启这个后台，再${tail}（后台进程结束后这条提示自动消失）`:`runs in codex shared backend${backend}; only reloading/restarting that backend picks up the new plugin; nxbridge won't do it; when all its work can stop, user restarts that backend, then ${tail}; notice clears when that backend process ends`;
  return human?`等它空闲后退出，再${tail}`:`when idle exit, then ${tail}`;
};

export const configHomeKey=(home:string,platform:NodeJS.Platform=process.platform)=>{const value=path.resolve(home);return platform==='win32'?value.toLowerCase():value;};

export const isStaleUserWindows=(issue:any):boolean=>issue?.scope==='config'&&issue?.code==='hooks_restart_required'&&typeof issue.config_home==='string'&&Array.isArray(issue.user_windows)&&issue.user_windows.length>0;

export function staleUserWindowsMessage(configHome:string,trust:'required'|'trusted'|'unknown',windows:readonly StaleUserWindow[],human=false):string{
  if(human){
    const head=`Codex 配置目录 ${configHome} 下，你自己开的 ${windows.length} 个 Codex 窗口在插件更新或信任之前就已打开，还在用旧版 hooks 的会一直报“plugin contents changed; hook approval required”，在窗口里再信任一次也没用，要逐个退出再恢复`+(trust==='required'?'；先在 /hooks 里信任 nxbridge，再按下面处理':'')+'（nxbridge 不会动这些窗口）：';
    return [head,...windows.map(window=>`- 「${window.name}」${window.cwd?`（${window.cwd}）`:''}${window.certainty==='possible'?'可能还在用旧版 hooks（没报这个错就不用管）':'还在用旧版 hooks'}：${windowStep(window,true)}。`)].join('\n');
  }
  const possible=windows.some(window=>window.certainty==='possible');
  return `user's own codex windows (config ${configHome}) opened before nxbridge plugin change or hooks trust: hooks fail ("plugin contents changed; hook approval required") until each restarts${trust==='required'?'; user must re-trust hooks in /hooks first':''}${possible?' (possible = inferred, may be fine)':''}; nxbridge won't touch them; tell user per window, don't run yourself: `
    +windows.map(window=>`${window.name}${window.cwd?` (${window.cwd})`:''}${window.certainty==='possible'?' [possible]':''}: ${windowStep(window,false)}`).join('; ');
}


export function userWindowReloadText(windows:{name:string;session_id?:string;resume_command?:string}[]):string|undefined{
  if(!windows.length)return;
  return '你自己开的 Codex 窗口：先信任 hooks，再把每个窗口退出后恢复原会话，否则 hook 会一直报“plugin contents changed; hook approval required”：'
    +windows.map(window=>`「${window.name}」：${window.resume_command?'退出后运行 '+window.resume_command:window.session_id?'退出后运行 codex resume '+window.session_id:'退出后用原会话 ID 恢复'}`).join('；')+'。';
}
