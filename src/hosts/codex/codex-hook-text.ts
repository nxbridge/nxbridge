                                  
import path from 'node:path';
import { homedir } from 'node:os';

export const trustRequiredAdvice='nxbridge hooks need re-trust: user opens /hooks in a Codex window using this config dir and trusts nxbridge; tell user';

export function configHookTrustMessage(configHome:string,human=false):string{
  return human
    ?`Codex 配置目录 ${configHome} 里 nxbridge 的 hooks 还没信任：在使用这个配置目录的任意一个 Codex 窗口里打开 /hooks，信任 nxbridge。`
    :trustRequiredAdvice;
}

                                                               
export function codexResumeCommand(sessionId:string,configHome?:string,platform:NodeJS.Platform=process.platform):string{
  const fallback=path.join(homedir(),'.codex'),win=platform==='win32';
  const same=(a:string,b:string)=>win?path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase():path.resolve(a)===path.resolve(b);
  if(!configHome||same(configHome,fallback))return 'codex resume '+sessionId;
  return win?`$env:CODEX_HOME='${configHome.replace(/'/g,"''")}'; codex resume ${sessionId}`:`CODEX_HOME='${configHome.replace(/'/g,"'\\''")}' codex resume ${sessionId}`;
}

export type HookRefreshState='waiting_idle'|'restarting'|'blocked'|'held'|'bootstrap_required'|'service_outdated';
export interface HookRefreshBlocker {pid:number;image?:string}
const imageName=(image:string)=>image.split(/[\\/]/).pop()||image;
const blockerName=(blocker:HookRefreshBlocker,human:boolean)=>human
  ?`进程 ${blocker.pid}${blocker.image?`（${imageName(blocker.image)}）`:''}`
  :`PID ${blocker.pid}${blocker.image?` (${imageName(blocker.image)})`:''}`;
                                                      
                                                                              
export function hookRefreshMessage(state:HookRefreshState,command:string,human=false,blocker?:HookRefreshBlocker,reason?:string):string{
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
  if(state==='held')return human
    ?'这个后台 Codex 的自动重启没能确认完成，已暂停给它投递，消息都保留着，确认结果后自动恢复。'+(command?`等它空闲后在 Codex 之外的终端运行 ${command}，或查看 nxbridge status。`:'运行 nxbridge status 查看要执行的命令。')
    :'auto-restart of this bg codex not confirmed; delivery held (msgs kept) until restart result verified; tell user: '+(command?`when idle run ${command} outside codex, or check nxbridge status`:'check nxbridge status for the command')+"; don't retry yourself";
                                      
  if(state==='service_outdated'){command||='nxbridge update';return human
    ?`nxbridge 后台服务还是旧版本，暂时没法自动重启这个后台 Codex：在 Codex 之外的普通终端运行一次 ${command} 让新版接手，之后会在它空闲时自动按原会话重启；如果更新本身报错，按它给出的提示处理，或运行 nxbridge doctor 查看。`
    :`nxbridge service still runs old build; bg codex auto-restart waits for new service; tell user: run ${command} once from a normal terminal outside codex, then auto-restart at idle; if update itself errors, follow its message or nxbridge doctor`;}
  if(state==='bootstrap_required'){command||='nxbridge bootstrap';return human
    ?`这个后台 Codex 要重启才能用上更新后的插件，但 nxbridge 的独立后台还没启动，没法自动重启：在普通 PowerShell 运行一次 ${command}，之后 nxbridge 会在它空闲时自动按原会话重启。`
    :`bg codex needs restart to load updated plugin; auto-restart unavailable until bootstrap; tell user: run ${command} once in a normal PowerShell, then nxbridge auto-restarts it when idle`;}
  return human
    ?'Codex 插件更新前这个后台会话就已经在运行；等 hooks 已信任、它空闲时，nxbridge 会按原会话自动重启它（会话和历史保留），不用操作。'
    :'codex plugin changed after this bg session started; nxbridge auto-restarts it (same session) once hooks trusted + idle; no action';
}

                                                          
export function hookOpenRestartNotice(human=true):string{
  return human?'Codex 已信任新版 hooks，但这个后台会话还在用旧的信任状态：先按原会话重启它（会话和历史保留），再打开。'
    :'hooks trusted on disk but this bg session runs old snapshot; restarting it (same session) before opening';
}

export type HookRefreshUnavailableReason='records_invalid'|'attempts_invalid';
                                                                           
export function hookRefreshUnavailableMessage(reason:HookRefreshUnavailableReason,file:string,human=false,archiveKey?:string):string{
                                   
  if(reason==='attempts_invalid'){const where=archiveKey?(human?`${file}（记录 ${archiveKey}）`:`${file} (key ${archiveKey})`):file;return human
    ?`nxbridge 的 Codex 自动重启记录损坏，原内容保留在 ${where}。为安全已暂停给相关后台 Codex 投递，消息都保留着：等它们空闲后，按 nxbridge status 里每个后台给出的命令在 Codex 之外的终端各运行一次，完成后自动恢复投递。`
    :`codex auto-restart state corrupt; original state kept at ${where}; delivery to affected bg codex held, msgs kept; tell user: when idle run each member's command from nxbridge status outside codex; don't retry yourself`;}
  return human
    ?`nxbridge 读不了 Codex 插件刷新记录（${file}），后台 Codex 的自动重启已停用，记录原样保留，消息投递不受影响。插件更新后要让后台 Codex 用上新插件：等它空闲后在 Codex 之外的终端运行 nxbridge restart codex --member <成员ID>（成员 ID 见 nxbridge status）。`
    :`codex hooks refresh records unreadable (${file}); auto-restart off, file kept, delivery unaffected; tell user: to load updated plugin, when bg codex idle run nxbridge restart codex --member <id> outside codex`;
}

                                                                    
export function mcpCleanupMessage(processes:readonly {pid:number;image?:string}[],human=false):string{
  const list=processes.map(item=>human?`${item.pid}${item.image?`（${imageName(item.image)}）`:''}`:`${item.pid}${item.image?` (${imageName(item.image)})`:''}`).join(human?'、':', ');
  return human
    ?`后台 Codex 重启后，旧的 MCP 服务进程 ${list} 退出尚未确认（可能还在运行），nxbridge 没法确认能安全结束它；不需要的话可以自己结束，确认退出后这条提示会自动消失。`
    :`after bg codex restart, exit of old MCP process(es) ${list} not confirmed (may still run); nxbridge could not safely end them; info only, user may end them if unneeded`;
}

                                            
export function userWindowReloadText(windows:{name:string;session_id?:string;resume_command?:string}[]):string|undefined{
  if(!windows.length)return;
  return '你自己开的 Codex 窗口：先信任 hooks，再把每个窗口退出后恢复原会话，否则 hook 会一直报“plugin contents changed; hook approval required”：'
    +windows.map(window=>`「${window.name}」：${window.resume_command?'退出后运行 '+window.resume_command:window.session_id?'退出后运行 codex resume '+window.session_id:'退出后用原会话 ID 恢复'}`).join('；')+'。';
}
