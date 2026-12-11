import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import {bridgeHome} from '../../shared/local-paths.js';
import {isElevated} from '../../process/permissions.js';
import {loadConfig} from '../../config/load.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import {hostEnabled} from '../../config/host-enabled.js';
import {runCli} from '../../process/host-command.js';
import { brokerCall } from '../../ipc/ipc.js';
import { configClient } from '../../hosts/codex/stdio-codex.js';
import {describeError} from '../../shared/errors.js';
import {retryClock} from '../../integration/mcp/model-output.js';
import { inspectInstallation } from '../../install/installation.js';
import { providerRetryInfo } from '../../broker/health/turn-health.js';
import { activeRuntime, inspectRuntime } from '../../install/runtime-install.js';
import { launchDiagnostics, launchStatus, selectHostLaunch } from '../../hosts/host-launch.js';
import { loopbackProxyNames, persistentEnvironment } from '../../process/environment.js';
import { latestLaunchObservations, profileState } from '../../hosts/launch-profiles.js';
import {readJson} from '../../shared/files.js';
import { execFileSync } from 'node:child_process';
import { resolveNodeRuntime, supportedNode } from '../../install/node-runtime.js';
import { configurationStatus } from '../../config/configuration.js';
import { probeClaudeBackground } from '../../hosts/claude/claude-capability.js';
import { platformCompatibility, versionCompatibility, TESTED_VERSIONS } from '../../install/compatibility.js';
import { installedCacheStatus } from '../../install/installation.js';
import { auditOwnedProcesses } from '../../process/process-audit.js';
import { managedRuntimes, managedRuntimeState } from '../../hosts/managed-runtimes.js';
import { backgroundState } from '../../hosts/background-state.js';
import { inspectCodexRegistration } from '../../hosts/codex/codex-registration.js';
import { hookTrustMessage } from '../../hosts/codex/codex-hook-trust.js';
import { configHomeKey, configHookTrustMessage, hookRefreshIssueMessage, hookRefreshUnavailableMessage, hookRefreshUnavailableReason, isStaleUserWindows, mcpCleanupMessage, staleUserWindowsMessage, userWindowReloadText } from '../../hosts/codex/codex-hook-text.js';
import type { TargetSelector } from '../../broker/pairing/admin-target.js';
import { inspectBrokerOutageLedger,outageLedgerDiagnosticText } from '../../broker/broker-outage.js';
import {inspectAgyHost,type AgyHostDiagnostic} from '../../hosts/agy/launch.js';
import { windowsHelperStatus } from '../../process/windows/windows-hook-identity.js';
import { containedCommandStatus } from '../../process/contained-command.js';
import { redactDiagnosticView } from '../../shared/diagnostic-redaction.js';
import { hostLabel, type Host } from '../../types.js';
import type {Room,RoomMemberView} from '../../shared/room-model.js';
import { inspectLegacyBrokers, legacyBrokerView } from '../../broker/broker-legacy.js';
import { observe } from './broker-command.js';
import { buildDoctorVerdict } from './doctor-verdict.js';

type DoctorRoomRoster=Pick<Room,'id'|'kind'|'paused'>&{members:Pick<RoomMemberView,'member_id'|'host'|'enabled'>[]};


export function doctorRoomRoster(rooms:unknown):DoctorRoomRoster[]|undefined{
  if(!Array.isArray(rooms))return;
  return rooms.map(({id,kind,paused,members}:DoctorRoomRoster)=>({
    id,kind,paused,
    members:(members??[]).map(({member_id,host,enabled})=>({member_id,host,enabled})),
  }));
}


export function doctorGeminiInUse(config:ReturnType<typeof loadConfig>,rooms:DoctorRoomRoster[]|undefined):boolean|undefined{
  if(!hostEnabled(config,'agy'))return false;
  const source=config.partnerProfiles?.agy?.source;
  if(config.enabledHosts?.agy===true||config.agyBinary||config.agyCommand?.length||source&&source!=='recommended')return true;
  return rooms?.some(room=>room.members.some(member=>member.host==='agy'&&member.enabled!==false));
}
export async function diagnoseGeminiHost(config:ReturnType<typeof loadConfig>,home:string,cwd:string,rooms:DoctorRoomRoster[]|undefined,
  inspect:typeof inspectAgyHost=inspectAgyHost):Promise<AgyHostDiagnostic&{enabled:boolean}>{
  const enabled=hostEnabled(config,'agy');
  if(!enabled&&!rooms)return{state:'unverified',reason:'roster_unavailable',enabled};
  const member=rooms?.some(room=>room.members.some(value=>value.host==='agy'))===true;
  return {...(enabled||member?await inspect(config,home,cwd):{state:'disabled' as const}),enabled};
}
const outageLedgerReport=(home:string)=>{
  const outageLedgerIssue=inspectBrokerOutageLedger(home);
  return outageLedgerIssue?{outageLedger:outageLedgerDiagnosticText(outageLedgerIssue),outageLedgerIssue}:{outageLedger:null};
};

