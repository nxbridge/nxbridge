



import {buildDoctorVerdict,buildRepairVerdict,type DiagnosticVerdict,type RepairVerdict} from './commands/doctor-verdict.js';
import {hostLabel} from '../types.js';


const BROKER_PHASE_ZH:Record<string,string>={
  preflight:'检查协调器运行环境',
  reserved:'准备切换',
  legacy_repaired:'结束已核实的旧协调器',
  prepare:'和旧协调器准备交接',
  seal:'让旧协调器交出工作',
  legacy_drain:'等旧协调器处理完手上的请求后退出',
  wait_ready:'等待新协调器就绪',
};


export function formatBrokerProgressLine(raw:string):string|undefined{
  const prefix='协调器更新进度 ';
  if(!raw.startsWith(prefix))return raw;
  try{
    const value=JSON.parse(raw.slice(prefix.length)) as {phase?:string;failedAt?:string};

    if(value.phase==='failed'){
      const at=value.failedAt?BROKER_PHASE_ZH[value.failedAt]:undefined;
      return `协调器切换没有完成${at?`（停在“${at}”这一步）`:''}`;
    }
    if(value.phase==='ready')return '协调器已就绪';
    const label=value.phase?BROKER_PHASE_ZH[value.phase]:undefined;
    if(!label)return raw;
    return `正在切换协调器：${label}…`;
  }catch{return raw;}
}

export function formatDoctorOutput(report:Record<string,any>,options:{current?:boolean}={}):string{
  const verdict:DiagnosticVerdict=report.verdict??buildDoctorVerdict(report,options);
  const lines:string[]=[`nxbridge 诊断结果：${verdict.summary_zh}`];
  const runtime=report.runtime&&!report.runtime.error?report.runtime:undefined;
  const broker=report.broker&&!report.broker.error?report.broker:undefined;
  if(!options.current&&(runtime?.buildId||broker?.state)){
    const parts:string[]=[];
    if(runtime?.buildId)parts.push(`版本：${runtime.buildId}`);
    const matches=report.bridge&&!report.bridge.error&&report.bridge.runtimeMatchesDisk===true?'，与已安装版本一致':'';
    if(broker?.serving?.pid)parts.push(`协调器：运行中（PID ${broker.serving.pid}${matches}）`);
    else if(broker?.state==='offline')parts.push('协调器：未运行（用到时自动启动）');
    if(parts.length)lines.push(parts.join(' · '));
  }
  const hostVersions=!options.current?(['claude','codex'] as const)
    .map(host=>{const version=report.compatibility?.hosts?.[host]?.version;return typeof version==='string'&&version?`${hostLabel(host)} ${version}`:undefined;})
    .filter((value):value is string=>Boolean(value)):[];
  if(hostVersions.length)lines.push(`已检查：${hostVersions.join(' · ')}`);
  const errors=verdict.issues.filter(i=>i.severity==='error');
  const warnings=verdict.issues.filter(i=>i.severity==='warning');
  const infos=verdict.issues.filter(i=>i.severity==='info');
  if(errors.length){
    lines.push('','需要处理：');
    errors.forEach((item,index)=>{
      lines.push(`${index+1}. [${item.area}] ${item.zh}`);
      if(item.step_zh)lines.push(`   下一步：${item.step_zh}`);
    });
  }
  if(warnings.length){
    lines.push('','提示：');
    for(const item of warnings){
      lines.push(`- [${item.area}] ${item.zh}`);
      if(item.step_zh)lines.push(`  下一步：${item.step_zh}`);
    }
  }


  if(infos.length){
    lines.push('','状态说明：');
    for(const item of infos){
      lines.push(`- [${item.area}] ${item.zh}`);
      if(item.step_zh)lines.push(`  可选：${item.step_zh}`);
    }
  }
  if(verdict.unchecked.length){
    lines.push('','未能检查：');
    for(const item of verdict.unchecked)lines.push(`- ${item.zh}`);
  }
  lines.push('',`完整诊断 JSON：nxbridge doctor${options.current?' --current':''} --json`);
  return lines.join('\n')+'\n';
}

