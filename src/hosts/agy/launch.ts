import {existsSync,realpathSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {BridgeConfig,Peer} from '../../types.js';
import {resolveCli} from '../../process/host-command.js';
import {BridgeError} from '../../shared/errors.js';
import {executeContainedCommand} from '../../process/contained-command.js';
import {prependWindowsSystem32} from './hook-bundle.js';
import {neutralEnvironmentAsync} from '../../process/environment.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';

export interface AgyLaunch {
  executable:string;
  prefix:readonly string[];
  launchKey:string;
  customLaunch:boolean;
  expectedNativeImage?:string;
}
type AgyEntrySource='command'|'binary'|'path';
class MissingAgyEntry extends BridgeError{
  constructor(readonly source:AgyEntrySource,readonly executable?:string){
    super('agy_unavailable',source==='command'?'未找到当前配置的 AGY 启动命令，请改用程序完整路径。':'未找到当前系统用户安装或配置的 AGY 原生程序。');
  }
}


function installedAgy(configured?:string):string|undefined{
  const filename=process.platform==='win32'?'agy.exe':'agy';
  const installed=process.platform==='win32'?
    path.join(process.env.LOCALAPPDATA??path.join(homedir(),'AppData','Local'),'agy','bin',filename):
    path.join(homedir(),'.local','bin',filename);
  const directories=(process.env.PATH??'').split(path.delimiter).filter(directory=>path.isAbsolute(directory));
  const candidates=configured?[configured]:[...directories.map(directory=>path.join(directory,filename)),installed];
  return candidates.find(candidate=>path.isAbsolute(candidate)&&existsSync(candidate));
}

export function agyLaunch(config:BridgeConfig):AgyLaunch{
  const command=config.agyCommand;
  let executable:string,prefix:readonly string[];
  if(command){
    const [name,...args]=command;
    let file=name!;
    if(!path.isAbsolute(file)){

      if(!/[\\/]/.test(file)){
        const suffixes=process.platform==='win32'?['','.exe','.js','.mjs','.cjs']:[''];
        const found=(process.env.PATH??'').split(path.delimiter).filter(Boolean)
          .flatMap(directory=>suffixes.map(suffix=>path.join(directory,file+suffix))).find(existsSync);
        if(!found)throw new MissingAgyEntry('command',name);
        file=found;
      }
      file=path.resolve(file);
    }

    if(!existsSync(file))throw new MissingAgyEntry('command',file);
    const resolved=resolveCli('agy',file);
    executable=resolved.command;prefix=[...resolved.prefix,...args];
  }else{
    const found=installedAgy(config.agyBinary);
    if(!found)throw new MissingAgyEntry(config.agyBinary?'binary':'path',config.agyBinary);
    executable=found;prefix=[];
  }
  const expected=installedAgy(config.agyBinary);
  const expectedNativeImage=expected&&/^agy(?:\.exe)?$/i.test(path.basename(expected))?realpathSync(expected):undefined;

  const launchKey=createHash('sha256').update(JSON.stringify([executable,prefix])).digest('hex');
  return{executable,prefix,launchKey,customLaunch:!!command,...(expectedNativeImage?{expectedNativeImage}:{})};
}

export function agyLaunchFingerprint(config:BridgeConfig,peer:Pick<Peer,'model'|'effort'>):string{

  return createHash('sha256').update(JSON.stringify([config.agyCommand,config.agyBinary,peer.model,peer.effort])).digest('hex');
}

export type AgyHostDiagnostic=
  | {state:'disabled'}
  | {state:'not_installed';reason?:'configured_entry_missing';source?:AgyEntrySource;executable?:string}
  | {state:'available';version:string;executable:string}
  | {state:'unverified';reason:'custom_command'|'version_failed'|'roster_unavailable';executable?:string};


export async function inspectAgyHost(config:BridgeConfig,home:string,cwd:string,
  execute:typeof executeContainedCommand=executeContainedCommand):Promise<AgyHostDiagnostic>{
  let launch:AgyLaunch;
  try{launch=agyLaunch(config);}
  catch(error){
    if(!(error instanceof MissingAgyEntry))return {state:'unverified',reason:'version_failed'};
    return {state:'not_installed',source:error.source,
      ...(error.executable?{reason:'configured_entry_missing',executable:error.executable}:{})};
  }
  const executable=launch.expectedNativeImage;
  try{
    if(!executable||launch.prefix.length||launch.customLaunch&&realpathSync(launch.executable)!==executable)
      return {state:'unverified',reason:'custom_command',executable:launch.executable};
    const {stdout,stderr}=await execute(executable,['--version'],{
      cwd,home,env:prependWindowsSystem32(process.env),timeout:5000,maxBuffer:16*1024,
    });
    const version=redactDiagnosticText((stdout.trim()||stderr.trim()).split(/\r?\n/,1)[0]??'').slice(0,160);
    if(version)return {state:'available',version,executable};
  }catch{                               }
  return {state:'unverified',reason:'version_failed',executable};
}

export async function readAgyUsage(config:BridgeConfig,home:string,cwd:string):Promise<unknown>{
  const launch=agyLaunch(config);
  if(launch.customLaunch||!launch.expectedNativeImage)return;
  const env=process.platform==='win32'?(await neutralEnvironmentAsync({NXBRIDGE_HOME:home},true)).env:process.env;
  if(Object.entries(env).some(([key,value])=>value&&
    /^(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|GOOGLE_APPLICATION_CREDENTIALS|(?:GEMINI|GOOGLE|AGY).*BASE_URL)$/i.test(key)))return;
  const {stdout}=await executeContainedCommand(launch.executable,['usage','--json'],{
    cwd,home,env:prependWindowsSystem32(env),timeout:15000,maxBuffer:256*1024});
  return JSON.parse(stdout);
}