export async function diagnoseCodexCapabilities(config:ReturnType<typeof loadConfig>,home:string,cwd:string):Promise<Record<string,unknown>>{


  const inventory=await runCli('codex',['plugin','list','--json','--marketplace','nxbridge-local'],{config,home}).then(raw=>{
      const value=JSON.parse(raw),plugins=Array.isArray(value)?value:value.plugins??value.installed??value.data;
      if(!Array.isArray(plugins))throw Error('Codex 插件清单不是数组');
      return plugins;
  }).catch(error=>({error:describeError(error)}));
  const client=await configClient(config,home);
  try{
    const methods:[string,unknown][]=[['config/read',{includeLayers:false,cwd}],['configRequirements/read',{}],['hooks/list',{cwds:[cwd]}],['mcpServerStatus/list',{}]];
    const reads=await Promise.allSettled(methods.map(([method,params])=>client.request(method,params,{timeout:12000})));
    const values=Object.fromEntries(reads.map((result,index)=>[methods[index]![0],result.status==='fulfilled'?result.value:{error:describeError(result.reason)}]));
    values['plugin list']=inventory;
    const features=values['config/read'].config?.features??{};
    const hooks=(values['hooks/list'].data??[]).flatMap((row:any)=>row.hooks??[]).filter((hook:any)=>hook.pluginId?.includes('nxbridge')||hook.sourcePath?.includes('nxbridge'));
    const plugins=(Array.isArray(values['plugin list'])?values['plugin list']:[]).filter((plugin:any)=>plugin.name==='nxbridge'||[plugin.id,plugin.pluginId,plugin.name].includes('nxbridge@nxbridge-local'));
    const servers=(values['mcpServerStatus/list'].data??[]).filter((server:any)=>server.name?.includes('claude'));
    return{
      namespaces:{nonPrefixed:features.non_prefixed_mcp_tool_names??null,codeMode:features.code_mode??null,strictThirdParty:features.code_mode_only_strict_3p_tools??false},
      managedFeatures:values['configRequirements/read'].requirements?.featureRequirements??null,
      providerRetries:providerRetryInfo(values['config/read'].config),
      hooks:hooks.map((hook:any)=>({event:hook.eventName,enabled:hook.enabled,trust:hook.trustStatus,currentHash:hook.currentHash})),
      plugin:plugins.map((plugin:any)=>({name:plugin.name??'nxbridge',version:plugin.version,installPath:plugin.installPath,installed:plugin.installed,enabled:plugin.enabled,disabledReason:plugin.disabledReason})),
      mcp:servers.map((server:any)=>({name:server.name,tools:Object.keys(server.tools??{}),authStatus:server.authStatus})),
      errors:Object.fromEntries(Object.entries(values).filter(([,value])=>value.error).map(([key,value])=>[key,value.error])),
      reception:hooks.some((hook:any)=>hook.enabled&&['trusted','managed'].includes(hook.trustStatus))?'已信任的 hooks 可参与兼容取件':'主路径用 App Server；embedded hooks 需在 /hooks 完成信任',
    };
  }finally{await client.close();}
}