export function formatRepairOutput(result:any):string{
  const verdict:RepairVerdict=result?.verdict??buildRepairVerdict(result);
  const lines:string[]=[`nxbridge 修复${result?.preview?'预览':'结果'}：${verdict.summary_zh}`];
  for(const item of verdict.items)lines.push(`- ${item.zh}`);
  if(verdict.next_command)lines.push(`下一步：运行 ${verdict.next_command}`);
  if(result?.preview===false)lines.push('提示：下次需要完整 JSON 输出时，可在命令后加上 --json。');
  else lines.push(`完整 JSON：nxbridge repair${result?.peer_id?` --member ${result.peer_id}`:''} --json`);
  return lines.join('\n')+'\n';
}

export function formatSetupOutput(result:any,command:'setup'|'update'):string{
  const verb=command==='update'?'更新':'安装';
  const lines:string[]=[];
  if(result?.dryRun){
    lines.push(`nxbridge ${verb}预演（未修改任何文件）：`);
    for(const action of result.actions??[])lines.push(`- ${action}`);
    if(result.notice)lines.push('',result.notice);
    for(const note of result.notes??[])lines.push(`说明：${note}`);
    return lines.join('\n')+'\n';
  }
  if(result?.prepared){
    lines.push(`nxbridge 本地插件源已准备好：${result.marketplace??''}`);
    if(result.notice)lines.push(result.notice);
    return lines.join('\n')+'\n';
  }
  const buildId=result?.runtime?.buildId?`（${result.runtime.buildId}）`:'';
  if(result?.brokerUpdateFailure){

    const reason=String(result.brokerUpdateFailure.message??'');
    const told=typeof result.notice==='string'&&reason.length>0&&result.notice.includes(reason.replace(/[。.]+$/,''));
    lines.push(told?`nxbridge 新版文件已写入${buildId}。`:`nxbridge 文件已写入${buildId}，但协调器尚未切换：${reason}`);
  }else{
    lines.push(`nxbridge 已${verb}${buildId}${result?.brokerRestarted?' · 协调器已切换':''}。`);
  }
  if(result?.notice)lines.push(result.notice);
  if(Array.isArray(result?.next)&&result.next.length){
    lines.push('','下一步：');
    result.next.forEach((step:string,index:number)=>lines.push(`${index+1}. ${step}`));
  }
  if(Array.isArray(result?.notes)&&result.notes.length){
    lines.push('','说明：');
    for(const note of result.notes)lines.push(`- ${note}`);
  }
  lines.push('','提示：下次需要完整 JSON 输出时，可在命令后加上 --json。');
  return lines.join('\n')+'\n';
}

export function formatUninstallOutput(result:any,home:string):string{
  const lines:string[]=[];
  if(result?.dryRun){
    lines.push(`nxbridge 卸载预演（未修改任何文件${result.purge?'，含清除本地数据':''}）：`);
    for(const action of result.actions??[])lines.push(`- ${action}`);
    if(result.notice)lines.push('',result.notice);
    return lines.join('\n')+'\n';
  }
  if(result?.removed){

    const homeNamed=typeof result.notice==='string'&&result.notice.includes(home);
    lines.push(`nxbridge 已卸载${result.purged?'（含配置、账本和消息记录）':homeNamed?'':`（配置与记录保留在 ${home}）`}。`);
  }else{
    lines.push('nxbridge 卸载未完全完成：');
    for(const failure of result?.failures??[])lines.push(`- ${failure}`);
  }
  if(result?.notice)lines.push(result.notice);
  if(Array.isArray(result?.notes)&&result.notes.length){
    lines.push('','说明：');
    for(const note of result.notes)lines.push(`- ${note}`);
  }
  return lines.join('\n')+'\n';
}
