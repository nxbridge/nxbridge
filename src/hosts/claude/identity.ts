import path from 'node:path';
import {BridgeError} from '../../shared/errors.js';
import {claudeHome} from '../../shared/local-paths.js';
import {readJsonAfterWrite} from '../../shared/file-observation.js';
import {ancestorGenerations,processAncestors,processArguments,generationFormat,matchesProcess,type ProcessGeneration,type ProcessIdentity} from '../../process/process.js';
import {readWindowsHookIdentity} from '../../process/windows/windows-hook-identity.js';
import type {RegisterInput} from '../../types.js';
import type {SessionRecord} from './claude-inbox.js';
import {remainingTime} from '../../shared/time-budget.js';


function claudePosixQueryFailed(error:unknown):never{
  if(error instanceof BridgeError||!(error instanceof Error)||!('cmd' in error)||typeof error.cmd!=='string')throw error;
  const failure=new BridgeError('claude_session_unverified','Claude 原生进程身份查询失败，未采用旧上下文。');
  throw Object.defineProperty(failure,'cause',{value:error});
}


export async function claudePosixHookHost(pid:number,timeout:number,
  ancestors=processAncestors,argsFor=processArguments):Promise<ProcessIdentity|undefined>{
  const deadline=performance.now()+timeout;
  const chain=await ancestors(pid,11,remainingTime(deadline,timeout)).catch(claudePosixQueryFailed);
  remainingTime(deadline,timeout);
  for(const native of chain.slice(1)){
    const file=path.posix.basename(native.image??'');
    if([native.name,file].some(name=>/^claude(?:\.exe)?$/i.test(name))||/\/claude\/versions\/\d+\.\d+\.\d+$/.test(native.image??''))return native;
    if(![native.name,file].some(name=>name==='node'||name==='nodejs'))continue;
    const args=await argsFor(native,remainingTime(deadline,timeout));
    remainingTime(deadline,timeout);
    const index=args.findIndex((arg,i)=>i>0&&!arg.startsWith('-'));
    const entry=index<0?'':args[index]!,name=path.posix.basename(entry);
    if(name==='claude'||/(?:^|\/)@anthropic-ai\/claude-code\/cli\.js$/.test(entry))return native;

    if(['bridge.cjs','nxbridge.cjs','nxbridge.mjs','hook-entry.mjs','mod-entry.mjs'].includes(name)&&['hook','mod'].includes(args[index+1]??''))continue;
    throw new BridgeError('process_identity_unknown','无法区分结束钩子的 Node 宿主与外层窗口。');
  }
}

export interface ClaudeSessionIdentity {record:SessionRecord;pid:number;native:ProcessGeneration|ProcessIdentity}


export async function claudeIdentity(expected?:string,options:{pid?:number;home?:string;skipOrigin?:boolean;timeout?:number;readNative?:()=>ReturnType<typeof readWindowsHookIdentity>}={}):Promise<ClaudeSessionIdentity>{
  const timeout=options.timeout??10000,deadline=performance.now()+timeout;
  const origin=options.pid??(options.skipOrigin?process.pid:process.ppid);
  let ancestors:ClaudeSessionIdentity['native'][];
  try{
    const left=remainingTime(deadline,timeout);
    const native=process.platform==='win32'?await(options.readNative?.()??readWindowsHookIdentity(origin,undefined,'claude',left,options.skipOrigin)):undefined;
    ancestors=native?[{pid:native.pid,parentPid:native.parentPid,name:'claude.exe',image:native.image,launchImage:native.launchImage,startedAt:native.procStart,procStart:native.procStartTicks,procStartFt:native.procStart}]:(
      await ancestorGenerations(origin,options.skipOrigin?11:10,left).catch(claudePosixQueryFailed)
    ).slice(options.skipOrigin?1:0);
    remainingTime(deadline,timeout);
  }catch(error){
    if(!(error instanceof BridgeError)||error.code!=='timeout')throw error;
    throw new BridgeError('claude_session_unverified','Claude 原生进程身份核验超时，未采用旧上下文。');
  }
  const unverified=()=>new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，未采用旧上下文。');
  for(const info of ancestors){
    const pid=info.pid;
    const filename=path.join(options.home??claudeHome(),'sessions',`${pid}.json`);
    let record:SessionRecord;

    try{record=await readJsonAfterWrite<SessionRecord>(filename,deadline);}
    catch(error){
      if((error as NodeJS.ErrnoException).code==='ENOENT'&&performance.now()<deadline)continue;
      throw unverified();
    }
    if(performance.now()>=deadline||!record||typeof record.sessionId!=='string')throw unverified();
    if(!matchesProcess(record,info))throw new BridgeError('stale_session','Claude 会话登记与操作系统进程代次不符。');
    if(expected&&record.sessionId!==expected)throw new BridgeError('session_changed','Claude 会话已经切换，请使用当前会话 ID 重新登记。');
    if(record.sessionId)return{record,pid,native:info};
  }
  throw new BridgeError('claude_identity_missing','无法从官方会话登记核验当前 Claude 进程。');
}

export function claudeRegistration(identity:{record:SessionRecord;pid:number;native?:ProcessGeneration},address:string,questionSupport?:boolean,execution?:{configHome:string;configHomeExplicit?:boolean;ownedLaunch?:RegisterInput['ownedLaunch']},configHome=execution?.configHome??claudeHome()):RegisterInput{
  const {record,pid,native}=identity,procStart=record.procStartFt??record.procStart??null;

  const format=native?.startedAt===procStart?{generationFormat}:{};
  const configHomeExplicit=execution?execution.configHomeExplicit:!!process.env.CLAUDE_CONFIG_DIR;
  const peerId=process.env.NXBRIDGE_MANAGED_PEER,marker=process.env.NXBRIDGE_OWNED_LAUNCH;
  const ownedLaunch=execution?execution.ownedLaunch:peerId&&marker?.startsWith('claude:')?{peerId,launchId:marker.slice(7)}:undefined;
  return{host:'claude',sessionId:record.sessionId,cwd:record.cwd,name:record.name??'Claude',kind:'root',...(ownedLaunch?{ownedLaunch}:{}),endpoint:{mode:'claude-inbox',address,pid,configHome,...(configHomeExplicit===undefined?{}:{configHomeExplicit}),procStart,...format,epoch:`${pid}:${procStart??address}:${address}`,...(questionSupport===undefined?{}:{questionSupport})}};
}
