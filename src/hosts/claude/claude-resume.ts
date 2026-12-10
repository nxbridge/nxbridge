import path from 'node:path';
import {realpathSync} from 'node:fs';
import {BridgeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import type {HostLaunch} from '../host-launch.js';

export const CLAUDE_RESUME_FLAG_HOLD='claude_resume_flags_unsupported';
export const CLAUDE_RESUME_FLAG_COMMAND='nxbridge config get hosts.claude.command';
const forkingOptions=new Set(['--disable-slash-commands','--fork-session','--permission-mode']);

function knownForkingOption(prefix:readonly string[]):string|undefined{
  for(const arg of prefix){
    if(arg==='--')break;
    const option=arg.split('=',1)[0]!;
    if(forkingOptions.has(option))return option;
  }
}


export function assertClaudeResumeOptions(launch:HostLaunch,nativeImage?:string):void{
  if(launch.method!=='command')return;
  const {command,prefix}=launch.executable;
  const isOfficialScript=/\/node_modules\/@anthropic-ai\/claude-code\/(?:cli\.js|cli-wrapper\.cjs)$/i.test((prefix[0]??'').replaceAll('\\','/'));
  const direct=/^claude(?:\.exe)?(?:\.old\.\d+)?$/i.test(path.basename(command))||
    !!nativeImage&&sameDirectory(command,nativeImage);
  if(!direct&&!isOfficialScript)return;
  const option=knownForkingOption(isOfficialScript?prefix.slice(1):prefix);
  if(option)throw new BridgeError(CLAUDE_RESUME_FLAG_HOLD,option);
}

export function claudeResumeFlagStep(flag:string,human=true):string{
  const option=forkingOptions.has(flag)?flag:'';
  return human?option?
    `请用 nxbridge config set hosts.claude.command 去掉这个参数（${CLAUDE_RESUME_FLAG_COMMAND} 可查看当前值），改好后会自动继续。`:
    `请检查这个启动命令（${CLAUDE_RESUME_FLAG_COMMAND} 可查看），让它恢复时沿用原会话，改好后会自动继续。`:
    option?`Tell the user: remove that option with nxbridge config set hosts.claude.command (${CLAUDE_RESUME_FLAG_COMMAND} shows the current value); nxbridge continues automatically afterwards.`:
    `Tell the user: check the command with ${CLAUDE_RESUME_FLAG_COMMAND} and adjust it to resume the original session; nxbridge continues automatically afterwards.`;
}

export function claudeResumeFlagCopy(flag:string,alive:boolean):{zh:string;en:string}{
  const option=forkingOptions.has(flag)?flag:'';
  const zhTail=alive?'，它继续用旧版插件工作':'，消息保留原状态';
  const enTail=alive?' and keeps working with the old plugin':', and messages keep their recorded state';
  if(!option)return {
    zh:`nxbridge 配置的 Claude 启动命令（hosts.claude.command）在恢复会话时另开了一个新会话，所以暂停自动恢复；原会话保留${zhTail}。${claudeResumeFlagStep(flag)}`,
    en:`nxbridge's configured Claude command (hosts.claude.command) started a different session on resume, so automatic recovery is paused; the original session is kept${enTail}. ${claudeResumeFlagStep(flag,false)}`,
  };
  return {
    zh:`nxbridge 配置的 Claude 启动命令（hosts.claude.command）里有参数 ${option}，恢复会话时会另开一个新会话，所以没有重启后台 Claude；原会话保留${zhTail}。${claudeResumeFlagStep(flag)}`,
    en:`nxbridge's configured Claude command (hosts.claude.command) contains ${option}, which starts a different session on resume, so background Claude was not restarted; the original session is kept${enTail}. ${claudeResumeFlagStep(flag,false)}`,
  };
}


export function claudePtyHistoryMatches(selector:string,transcript:string,configHome:string,sessionId:string):boolean{
  if(!path.isAbsolute(selector)||!path.isAbsolute(transcript)||!/^[a-f0-9-]{36}$/i.test(sessionId))return false;
  try{
    const file=realpathSync.native(selector),observed=realpathSync.native(transcript),projects=realpathSync.native(path.join(configHome,'projects'));
    const normalize=(value:string)=>process.platform==='win32'?value.toLowerCase():value;
    const relative=path.relative(normalize(projects),normalize(file)),parts=relative.split(path.sep);
    return normalize(file)===normalize(observed)&&parts.length===2&&parts[0]!=='.'&&parts[0]!=='..'&&
      !path.isAbsolute(relative)&&parts[1]===normalize(sessionId+'.jsonl');
  }catch{return false;}
}