export async function diagnoseCurrent(selector:TargetSelector,home=bridgeHome()):Promise<Record<string,unknown>>{
  const [context,ping]=await Promise.all([
    brokerCall<{status:unknown;problems?:unknown;codex?:{configHome?:string;cwd:string};codexTargets?:{configHome?:string;cwd:string}[]}>('doctor.current',selector,{home,start:false}),
    brokerCall('ping',{}, {home,start:false}),
  ]);
  const runtime=inspectRuntime(home),current=activeRuntime(home),result:Record<string,unknown>={status:context.status,
    ...(Array.isArray(context.problems)?{problems:context.problems}:{}),
    runtime:{buildId:current?.buildId,brokerBuildId:ping.runtime?.buildId,matchesDisk:!!current?.buildId&&current.buildId===ping.runtime?.buildId,
      drift:runtime.drift,activeDirectoryDrift:runtime.activeDirectoryDrift,missingCacheFiles:runtime.missingCacheFiles},
    notice:'只读事实；只处理已核验的 nxbridge 自有原因，不改信任、用户配置或其他会话，不自动重发消息。'};
  const codexTargets=(context.codexTargets?.length?context.codexTargets:context.codex?[context.codex]:[]).filter(target=>Boolean(target.configHome));
  const readCodexHooks=async(target:{configHome?:string;cwd:string})=>{
    let client;
    try{
      const config={...loadConfig(home),codexHome:target.configHome};
      client=await configClient(config,home,selectHostLaunch('codex',config,{home,cwd:target.cwd,configHome:target.configHome}));
      const hooks=await client.request('hooks/list',{cwds:[target.cwd]},{timeout:5000});
      return (hooks.data??[]).flatMap((row:any)=>row.hooks??[]).filter((hook:any)=>hook.pluginId==='nxbridge@nxbridge-local').map((hook:any)=>({event:hook.eventName,enabled:hook.enabled,trust:hook.trustStatus}));
    }catch(error){return{error:describeError(error)};}finally{await client?.close();}
  };
  if(codexTargets.length===1){
    result.hooks=await readCodexHooks(codexTargets[0]!);
  }else if(codexTargets.length>1){
    const checked=await Promise.all(codexTargets.map(async target=>({cwd:target.cwd,configHome:target.configHome,hooks:await readCodexHooks(target)})));
    result.hooks=checked[0]!.hooks;
    result.codexHooks=checked;
  }
  result.degraded=(ping.degraded??[]).map((value:{stage:string;count:number;retryAt:number})=>({stage:value.stage.split(':')[0],count:value.count,retryAt:retryClock(value.retryAt)}));
  Object.assign(result,outageLedgerReport(home));
  const redacted=redactDiagnosticView(result) as Record<string,unknown>;
  redacted.verdict=buildDoctorVerdict(redacted,{current:true});
  return redacted;
}


const section=async(run:()=>unknown):Promise<unknown>=>{try{return await run();}catch(error){return{error:describeError(error)};}};

export async function probeDoctorBroker(
  home:string,
  deps:{observe?:typeof observe;inspectLegacy?:typeof inspectLegacyBrokers}={},
):Promise<unknown>{
  const observed=await (deps.observe??observe)(home);
  if(observed.state==='serving'||observed.state==='offline')return observed;
  const legacy=await (deps.inspectLegacy??inspectLegacyBrokers)(home,{exclude:observed.serving,deadline:performance.now()+5000,resources:false});
  return{...observed,legacy:{verified:legacy.verified.map(legacyBrokerView),unverified:legacy.unverified}};
}

