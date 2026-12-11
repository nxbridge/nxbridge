import {CLAUDE_RESUME_FLAG_HOLD} from './claude/claude-resume.js';


const versionProbeCommand=(exe:string)=>process.platform==='win32'
  ?`& '${exe.replaceAll("'","''")}' --version`
  :`'${exe.replaceAll("'","'\\''")}' --version`;


export const LAUNCH_VERSION_PROBE_TEXT={
  desktop:(exe:string,detail:string)=>`暂时没能运行 ${exe} 核验版本（${detail}），所以没有启动。一直不行的话，在独立终端${process.platform==='win32'?'（PowerShell）':''}运行 ${versionProbeCommand(exe)}，看能不能正常显示版本号。`,
  codexNewSession:'这个配置目录下的 Codex 程序暂时都没能核验版本，所以没有新建后台 Codex。可以在独立终端用平时启动 Codex 的命令加 --version 运行一次，看能不能正常显示版本号。',
  unavailable:{zh:'暂时没能核验程序版本。一直不行的话，在独立终端用平时启动它的命令加 --version 运行一次，看能不能正常显示版本号。',
    en:'Program version could not be verified. If it persists, run the usual launch command with --version in an independent terminal to check it works.'},
  retrying:{zh:'暂时没能核验程序版本，nxbridge 会自动重试。一直不行的话，在独立终端用平时启动它的命令加 --version 运行一次，看能不能正常显示版本号。',
    en:'Program version could not be verified (retrying automatically). If it persists, run the usual launch command with --version in an independent terminal to check it works.'},
};


const entryFailures=new Set(['profile_version_unsupported','launch_version_unreadable','launch_image_ambiguous','launch_profile_missing','launch_command_missing','launch_command_invalid','invalid_config']);
const otherDeterministicFailures=new Set(['launch_provenance_missing','original_home_changed','cwd_mismatch','session_not_found','session_ambiguous','session_invalid','resume_not_found','rollout_not_found','bootstrap_policy_unsupported','dedicated_mode_unsupported','workspace_untrusted','trust_required','restart_config_probe_unsupported',CLAUDE_RESUME_FLAG_HOLD]);

const retryableRestartConfigFailures=new Set(['restart_provider_unavailable','restart_provider_conflict','restart_config_unavailable','restart_config_probe_unavailable']);
export const retryableRestartConfigFailure=(code:string|undefined)=>retryableRestartConfigFailures.has(code??'');

const launchReadFailures=new Set(['invalid_config','session_not_found','resume_not_found','rollout_not_found']);
export const launchReadFailureNeedsRecheck=(code:string|undefined)=>launchReadFailures.has(code??'');
export const deterministicEntryFailure=(code:string|undefined)=>entryFailures.has(code??'');
export function deterministicLaunchFailure(error:unknown):boolean{
  const code=(error as {code?:string})?.code;
  return deterministicEntryFailure(code)||otherDeterministicFailures.has(code??'');
}

