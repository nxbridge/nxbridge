import {appendFile, mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {custodyRejectionMessage} from '../shared/custody-rejection.js';
import {processProbeStatus} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';

const messages={
  bootstrap_context_unavailable:{reason:'当前环境无法确认协调器能脱离本窗口独立运行，本次没有切换协调器。',step:'请在 Claude/Codex 等 AI 工具之外的普通 PowerShell 窗口里重新运行 nxbridge update。'},
  handoff_legacy_wait:{reason:'旧协调器仍有未完成的问题。',step:'处理完成后运行 nxbridge update 接班。'},
  handoff_legacy_unverified:{reason:'无法核验旧协调器的问题状态，已保留该进程。',step:'稍后运行 nxbridge update 重试。'},
  broker_generation_unknown:{reason:'无法核验当前协调器代次，更新等待确认。'},
  broker_owner_busy:{reason:'原协调器仍持有写入权，更新等待其响应。'},
  broker_owner_unverified:{reason:'连接提供的代次与写入权记录不一致，更新等待确认。'},
  broker_legacy_repair_required:{reason:'仍有已核验的旧协调器在运行。',step:'运行 nxbridge update 继续。'},
  broker_legacy_unverified:{reason:'无法核验旧协调器的归属，本次没有切换。',step:'请运行 nxbridge repair 处理旧协调器，再重新运行 nxbridge update。'},
  ECONNREFUSED:{reason:'旧入口拒绝连接。'},
  broker_shutdown_unconfirmed:{reason:'无法确认原协调器已经接受排空请求，更新等待确认。'},
  handoff_candidate_unsupported:{reason:'这个更新包不支持与当前协调器交接。',step:'请改用最新的完整发布包，再运行它的 nxbridge update。'},
  handoff_descriptor_invalid:{reason:'交接凭据与本次安装不匹配。',step:'请运行 nxbridge doctor 核对安装目录和正在服务的协调器。'},
  handoff_not_ready:{reason:'原协调器尚未释放数据库和公开地址。'},
  handoff_unsupported:{reason:'无法确认当前协调器支持本次交接，更新等待确认。'},
  broker_changed:{reason:'接班结果尚未结算时协调器代次已改变。'},
  broker_update_unconfirmed:{reason:'当前服务代次与本次安装不匹配。'}
};
export const brokerUpdateError=(code:keyof typeof messages)=>{const view=messages[code];return new BridgeError(code,view.reason+('step' in view?view.step:''));};


const codes=new Set(['ENOENT','ECONNREFUSED','ECONNRESET','EPIPE','EACCES','EPERM','ENOSPC','EIO','EBUSY','EISDIR','ETIMEDOUT',
  'timeout','broker_timeout','disconnected','starting','stopping','ipc_token_invalid','broker_generation_unknown','handoff_candidate_unsupported',
  'handoff_descriptor_invalid','handoff_not_ready','handoff_unsupported','handoff_rejected','handoff_busy','handoff_legacy_wait',
  'handoff_legacy_unverified','broker_changed','broker_update_unconfirmed','broker_startup_busy','broker_reservation_lost',
  'broker_owner_busy','broker_owner_unverified','broker_legacy_repair_required','broker_legacy_unverified','broker_shutdown_unconfirmed',
  'broker_start_pending','broker_start_failed','broker_origin_unverified','uninstalled','native_identity_unavailable','bootstrap_context_unavailable',
  'process_census_incomplete','process_identity_unknown','process_identity_invalid','process_missing']);
function knownCode(error:unknown):string|undefined{
  const code=(error as {code?:unknown}|null)?.code;
  return typeof code==='string'&&codes.has(code)?code:undefined;
}
export type BrokerUpdateFailure={phase:string;code?:string;message:string;nextStep?:string};
export function brokerUpdateFailure(phase:string,error:unknown):BrokerUpdateFailure{
  const code=knownCode(error),message=code==='handoff_rejected'?custodyRejectionMessage(error):undefined;
  const local:{reason:string;step?:string}|undefined=code&&Object.hasOwn(messages,code)?messages[code as keyof typeof messages]:undefined;
  return{phase,...(code?{code}:{}),message:message??local?.reason??'无法核验本次协调器交接。',...(local?.step?{nextStep:local.step}:{})};
}


export function brokerUpdateDiagnostics(home:string,buildId:string){
  const filename=path.join(home,'run','broker-update.log'),began=performance.now(),baseline=processProbeStatus();
  let bytes=0,written=false,reserved=false,traceError:string|undefined;
  let buffered:string[]=[];
  let writing=Promise.resolve();
  const queue=(line:string)=>{
    writing=writing.then(async()=>{
      if(traceError)return;
      try{
        if(!written){await mkdir(path.dirname(filename),{recursive:true});await writeFile(filename,line,{encoding:'utf8',mode:0o600});written=true;}
        else await appendFile(filename,line,'utf8');
      }catch(error){traceError=knownCode(error)??'write_failed';}
    });
  };
  const mark=(phase:string,details:Record<string,unknown>={})=>{
    const probes=processProbeStatus();
    const last=probes.last?{...probes.last,code:knownCode(probes.last)}:undefined;
    const value={phase,at:new Date().toISOString(),elapsedMs:Math.round(performance.now()-began),buildId,...details,
      probes:{batches:probes.batches-baseline.batches,requests:probes.requests-baseline.requests,
        nativeQueries:probes.nativeQueries-baseline.nativeQueries,nativeDurationMs:Math.round(probes.nativeDurationMs-baseline.nativeDurationMs),last}};
    const line=JSON.stringify(value)+'\n',size=Buffer.byteLength(line);
    if(bytes+size>65536){traceError??='limit_exceeded';return value;}
    bytes+=size;
    if(reserved)queue(line);else buffered.push(line);
    return value;
  };
  const measure=async<T>(phase:string,operation:string,work:()=>Promise<T>):Promise<T>=>{
    mark(phase,{operation,edge:'sent'});const sent=performance.now();
    try{const value=await work();mark(phase,{operation,edge:'settled',durationMs:Math.round(performance.now()-sent),outcome:'ok'});return value;}
    catch(error){mark(phase,{operation,edge:'settled',durationMs:Math.round(performance.now()-sent),outcome:'failed',code:knownCode(error)});throw error;}
  };
  return{mark,measure,reserved:()=>{reserved=true;for(const line of buffered)queue(line);buffered=[];},
    finish:async()=>{await writing;return{...(written?{traceLog:filename}:{}),...(traceError?{traceError}:{})};}};
}