export async function diagnose(
  home=bridgeHome(),
  deps:{observe?:typeof observe;inspectLegacy?:typeof inspectLegacyBrokers}={},
):Promise<Record<string,unknown>>{
  const cwd=process.cwd();
  const result:Record<string,unknown>={node:process.version,platform:process.platform,elevated:await section(isElevated),home,cwd,installation:await section(()=>inspectInstallation(home)),runtime:await section(()=>inspectRuntime(home))};
  let config=DEFAULT_CONFIG;
  try{config=loadConfig(home);}catch(error){result.configError=describeError(error)+'（以下检查按默认配置进行）';}
  if(process.platform==='win32')result.windowsHelper=await section(()=>({...windowsHelperStatus(home),repairCommand:'nxbridge update'}));
  result.controlProcesses=await section(()=>containedCommandStatus(home));
  Object.assign(result,outageLedgerReport(home));
  const pinned=(await section(()=>activeRuntime(home)?.node)) as string|undefined,quote=(value:string)=>"'"+value.replaceAll("'",process.platform==='win32'?"''":"'\\''")+"'";
  if(typeof pinned==='string'){
    const exists=existsSync(pinned);let version:string|null=null,fallback:string|null=null,error:string|null=null;
    try{if(exists)version=execFileSync(pinned,['--version'],{encoding:'utf8',windowsHide:true,timeout:3000}).trim();else fallback=resolveNodeRuntime(pinned);}catch(value){error=describeError(value);}
    result.nodeRuntime={pinned,exists,version,supported:version?supportedNode(version):null,current:process.execPath,pathChanged:path.resolve(pinned).toLowerCase()!==path.resolve(process.execPath).toLowerCase(),fallback,error,repairCommand:`${process.platform==='win32'?'& ':''}${quote(process.execPath)} ${quote(path.join(home,'bin','nxbridge.cjs'))} update`,notice:'Node 安装目录改变后，update 会修复运行入口、命令、未被用户改动的 shell 包装和插件注册。若全局命令或 MCP 的 Node 路径已失效，先用上面的完整命令修复，再重新加载插件。'};
  }
  result.launches=await section(()=>launchStatus(home,config,cwd));
  result.configuration=await section(()=>configurationStatus(home));
  result.codexRegistration=await section(()=>inspectCodexRegistration(home));
  result.pluginCaches=await section(()=>installedCacheStatus(home));
  result.processes=await section(()=>auditOwnedProcesses(home));
  result.holderScope='持有者核验只覆盖本安装已登记的窗口和后台；未加载 nxbridge 插件或使用其他配置目录的进程不在观察范围内。';
  let native:ReturnType<typeof managedRuntimes>[number]['value'][]=[];
  result.managedRuntimes=await section(()=>{native=managedRuntimes(home).map(record=>record.value);return Promise.all(native.map(async value=>{
    const {launchEnvironment,profileSource,profileSourceDecision,...summary}=value;
    return{...summary,ownership:'本安装的启动记录',dedicatedProof:value.dedicated===true?'启动时已核验，停止前仍需重新核验':'尚未核验独占性',processState:await managedRuntimeState(home,value)};
  }));});
  result.background=await section(()=>backgroundState(home)??null);
  const receipts=['broker','codex-app-server','claude-background','claude-child'].flatMap(role=>{
    const file=path.join(home,'run','launch-'+role+'.json');
    try{return[{role,...readJson<Record<string,unknown>>(file)}];}
    catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT'?[]:[{role,error:'启动诊断记录无法读取：'+describeError(error)}];}
  });
  result.ownedEnvironment=await section(()=>{const persistent=persistentEnvironment();return{receipts,warnings:latestLaunchObservations(profileState(home)).filter(value=>native.some(runtime=>runtime.pid===value.sourcePid&&runtime.procStart===value.sourceGeneration)).flatMap(value=>loopbackProxyNames(value.env).filter(key=>value.env[key]!==persistent[key]).map(key=>({host:value.host,pid:value.sourcePid,variable:key,message:'检测到窗口使用了一个系统环境里没有设置的本地代理（来自窗口登记时的记录，不是实时读取）。如果后台会话连不上模型服务，先检查这个代理。'})))};});
  const compatibility:Partial<Record<Host,ReturnType<typeof versionCompatibility>>>={};
  const probeVersion=async(host:import('../../types.js').PluginHost)=>{
    const launch=selectHostLaunch(host,config,{home}),version=(await runCli(host,['--version'],{launch,home})).trim(),reported=launchDiagnostics(launch).text(version);
    compatibility[host]={...versionCompatibility(host,version),reported};
    return reported;
  };
  const probes:[string,()=>Promise<unknown>][]=[
    ['codexVersion',()=>probeVersion('codex')],
    ['claudeVersion',()=>probeVersion('claude')],
    ['claudePlugin',async()=>{
      const listed=JSON.parse(await runCli('claude',['plugin','list','--json'],{config,home}));
      const plugins=Array.isArray(listed)?listed:listed.plugins??listed.installed??[];
      return plugins.filter((p:any)=>JSON.stringify([p.id,p.name]).includes('nxbridge')).map((p:any)=>({id:p.id??p.name,enabled:p.enabled,scope:p.scope,version:p.version}));
    }],
    ['bridge',async()=>{
      const [s,identity]=await Promise.all([brokerCall('status',{}, {home,start:false}),brokerCall('ping',{}, {home,start:false})]),current=activeRuntime(home);
      const rooms=doctorRoomRoster(s.rooms);
      result.managedRecovery=s.capabilities?.managedRecovery??[];
      result.retirements=s.capabilities?.retirements??[];const rawIssues=s.capabilities?.integrationIssues??s.integrationIssues??[],integrationIssues=rawIssues.map((issue:any)=>{

        if(issue.scope==='config'&&issue.code==='hooks_trust_required'&&issue.config_home)
          return{...issue,message:[configHookTrustMessage(issue.config_home,true),rawIssues.some((other:any)=>isStaleUserWindows(other)&&configHomeKey(other.config_home)===configHomeKey(issue.config_home))?undefined:userWindowReloadText(issue.user_windows??[])].filter(Boolean).join('\n')};
        if(isStaleUserWindows(issue))return{...issue,message:staleUserWindowsMessage(issue.config_home,issue.trust??'unknown',issue.user_windows,true)};
        if(issue.code==='mcp_cleanup_incomplete'&&Array.isArray(issue.processes)&&issue.processes.length)return{...issue,message:mcpCleanupMessage(issue.processes,true)};
        if(issue.code==='hooks_refresh_unavailable'&&issue.file)return{...issue,message:hookRefreshUnavailableMessage(hookRefreshUnavailableReason(issue.reason),issue.file,true,issue.archive_key)};
        if(issue.code==='hooks_refresh_pending')return{...issue,message:hookRefreshIssueMessage(issue,true)};
        const peer=s.peers.find((peer:any)=>peer.id===issue.peerId);
        return peer&&(issue.code==='hooks_trust_required'||issue.code==='hooks_restart_required')?{...issue,message:hookTrustMessage(peer,issue.code,true)}:issue;
      });
      return{runtime:identity.runtime??null,runtimeMatchesDisk:current?.buildId&&identity.runtime?.buildId?current.buildId===identity.runtime.buildId:null,pairs:s.pairs??(s.pair?[s.pair]:[]),
        ...(rooms?{rooms}:{}),...(Array.isArray(s.problems)?{problems:s.problems}:{}),
        peers:s.peers,endpoints:s.endpoints,capabilities:s.capabilities,degraded:s.degraded??identity.degraded??[],integrationIssues,mod_read_diagnostics:s.mod_read_diagnostics??[],communicationTips:s.communicationTips,pending:s.messages.filter((m:any)=>['accepted','unknown','held'].includes(m.state)).map((m:any)=>({id:m.id,state:m.state,error:m.error}))};
    }],
    ['codexCapabilities',()=>diagnoseCodexCapabilities(config,home,cwd)],
  ];
  const checks=await Promise.allSettled(probes.map(([,run])=>run()));
  checks.forEach((r,i)=>{result[probes[i]![0]]=r.status==='fulfilled'?r.value:{error:describeError(r.reason)};});
  result.claudeBackground=await section(()=>probeClaudeBackground(args=>runCli('claude',args,{config,home})));
  result.broker=await section(()=>probeDoctorBroker(home,deps));
  const bridge=result.bridge as {rooms?:DoctorRoomRoster[]}|undefined;
  const geminiInUse=doctorGeminiInUse(config,bridge?.rooms);
  if(geminiInUse!==undefined)result.geminiInUse=geminiInUse;
  result.geminiHost=await diagnoseGeminiHost(config,home,cwd,bridge?.rooms);
  result.compatibility={platform:platformCompatibility(),hosts:Object.fromEntries((['codex','claude'] as const).map(host=>[host,compatibility[host]??{status:'unavailable'}]))};
  result.localIpc={tokenPresent:existsSync(path.join(home,'run','token')),directoryMode:existsSync(home)&&process.platform!=='win32'?(statSync(home).mode&0o777).toString(8):null};
  result.notes=[`已验证版本：${(['codex','claude'] as const).map(host=>`${hostLabel(host)} ${TESTED_VERSIONS[host].join('、')}`).join('；')}。其他版本以能力检查与实际测试为准。`,'控制面工具列表不等同于已有线程已加载新插件；首轮工具可用性由原生集成测试验证。','Claude 会话登记本身不证明 Mod 已加载；实际工具回执与上下文观察才能提供更强证据。组织限制、项目信任和原生入站审批均沿用宿主。','unknown 表示接受情况不确定，不表示发送失败；显式窗口存在性无法核实时保持未知。'];
  const redacted=redactDiagnosticView(result) as Record<string,unknown>;
  redacted.verdict=buildDoctorVerdict(redacted);
  return redacted;
}
