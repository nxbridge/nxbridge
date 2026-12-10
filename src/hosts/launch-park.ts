import path from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { currentLaunchProfileSource, latestLaunchObservations, profileState, type LaunchProfileAffinity } from './launch-profiles.js';
import { desktopHostImages, relaunchHostImage } from './host-image.js';
import { sameHostImage } from './host-launch.js';
import { executableStamp, sessionEvidenceFile } from './session-launch.js';
import {sameDirectory} from '../shared/files.js';
import {HOST_METADATA} from '../shared/host-metadata.js';
import type { BridgeConfig, Peer } from '../types.js';
import { deterministicLaunchFailure, launchReadFailureNeedsRecheck } from './launch-failure.js';
import {CLAUDE_RESUME_FLAG_HOLD} from './claude/claude-resume.js';
export { deterministicLaunchFailure, launchReadFailureNeedsRecheck } from './launch-failure.js';

export interface LaunchPark {code:string;fingerprint:string;configHome?:string;proof?:LaunchProfileAffinity}
const fileStamp=(file:string|undefined)=>{if(!file)return null;try{const s=statSync(file);return[file,s.size,s.mtimeMs];}catch{return[file,'missing'];}};
const codexConfigInputs=(home:string,cwd:string)=>{
  const files=[fileStamp(path.join(home,'config.toml'))];

  for(let directory=path.resolve(cwd);;directory=path.dirname(directory)){
    files.push(fileStamp(path.join(directory,'.codex','config.toml')));
    if(path.dirname(directory)===directory)break;
  }
  return files;
};
const claudePrerequisites=(home:string,cwd:string)=>{
  try{const value=JSON.parse(readFileSync(path.join(home,'.claude.json'),'utf8')),project=value.projects?.[cwd.replaceAll('\\','/')]??value.projects?.[cwd];return[value.hasCompletedOnboarding,project?.hasTrustDialogAccepted,value.bypassPermissionsModeAccepted];}
  catch(error){return[(error as NodeJS.ErrnoException).code??'invalid'];}
};

export function launchInputFingerprint(home:string,config:BridgeConfig,peer:Pick<Peer,'host'|'sessionId'|'cwd'>,configHome:string,proof:LaunchProfileAffinity={},code?:string):string{
  if(code===CLAUDE_RESUME_FLAG_HOLD){
    const command=config.claudeCommand??[],entry=command[0],script=command[1];
    return createHash('sha256').update(JSON.stringify([peer.host,peer.sessionId,peer.cwd,configHome,config.claudeHome,config.claudeBinary,command,
      ...[entry,script,proof.executable].filter((value):value is string=>!!value).map(executableStamp)])).digest('hex');
  }
  const state=profileState(home),all=[...latestLaunchObservations(state),...state.profiles].filter(value=>value.host===peer.host&&sameDirectory(value.configHome,configHome));
  const exact=all.filter(value=>value.sourceSession===peer.sessionId),records=exact.length?exact:proof.executable?all.filter(value=>value.id===proof.profileId||sameHostImage(value.exe,proof.executable!,peer.host)):all;
  const source=currentLaunchProfileSource(state,peer.host,proof.profileSource,configHome);
  if(source&&!records.includes(source))records.push(source);
  const metadata=peer.host==='agy'?undefined:HOST_METADATA[peer.host];
  const binary=peer.host==='agy'?config.agyBinary:config[metadata!.binaryKey],command=metadata?config[metadata.commandKey]:undefined,pinHome=metadata?config[metadata.homeKey]:undefined;
  const executables=[proof.executable,binary,...(command??[]).slice(0,2),...records.map(value=>value.exe)].filter((value):value is string=>!!value);
  let history:unknown;try{history=fileStamp(peer.sessionId?sessionEvidenceFile(peer.host,configHome,peer.sessionId):undefined);}catch(error){history=[(error as {code?:string}).code??'history_unavailable'];}
  const successors=executables.map(value=>desktopHostImages(value,peer.host)).map(value=>value?[value.version,value.images.map(executableStamp)]:null);
  const present=(directory:string)=>{try{return statSync(directory).isDirectory();}catch{return false;}};
  const input=[peer.host,peer.sessionId,peer.cwd,configHome,pinHome,binary,command,[proof.executable,proof.profileId,...(proof.profileSource?[proof.profileSource]:[])],present(peer.cwd),present(configHome),records.map(value=>[value.id,value.exe,value.version,value.capturedAt]),executables.flatMap(value=>[executableStamp(value),executableStamp(relaunchHostImage(value,peer.host))]),successors,history,peer.host==='codex'?codexConfigInputs(configHome,peer.cwd):claudePrerequisites(configHome,peer.cwd),fileStamp(path.join(configHome,'settings.json')),fileStamp(path.join(home,'run','background-state.json'))];
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
export function parkLaunchFailure(error:unknown,home:string,config:BridgeConfig,peer:Pick<Peer,'host'|'sessionId'|'cwd'>,configHome:string,proof:LaunchProfileAffinity={}):LaunchPark|undefined{
  if(!deterministicLaunchFailure(error)||launchReadFailureNeedsRecheck((error as {code?:string})?.code))return;
  const inputs={configHome,proof:{...(proof.executable?{executable:proof.executable}:{}),...(proof.profileId?{profileId:proof.profileId}:{}),...(proof.profileSource?{profileSource:proof.profileSource}:{})}};
  const code=(error as {code:string}).code;
  return{code,...inputs,fingerprint:launchInputFingerprint(home,config,peer,inputs.configHome,inputs.proof,code)};
}
