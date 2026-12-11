import path from 'node:path';
import {BridgeError} from '../../shared/errors.js';
import {claudeHome} from '../../shared/local-paths.js';
import {readJsonAfterWrite} from '../../shared/file-observation.js';
import {processAncestors,processArguments,matchesProcess,type ProcessIdentity} from '../../process/process.js';
import {readWindowsHookIdentity} from '../../process/windows/windows-hook-identity.js';
import type {RegisterInput} from '../../types.js';
import type {SessionRecord} from './claude-inbox.js';
import {remainingTime} from '../../shared/time-budget.js';


export async function claudePosixHookHost(pid:number,timeout:number,
  ancestors=processAncestors,argsFor=processArguments):Promise<ProcessIdentity|undefined>{
  const deadline=performance.now()+timeout;
  for(const native of (await ancestors(pid,11,timeout)).slice(1)){
    const file=path.posix.basename(native.image??'');
    if([native.name,file].some(name=>/^claude(?:\.exe)?$/i.test(name))||/\/claude\/versions\/\d+\.\d+\.\d+$/.test(native.image??''))return native;
    if(![native.name,file].some(name=>name==='node'||name==='nodejs'))continue;
    const args=await argsFor(native,remainingTime(deadline,timeout)),index=args.findIndex((arg,i)=>i>0&&!arg.startsWith('-'));
    const entry=index<0?'':args[index]!,name=path.posix.basename(entry);
    if(name==='claude'||/(?:^|\/)@anthropic-ai\/claude-code\/cli\.js$/.test(entry))return native;

    if(['bridge.cjs','nxbridge.cjs','nxbridge.mjs','hook-entry.mjs','mod-entry.mjs'].includes(name)&&['hook','mod'].includes(args[index+1]??''))continue;
    throw new BridgeError('process_identity_unknown','无法区分结束钩子的 Node 宿主与外层窗口。');
  }
}

export async function claudeIdentity(expected?:string,options:{pid?:number;home?:string;skipOrigin?:boolean;timeout?:number;readNative?:()=>ReturnType<typeof readWindowsHookIdentity>}={}):Promise<{record:SessionRecord;pid:number;native:ProcessIdentity}>{
  const deadline=performance.now()+(options.timeout??10000);
  const origin=options.pid??(options.skipOrigin?process.pid:process.ppid);
  const native=process.platform==='win32'?await(options.readNative?.()??readWindowsHookIdentity(origin,undefined,'claude',options.timeout,options.skipOrigin)):undefined;
  const ancestors:ProcessIdentity[]=native?[{pid:native.pid,parentPid:native.parentPid,name:'claude.exe',image:native.image,launchImage:native.launchImage,startedAt:native.procStart,procStart:native.procStartTicks,procStartFt:native.procStart}]:(
    await processAncestors(origin,options.skipOrigin?11:10,options.timeout)
  ).slice(options.skipOrigin?1:0);
  for(const info of ancestors){
    const pid=info.pid;
    const filename=path.join(options.home??claudeHome(),'sessions',`${pid}.json`);
    let record:SessionRecord;

    try{record=await readJsonAfterWrite<SessionRecord>(filename,deadline);}
    catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，未采用旧上下文。');}
    if(!record||typeof record.sessionId!=='string')throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，未采用旧上下文。');
    if(!matchesProcess(record,info))throw new BridgeError('stale_session','Claude 会话登记与操作系统进程代次不符。');
    if(expected&&record.sessionId!==expected)throw new BridgeError('session_changed','Claude 会话已经切换，请使用当前会话 ID 重新登记。');
    if(record.sessionId)return{record,pid,native:info};
  }
  throw new BridgeError('claude_identity_missing','无法从官方会话登记核验当前 Claude 进程。');
}

export function claudeRegistration(identity:{record:SessionRecord;pid:number},address:string,questionSupport?:boolean,execution?:{configHome:string;ownedLaunch?:RegisterInput['ownedLaunch']},configHome=execution?.configHome??claudeHome()):RegisterInput{
  const {record,pid}=identity;
  const peerId=process.env.NXBRIDGE_MANAGED_PEER,marker=process.env.NXBRIDGE_OWNED_LAUNCH;
  const ownedLaunch=execution?execution.ownedLaunch:peerId&&marker?.startsWith('claude:')?{peerId,launchId:marker.slice(7)}:undefined;
  return{host:'claude',sessionId:record.sessionId,cwd:record.cwd,name:record.name??'Claude',kind:'root',...(ownedLaunch?{ownedLaunch}:{}),endpoint:{mode:'claude-inbox',address,pid,configHome,procStart:record.procStartFt??record.procStart??null,epoch:`${pid}:${record.procStartFt??record.procStart??address}:${address}`,...(questionSupport===undefined?{}:{questionSupport})}};
}
