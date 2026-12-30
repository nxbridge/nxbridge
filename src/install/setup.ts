import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, unlinkSync } from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import {bridgeHome} from '../shared/local-paths.js';
import {CLI_PATH,PACKAGE_ROOT,COLLABORATION_GUIDE_PATH,CLI_OPS_SOURCE_PATH} from '../shared/package-location.js';
import {delay} from '../shared/time.js';
import {HOST_METADATA,HOST_INSTALLATION,MARKETPLACE_HOSTS} from '../shared/host-metadata.js';
import {collectHostProbes,probeMarketplaces,subsetEntry,onlyGemini,insufficientHosts,installationReceipt,type MarketHomes} from './setup-hosts.js';
import {ensureHome} from '../ipc/home.js';
import {preflightIpcTokenRepair,repairIpcToken} from './ipc-token-repair.js';
import {clearBrokerUpgradePending,pendingBuildSince,readBrokerUpgradePending,sameBrokerUpgrade,type BrokerUpgradePending} from '../ipc/broker-upgrade.js';
import {clearUpgradeRetry} from '../ipc/broker-upgrade-retry.js';
import {scheduleBrokerUpgradeResume} from '../ipc/broker-upgrade-trigger.js';
import {brokerUpdateError} from './broker-update-diagnostics.js';
import {loadConfig} from '../config/load.js';
import {privateDirectory} from '../process/permissions.js';
import {runCli} from '../process/host-command.js';
import {BridgeError,describeError} from '../shared/errors.js';
import {launchSelectionFailure} from '../hosts/launch-entry-error.js';
import {type BridgeConfig,type PluginHost as Host} from '../types.js';
import { commandKey, homeKey, launchDiagnostics, launchMetadata, selectHostLaunch } from '../hosts/host-launch.js';
import {installedCodexNamespace} from '../hosts/codex/codex-registration.js';
import {trustStepZh} from '../hosts/codex/codex-hook-text.js';
import { chooseUserProfile } from '../hosts/launch-profiles.js';
import { managedRuntimes, managedRuntimeState } from '../hosts/managed-runtimes.js';
import { ensureConfiguration, writeConfiguration } from '../config/configuration.js';
import { configClient } from '../hosts/codex/stdio-codex.js';
import {unresolvedShutdownNotes} from '../storage/process-retirements.js';
import { pruneProcessOwnership, releaseOwnedOfflineStatus, type OfflineLedgerIssue } from '../process/process-cleanup.js';
import { brokerCall } from '../ipc/ipc.js';
import { removeInstalledWrappers, updateInstalledWrappers } from '../hosts/shell.js';
import {agyPluginDirectoryAbsent} from '../hosts/agy/plugin.js';
import { agyHookDirectory } from '../hosts/agy/hook-bundle.js';
import { configuredAgyDirectory, nativeAgyPlugin, preflightAgyPlugin, installAgyPlugin, uninstallAgyPlugin, type AgyPluginControl } from './agy-plugin.js';
import {AgyPluginTicket,agyInstallLimit,agyPluginIssue,deferAgyPlugin,pluginChanged,sameAgySetup,type AgySyncState} from './agy-plugin-ticket.js';
import {agyPluginInstallCommand,preparePrivateAgyPlugin,privateAgyPlugin,removeAgyDirectory} from './agy-plugin-files.js';
import {agyPluginAccessText,agyPluginText} from '../shared/agy-plugin-text.js';
import { hostEnabled } from '../config/host-enabled.js';
import { cacheBelongsTo, installedCacheDirectories, inside, markMarketplace, ownsMarketplace, planShim, recoverManagedFiles, removeManagedFiles, type ManagedFile } from './installation.js';
import { generationFormat, processIdentity } from '../process/process.js';
import { ownedProcessState } from '../process/process-stop.js';
import { knownNativeProcesses } from '../process/native-processes.js';
import { processRegistryRoot } from '../process/owned-processes.js';
import { reserveBrokerStartup, type StartupReservation } from '../broker/broker-startup.js';
import { brokerOwnerFile, withBrokerOwnerGuard } from '../broker/broker-owner.js';
import { inspectLegacyBrokers } from '../broker/broker-legacy.js';
import { shutdownResponsiveBroker } from '../broker/broker-shutdown.js';
import { updateBroker, type BrokerUpdate } from './setup-broker.js';
import { activeRuntime, assertRuntimeLedgerCompatibility, fileHashes, pluginFileHashes, ownsRuntime, pendingBrokerRuntime, pointerDetails, pruneRuntimes, publishSource, requireRuntimeManifest, runtimeEntriesChanged, runtimeManifest, stageRuntime, verifyPublish, type RuntimeCandidate } from './runtime-install.js';
import { supportedNode } from './node-runtime.js';
import { probeClaudeBackground, saveClaudeBackground, type ClaudeBackgroundCapability } from '../hosts/claude/claude-capability.js';
import { platformCompatibility, versionCompatibility, requireCodexVersion } from './compatibility.js';
import { hostControlFailure } from '../hosts/host-control.js';
import { redactDiagnosticText } from '../shared/diagnostic-redaction.js';
import { commitActivation, commitCache, recoverSetup, repairCodexCache, withSetupRecoveryLock } from './setup-journal.js';
import { pruneRetainedCodexCaches, recoverRetainedCaches, withRetainedCodexCaches } from './plugin-cache-retention.js';
import { atomicWriteFile } from '../storage/atomic-file.js';
import { processRegistryDirectory } from '../process/owned-processes.js';
import { verifyBackgroundContext } from '../hosts/background-preflight.js';
import { claudeLaunchPrerequisite } from '../hosts/claude/claude-autonomy.js';
import { windowsHookIdentityHelper, windowsTemporaryDirectory, withWindowsIdentityHome } from '../process/windows/windows-hook-identity.js';
import { registerTestDirectory } from '../process/test-processes.js';

export const MARKETPLACE='nxbridge-local';
const setupStartupWaitMs=30000;

const pluginInventoryArgs=(host:Host)=>['plugin','list','--json',...(host==='codex'?['--marketplace',MARKETPLACE]:[])];
interface ConfigChange {keyPath:string;before:unknown;after:unknown;replacing?:unknown}
interface PendingSetup {
  runtimeDirectory:string;buildId:string;source:string;binDirectory:string|null;
  commands?:Partial<Record<Host,string[]|null>>;hostHomes:MarketHomes;requestedHomes?:MarketHomes;
  agyDirectory?:string;agyDirectoryPresent?:true;agyWriteId?:string|null;
}
interface SetupState extends AgySyncState {version:1;changes:ConfigChange[];claudeInstalled:boolean;codexInstalled:boolean;marketplace:string;claudeMarketplace?:boolean;codexMarketplace?:boolean;managedFiles?:ManagedFile[];cacheDirectories?:{host:Host;directory:string}[];cacheInventory?:{host:Host;directory:string;nativeVersion:string|null;observedAt:string}[];hostHomes?:MarketHomes;pendingSetup?:PendingSetup;brokerUpgradePending?:BrokerUpgradePending;pendingReloadGuidance?:{buildId:string;reloadRequired:Record<Host,boolean>;codexPluginChanged:boolean}}
export interface SetupServices {
  agy?:typeof nativeAgyPlugin;
  run:(host:Host,args:string[])=>Promise<string>;
  control:typeof configClient;
  broker:typeof brokerCall;
  shutdown:typeof shutdownResponsiveBroker;
  progress?:(message:string)=>void;
  codexDirectory:string;
  claudeDirectory:string;
  binDirectories:string[];
  pathValue:string;
  nodeVersion:string;
  entry:string;

  nativeProcesses:()=>Promise<{pid:number;startedAt:string}[]>;
  backgroundPreflight:(home:string)=>Promise<void>;
  resumeUpgrade?:typeof scheduleBrokerUpgradeResume;
  checkpoint?:(step:string)=>void;
}
const freshState=(home:string):SetupState=>({version:1,changes:[],claudeInstalled:false,codexInstalled:false,marketplace:path.join(home,'marketplace')});

async function purgeInstallation(target:string,startup:StartupReservation):Promise<void>{
  const run=path.join(target,'run'),stateFile=path.join(target,'setup-state.json');
  const directory=lstatSync(run,{throwIfNoEntry:false});
  if(directory&&!directory.isDirectory())throw new BridgeError('broker_owner_unverified','运行目录无法核验，未清除私有数据。');
  await withBrokerOwnerGuard(target,async()=>{
    const {verified,unverified}=await inspectLegacyBrokers(target,{resources:true,ledgerMustBeClosed:true});
    if(verified.length||unverified.length)throw new BridgeError('broker_legacy_unverified','旧协调器尚未确认退出，未清除私有数据。');
    await startup.assertCurrent();
    const state=readJson<SetupState>(stateFile);
    if(!state.disabled||state.pendingSetup)throw new BridgeError('setup_changed','安装状态已改变，未清除私有数据。');

    atomicJson(stateFile,{...freshState(target),disabled:true});
    for(const name of readdirSync(target))if(name!=='run'&&name!=='setup-state.json')rmSync(path.join(target,name),{recursive:true,force:true});
    const retained=new Set([path.basename(brokerOwnerFile(target)),'broker-startup.db','broker-upgrade-resume.db'].flatMap(name=>[name,name+'-journal',name+'-wal',name+'-shm']));
    for(const name of readdirSync(run)){

      if(!retained.has(process.platform==='win32'?name.toLowerCase():name))rmSync(path.join(run,name),{recursive:true,force:true});
    }
  });
}

const servicesFor=(home:string,input:Partial<SetupServices>,config=loadConfig(home))=>{

  let codexDirectory=input.codexDirectory,claudeDirectory=input.claudeDirectory;
  return{run:(host:Host,args:string[])=>runCli(host,args,{config,home,timeout:30000}),control:(selected=config)=>configClient(selected,home),broker:brokerCall,shutdown:shutdownResponsiveBroker,nodeVersion:process.versions.node,entry:CLI_PATH,nativeProcesses:()=>knownNativeProcesses(home,'codex',codexDirectory??selectHostLaunch('codex',config,{home}).configHome),backgroundPreflight:verifyBackgroundContext,...input,
    get codexDirectory(){return codexDirectory??=selectHostLaunch('codex',config,{home}).configHome;},set codexDirectory(value:string){codexDirectory=value;},
    get claudeDirectory(){return claudeDirectory??=selectHostLaunch('claude',config,{home}).configHome;},set claudeDirectory(value:string){claudeDirectory=value;},
  };
};
function items(raw:string):any[]{
  const value=JSON.parse(raw);
  const list=Array.isArray(value)?value:value?.marketplaces??value?.plugins??value?.installed??value?.data;
  if(!Array.isArray(list)||list.some(item=>!item||typeof item!=='object'||Array.isArray(item)))
    throw new BridgeError('invalid_inventory','宿主没有返回可识别的插件或市场清单。');
  return list;
}
const ownedPlugin=(value:any)=>value.id===`nxbridge@${MARKETPLACE}`||value.pluginId===`nxbridge@${MARKETPLACE}`||value.name===`nxbridge@${MARKETPLACE}`||value.name==='nxbridge'&&(value.marketplace===MARKETPLACE||value.marketplaceName===MARKETPLACE);
const pluginPresent=(values:any[])=>values.some(value=>ownedPlugin(value)&&value.installed!==false);
const marketplaceSource=(value:any)=>value?.source?.path??value?.source?.source?.path??value?.path??value?.root??value?.installLocation;
const missingHost=(error:unknown)=>['cli_missing','launch_command_missing','ENOENT'].includes((error as NodeJS.ErrnoException)?.code??'');
const alreadyGone=(error:unknown)=>/not found|not installed|不存在|未安装|unknown marketplace/i.test(describeError(error));
function legacyMarketplace(root:string,home:string):boolean{
  try{return sameDirectory(readJson<{home:string}>(path.join(root,'plugins','codex','runtime.json')).home,home)&&readJson<{name:string}>(path.join(root,'.agents','plugins','marketplace.json')).name===MARKETPLACE;}catch{return false;}
}
function ownedMarketplace(root:string,home:string,state?:SetupState):boolean{
  return ownsMarketplace(root,home)||legacyMarketplace(root,home)||!!state&&sameDirectory(state.marketplace,root);
}
function assertMarketplace(home:string,state?:SetupState):void{
  const root=path.join(home,'marketplace');
  if(existsSync(root)&&readdirSync(root).length&&!ownedMarketplace(root,home,state))throw new BridgeError('marketplace_conflict',`${root} 已有非 nxbridge 管理的内容，未覆盖。`);
}

const object=(value:unknown):Record<string,any>=>typeof value==='object'&&value!==null&&!Array.isArray(value)?value as Record<string,any>:{};
const feature=(value:unknown):Record<string,any>=>typeof value==='boolean'?{enabled:value}:object(value);

const equal=(a:unknown,b:unknown)=>a===b||a!==undefined&&b!==undefined&&isDeepStrictEqual(JSON.parse(JSON.stringify(a)),JSON.parse(JSON.stringify(b)));
const codexPayload=(root:string)=>path.join(root,'.nxbridge-payload','codex');
const codexManifest=(directory:string)=>path.join(directory,'.codex-plugin','plugin.json');



async function codexPublicationVersion(home:string,configHome:string,plugins:any[],source?:{directory:string;repaired:Set<string>;checkpoint?:(step:string)=>void}):Promise<string|undefined>{
  let records=plugins.filter(value=>value.installed!==false);

  if(!records.length){
    const file=path.join(configHome,'config.toml'),configured=existsSync(file)?(parse(readFileSync(file,'utf8')) as Record<string,any>).plugins?.[`nxbridge@${MARKETPLACE}`]:undefined;
    const stateFile=path.join(home,'setup-state.json'),state=existsSync(stateFile)?readJson<SetupState>(stateFile):undefined;
    if(configured!==undefined&&state?.codexInstalled===true){
      const published=codexManifest(path.join(home,'marketplace','plugins','codex'));
      const version=existsSync(published)?readJson<{version?:string}>(published).version??'local':undefined;
      if(version!==undefined)records=[{version,installed:true}];
    }
  }
  if(!records.length)return;
  const root=path.join(configHome,'plugins','cache',MARKETPLACE,'nxbridge'),active=new Set<string>();
  for(const record of records){
    const directory=typeof record.installPath==='string'?path.resolve(record.installPath):typeof record.version==='string'?path.resolve(root,record.version):undefined;
    if(!directory||!sameDirectory(path.dirname(directory),root)||typeof record.version==='string'&&record.version!==path.basename(directory))throw new BridgeError('installed_cache_missing',`原生 nxbridge 清单中的版本和路径不属于 ${configHome} 的同一个缓存目录；未发布新版插件源。请确认 Codex 命令与配置目录配套后重试。`);
    if(await repairCodexCache(home,configHome,directory,source?.directory,source?.checkpoint))source?.repaired.add(directory);
    active.add(path.basename(directory));
  }
  if(active.size!==1)throw new BridgeError('launch_home_unknown','原生清单报告了多个 nxbridge 活动缓存版本，未发布新版插件源；请确认 Codex 命令使用的唯一配置目录后重新运行 update。');
  return[...active][0]!;
}

function codexManifestBytes(content:Buffer,version:string):Buffer{
  const manifest=JSON.parse(content.toString('utf8'));
  return manifest.version===version?content:Buffer.from(JSON.stringify({...manifest,version},null,2)+'\n');
}

function publishCodexVersion(root:string,version:string):void{
  const manifest=codexManifest(path.join(root,'plugins','codex')),content=codexManifestBytes(readFileSync(codexManifest(codexPayload(root))),version);
  if(readFileSync(manifest).equals(content))return;
  atomicWriteFile(manifest,content);
}

const namespaceFields=[['non_prefixed_mcp_tool_names','server_names'],['code_mode','direct_only_tool_namespaces']] as const;
type CodexNamespace='nxbridge'|'claude';
const pluginSetupEntry='runtime-setup.mjs';



function namespaceBaseline(current:unknown,field:string,servers:Record<string,unknown>,previous?:ConfigChange):unknown{
  if(!previous)return current;
  const names=(value:unknown):unknown[]=>{
    const entries=object(value)[field];
    return Array.isArray(entries)?entries:[];
  };
  const installed=[previous.after,previous.replacing];
  const owned=['claude','nxbridge'].filter(name=>!names(previous.before).includes(name)&&installed.some(value=>names(value).includes(name)));
  if(installed.some(value=>equal(current,value))&&!owned.some(name=>Object.hasOwn(servers,name)&&names(current).includes(name)))return previous.before;
  const list=names(current).slice(),length=list.length;
  for(const name of owned){
    const index=list.indexOf(name);
    if(index!==-1&&!Object.hasOwn(servers,name))list.splice(index,1);
  }
  return list.length===length?current:{...object(current),[field]:list};
}

export function namespaceChanges(config:Record<string,any>,previous:ConfigChange[]=[],namespace:CodexNamespace='nxbridge'):ConfigChange[]{
  return namespaceFields.map(([name,field])=>{
    const keyPath='features.'+name,current=config.features?.[name]??null;
    const before=namespaceBaseline(current,field,object(config.mcp_servers),previous.find(change=>change.keyPath===keyPath));
    const settings=feature(before),list=Array.isArray(settings[field])?settings[field]:[];

    const global=field==='server_names'&&settings.enabled===true&&settings[field]===undefined;
    const after={...settings,...(field==='server_names'?{enabled:true}:{}),...(global?{}:{[field]:list.includes(namespace)?list:[...list,namespace]})};
    return{keyPath,before,after};
  });
}



function preparePluginMcp(files:Map<string,Buffer>,host:Host,target:string,neutral:boolean|undefined):void{
  const mcp=JSON.parse(files.get('.mcp.json')!.toString('utf8'));
  const [name,...others]=Object.keys(mcp.mcpServers);
  if(!name||others.length)throw new BridgeError('publish_invalid',`${host} 插件应当只声明一个 nxbridge MCP 服务。`);
  const server=mcp.mcpServers[name];
  server.command=process.execPath;
  server.args[0]=path.join(target,'bridge.cjs');
  if(neutral!==undefined){
    const namespace=host==='codex'?(neutral?'nxbridge':'claude'):(neutral?'bridge':'codex');
    mcp.mcpServers={[namespace]:server};
    const hooksFile='hooks/hooks.json',raw=files.get(hooksFile);
    if(host==='codex'&&raw){
      const hooks=JSON.parse(raw.toString('utf8'));
      for(const group of hooks.hooks?.PostToolUse??[])for(const hook of group.hooks??[]){
        if(hook.type==='mcp_tool'&&hook.tool==='nxbridge_hook'&&hook.server===name)hook.server=namespace;
      }
      files.set(hooksFile,Buffer.from(JSON.stringify(hooks)+'\n'));
    }
  }
  files.set('.mcp.json',Buffer.from(JSON.stringify(mcp,null,2)+'\n'));
}

export async function preparePlugins(home=bridgeHome(),options:{packageRoot?:string;launcher?:string;hosts?:Host[];codexVersion?:(payload:string)=>Promise<string>}={}):Promise<string>{

  await withWindowsIdentityHome(home,async()=>{
    await ensureHome(home,true);
    if(process.platform==='win32'){
      const ownRegistry=processRegistryDirectory(home);
      if(existsSync(ownRegistry)){
        await privateDirectory(processRegistryRoot(),true);
        await privateDirectory(ownRegistry,true,true);
      }
    }
  });
  const root=path.join(home,'marketplace');
  const stateFile=path.join(home,'setup-state.json'),state=existsSync(stateFile)?readJson<SetupState>(stateFile):undefined;assertMarketplace(home,state);

  const hosts=options.hosts??MARKETPLACE_HOSTS;
  let codexVersion:string|undefined;

  if(hosts.includes('codex')&&!options.codexVersion){
    const manifest=codexManifest(path.join(root,'plugins','codex'));
    if(existsSync(manifest))codexVersion=readJson<{version?:string|null}>(manifest).version??'local';
    if((state?.codexInstalled||existsSync(manifest))&&(typeof codexVersion!=='string'||!codexVersion))throw new BridgeError('installed_cache_missing','无法核验已发布的 Codex 插件版本，未准备新版插件源；请运行 nxbridge update，通过原生清单恢复。');
  }
  mkdirSync(root,{recursive:true});markMarketplace(root,home);

  const neutral=!options.codexVersion&&codexVersion!==undefined?installedCodexNamespace(home)==='nxbridge':
    existsSync(path.join(options.packageRoot??PACKAGE_ROOT,pluginSetupEntry))?true:undefined;
  for(const host of hosts){
    const target=path.join(root,'plugins',host);
    const source=path.join(options.packageRoot??PACKAGE_ROOT,'plugins',host),files=new Map<string,Buffer>();
    fileHashes(source,[],files);
    const json=(value:unknown)=>Buffer.from(JSON.stringify(value,null,2)+'\n');
    const references='skills/partner/references';
    files.set(references+'/collaboration.md',readFileSync(options.packageRoot?path.join(options.packageRoot,'nxbridge-collaboration.md'):COLLABORATION_GUIDE_PATH));
    if(!options.packageRoot&&!files.has(references+'/cli-ops.md')&&existsSync(CLI_OPS_SOURCE_PATH))files.set(references+'/cli-ops.md',readFileSync(CLI_OPS_SOURCE_PATH));
    files.set('runtime.json',json({node:process.execPath,entry:options.launcher??CLI_PATH,home,...(options.launcher?{launcher:options.launcher}:{})}));
    preparePluginMcp(files,host,target,neutral);

    const targets=host==='codex'?[codexPayload(root),target]:[target];
    for(const directory of targets){

      if(host==='codex'&&directory===target&&options.codexVersion)codexVersion=await options.codexVersion(codexPayload(root));
      const previous=existsSync(directory)?fileHashes(directory):{};
      for(const [file,content] of files){
        const published=host==='codex'&&directory===target&&file==='.codex-plugin/plugin.json'&&codexVersion!==undefined?codexManifestBytes(content,codexVersion):content;
        const destination=path.join(directory,file);
        if(existsSync(destination)&&readFileSync(destination).equals(published))continue;
        mkdirSync(path.dirname(destination),{recursive:true});atomicWriteFile(destination,published);
      }

      for(const file of Object.keys(previous))if(!files.has(file))unlinkSync(path.join(directory,file));
    }
  }
  if(hosts.includes('codex')){
    mkdirSync(path.join(root,'.agents','plugins'),{recursive:true});
    atomicJson(path.join(root,'.agents','plugins','marketplace.json'),{name:MARKETPLACE,plugins:[{name:'nxbridge',source:{source:'local',path:'./plugins/codex'},policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Productivity'}]});
  }
  if(hosts.includes('claude')){
    mkdirSync(path.join(root,'.claude-plugin'),{recursive:true});

    const version=readJson<{version:string}>(path.join(root,'plugins','claude','.claude-plugin','plugin.json')).version;
    atomicJson(path.join(root,'.claude-plugin','marketplace.json'),{name:MARKETPLACE,owner:{name:'nxbridge'},plugins:[{name:'nxbridge',source:'./plugins/claude',description:'Claude 与 Codex 的平等搭档通信',version}]});
  }
  ensureConfiguration(home);
  return root;
}





export interface CodexUpdateTargets {owned:{id:string;name:string}[];user:{name:string;sessionId?:string;configHome?:string}[];autoRestartAvailable?:boolean}



function codexReloadSteps(targets?:CodexUpdateTargets,trustPending=true,pluginChanged=true):string[]{
  const first=trustPending&&pluginChanged?'先信任 hooks，再':'';

  const userLine=pluginChanged
    ?`你自己开的 Codex 窗口：${first}逐个退出再恢复原会话，在那之前可能一直报“plugin contents changed; hook approval required”；哪些窗口受影响、各自怎么恢复，以 nxbridge status 里的清单为准（在 Codex 共用后台里运行的窗口可能还要重启后台）。`
    :`你自己开的 Codex 窗口：这次更新没有改 Codex 插件的 hooks${trustPending?'':'，不需要重新信任'}；窗口里 nxbridge 的工具要等这个窗口退出再恢复原会话后才用上新版，不急的话下次重开时自然生效。已有窗口如果还在报“plugin contents changed”，按 nxbridge status 里的清单处理。`;
  const autoOwned=`nxbridge 后台的 Codex：${first?'信任 hooks 后，':''}nxbridge 会在它们空闲时自动按原会话重启，不用操作（忙着的等这一轮做完）。`;
  if(!targets)return[
    `nxbridge 后台的 Codex：${first}等它空闲后运行 nxbridge restart codex（有多个可选的 Codex 会话时，加 --member <成员 ID>，成员 ID 见 nxbridge status）。`,
    userLine,
  ];
  const owned=targets.owned.map(peer=>`「${peer.name}」：nxbridge restart codex --member ${peer.id}`);
  const bootstrapOwned='nxbridge 后台的 Codex：要重启才能用上新插件，但独立后台还没启动，没法自动重启：先在普通 PowerShell 运行一次 nxbridge bootstrap，之后 nxbridge 会在它们空闲时自动按原会话重启。';
  return[
    ...(owned.length?[targets.autoRestartAvailable?autoOwned:targets.autoRestartAvailable===false?bootstrapOwned:`nxbridge 后台的 Codex：${first}等它空闲后运行（不要在对应的 Codex 里运行；完成前不要关闭终端）：`+owned.join('；')+'。']:[]),
    ...(targets.user.length?[userLine]:[]),
  ];
}

export type ServiceNotSwitched={reason:string;log?:string;serving:'old'|'new'|'unchanged'|'unknown';nextStep?:string};
export function updateGuidance(reloadRequired:Record<Host,boolean>,hookTrustRequired?:boolean,codexTargets?:CodexUpdateTargets,codexPluginChanged=true,serviceNotSwitched?:ServiceNotSwitched,waiting?:'busy'|'unconfirmed'|'recheck',hosts:readonly Host[]=MARKETPLACE_HOSTS):{next:string[];notice:string}{
  const trust=hookTrustRequired===true?(serviceNotSwitched
    ?'另外，Codex 里 nxbridge 的 hook 需要重新信任才会生效：'+trustStepZh()+'；用了别的配置目录的 Codex 要分别信任。'
    :'先做这一步：Codex 里 nxbridge 的 hook 需要重新信任才会生效。'+trustStepZh()+'；用了别的配置目录的 Codex 要分别信任。')
    :hookTrustRequired===undefined&&reloadRequired.codex&&codexPluginChanged?'先做这一步：新开一个 Codex 窗口，打开 /hooks；如果 nxbridge 的 hook 显示内容已变更，就在这个窗口里信任它（已经开着的窗口里看到的可能不准，信任也可能无效）；用了别的配置目录的 Codex 要分别检查。':undefined;
  if(waiting)return{
    notice:waiting==='busy'?'新版本已安装，等成员手头的操作完成后会自动切换，不需要你操作。':
      waiting==='recheck'?'新版文件已安装，切换结果还没确认。下次使用 nxbridge 时会自动核对当前服务。':'新版本已安装，切换结果还没确认，会自动继续，不需要你操作。',
    next:hookTrustRequired===true&&trust?[trust]:[],
  };
  if(serviceNotSwitched?.serving==='new')return{
    notice:'新版协调器已经在运行，会话和消息记录都保留着。'+(serviceNotSwitched.nextStep?serviceNotSwitched.reason.replace(/[。.]+$/,'')+'。':''),
    next:[...(serviceNotSwitched.nextStep?[serviceNotSwitched.nextStep]:[]),...(hookTrustRequired===true&&trust?[trust]:[])],
  };
  const next=serviceNotSwitched
    ?[serviceNotSwitched.nextStep??'协调器切换结果还没确认，请重新运行 nxbridge update 完成切换；会话和消息记录都保留着。',...(hookTrustRequired===true&&trust?[trust]:[])]
    :[
    ...(reloadRequired.claude?['支持自动重载的 Claude 窗口会在空闲时尝试加载新版插件。若窗口提供 /reload-plugins 命令，也可在空闲时手动执行。请以宿主实际加载的版本为准。如在用 codex MCP 备用入口，再到 /mcp 重新连接。']:[]),
    ...(trust?[trust]:[]),
    ...(reloadRequired.codex?codexReloadSteps(codexTargets,hookTrustRequired!==false,codexPluginChanged):[]),
  ];

  const serving=serviceNotSwitched?.serving==='old'?'旧版协调器仍在工作，会话和消息不受影响。'
    :serviceNotSwitched?.serving==='unchanged'?'原协调器仍在运行，版本与已安装的文件一致。会话和消息记录都保留着。'
    :'现在运行的是哪个版本的协调器、能否连上，暂时确认不了；会话和消息记录都保留着。';
  const base=serviceNotSwitched
    ?`更新没有全部完成：新版运行文件和插件已经装好，但协调器的切换还没确认。${serviceNotSwitched.reason.replace(/[。.]+$/,'')}。${serving}`
    :'更新完成，运行文件已复制到 nxbridge 私有目录，原工程目录可以移走或删除。';
  const marketNames=hosts.map(host=>HOST_METADATA[host].label).join(' 和 ');
  const notice=serviceNotSwitched?base:reloadRequired.claude||reloadRequired.codex?base+(hookTrustRequired===true
    ?'插件内容有变化。Codex 里 nxbridge 的 hook 需要你重新信任一次，操作步骤见下方。'+(reloadRequired.claude?'支持自动重载的 Claude 窗口会在空闲时尝试加载新版。':'')
    :reloadRequired.claude&&reloadRequired.codex?'插件内容有变化。支持自动重载的 Claude 窗口会在空闲时尝试加载新版，Codex 会在下次启动时加载新版。想马上更新或遇到问题时，可查看下面的提示。'
    :reloadRequired.claude?'支持自动重载的 Claude 窗口会在空闲时尝试加载新版插件。'
    :'Codex 会在下次启动时加载新版插件。想马上更新或遇到问题时，可查看下面的提示。')
    :trust?base+'插件内容没有变化，但 Codex 里 nxbridge 的 hook 还没有重新信任，请按下面的步骤确认。'

    :base+`插件内容没有变化，这次更新不需要已打开的 ${marketNames} 窗口额外操作`+
      (hosts.includes('codex')?'；以前就有的 Codex hook 报错（如“plugin contents changed”）仍按 nxbridge status 里的清单处理。':'。');
  return{next,notice};
}

export async function setup(options:{home?:string;prepareOnly?:boolean;dryRun?:boolean;repairLegacy?:boolean;binDirectory?:string;from?:string;commands?:Partial<Record<Host,string[]|null>>;hostHomes?:Partial<Record<Host,string>>}={},input:Partial<SetupServices>={}):Promise<unknown>{

  const isolate=!options.prepareOnly&&(options.dryRun||process.platform==='win32'&&(!input.run||!input.agy||!input.control));
  const controlHome=isolate?(process.platform==='win32'?await windowsTemporaryDirectory():mkdtempSync(path.join(tmpdir(),'nxbridge-preflight-'))):undefined;
  const created=new Set<string>();
  const roots=options.dryRun?[options.home??bridgeHome()]:[];
  if(controlHome)roots.push(controlHome);
  for(const root of roots)for(let directory=processRegistryDirectory(root);!existsSync(directory);directory=path.dirname(directory))created.add(directory);
  let result:unknown;
  try{
    if(controlHome){registerTestDirectory(controlHome);return result=await withWindowsIdentityHome(controlHome,()=>setupInner(options,input,controlHome));}
    return result=await setupInner(options,input);
  }
  finally{

    for(const directory of [...created].sort((a,b)=>b.length-a.length))try{rmdirSync(directory);}catch{                           }
    if(controlHome)try{rmSync(controlHome,{recursive:true,maxRetries:6,retryDelay:200});}catch(error){
      const note=`预检临时目录未能清理，已保留 ${controlHome}（可以手动删除）：${describeError(error)}`;
      if(result&&typeof result==='object'){const output=result as {notes?:string[]};(output.notes??=[]).push(note);}else process.stderr.write(note+'\n');
    }
  }
}

async function setupInner(options:NonNullable<Parameters<typeof setup>[0]>,input:Partial<SetupServices>,controlHome?:string):Promise<unknown>{
  const home=options.home??bridgeHome(),needsTokenRepair=!options.prepareOnly&&await preflightIpcTokenRepair(home,options.repairLegacy===true);
  const recoveredCaches=await recoverRetainedCaches(home,options.dryRun||options.prepareOnly),recoveryNotes=await recoverSetup(home,options.dryRun||options.prepareOnly),config=loadConfig(home);
  const statePath=path.join(home,'setup-state.json'),state:SetupState=existsSync(statePath)?readJson(statePath):freshState(home);
  const pending=state.pendingSetup;
  if(pending){
    if(options.dryRun||options.prepareOnly)throw new BridgeError('setup_recovery_pending',`检测到上次没装完的安装（${statePath}）。去掉 ${options.dryRun?'--dry-run':'--prepare-only'} 再运行一次同样的命令，就会接着装完；这次没有写入任何内容。`);

    if(options.hostHomes&&!Object.entries(options.hostHomes).every(([host,value])=>pending.hostHomes[host as Host]&&sameDirectory(value!,pending.hostHomes[host as Host]!)))
      throw new BridgeError('setup_recovery_pending',`上次的安装还没完成（${statePath}）。先不带新选项再运行一次同样的命令把它装完，再切换宿主配置目录。`);
    if(options.commands&&Object.entries(options.commands).some(([name,command])=>{
      const host=name as Host;
      return !pending.hostHomes[host]&&!(command===null&&pending.commands?.[host]===null);
    }))
      throw new BridgeError('setup_recovery_pending','请先完成上次的安装，再为新增宿主指定启动命令。');
    const override=options.from||options.binDirectory||options.commands;
    options={...options,binDirectory:options.binDirectory??pending.binDirectory??undefined,
      commands:options.commands?{...pending.commands,...options.commands}:pending.commands,hostHomes:pending.requestedHomes};
    recoveryNotes.push(override?'在原宿主配置目录继续安装，显式指定的发布来源和命令位置优先。':'已沿用中断前的发布版本和命令位置，继续完成安装。');
  }
  for(const host of MARKETPLACE_HOSTS){
    const command=options.commands?.[host];
    if(command===null)delete config[commandKey(host)];
    else if(command!==undefined){
      if(!command[0])throw new BridgeError('launch_command_invalid','自定义启动命令不能为空。');
      config[commandKey(host)]=command;
    }
    if(options.hostHomes?.[host])config[homeKey(host)]=path.resolve(options.hostHomes[host]!);
  }

  const installationConfig={...config},retainedHomes:MarketHomes={};
  for(const host of MARKETPLACE_HOSTS){
    const cache=state.cacheDirectories?.find(row=>row.host===host);
    if(!pending?.hostHomes[host]&&!state[`${host}Installed`]&&!state[`${host}Marketplace`]&&!cache&&!(host==='codex'&&state.changes.length))continue;
    const recorded=pending?.hostHomes[host]??state.hostHomes?.[host]??(cache?path.resolve(cache.directory,'../../../../..'):undefined);
    if(!recorded)continue;
    retainedHomes[host]=recorded;
    if(!options.hostHomes?.[host])installationConfig[homeKey(host)]=recorded;
  }
  const services=servicesFor(home,input,installationConfig),root=path.join(home,'marketplace');
  if(pending?.binDirectory===null)services.binDirectories=[];
  if(options.prepareOnly){if(options.dryRun)return{dryRun:true,actions:[`生成 ${root} 下的插件文件`],notice:'未写入文件。'};return{prepared:true,marketplace:await preparePlugins(home),notice:'只生成 nxbridge 自有插件文件，没有修改两家 CLI 配置。'};}
  if(!supportedNode(services.nodeVersion))throw new BridgeError('node_version',`需要 Node.js 24 或更高版本（当前 ${services.nodeVersion}），未执行安装。`);
  try{await import('node:sqlite');}catch{throw new BridgeError('sqlite_missing','当前 Node.js 不支持 node:sqlite，未执行安装。');}
  if(!existsSync(services.entry))throw new BridgeError('runtime_missing','没有找到构建好的运行文件；请先运行 npm run build:publish，或用 --from 指定一个 publish 目录。');
  const {launches:selectedLaunches,versions,hosts}=await probeMarketplaces(home,installationConfig,services,input,controlHome,pending?.hostHomes,config);
  const codex=versions.find(row=>row.host==='codex'),claude=hosts.includes('claude');
  if(controlHome&&!input.control)services.control=value=>configClient(value,controlHome,selectedLaunches?.codex??selectHostLaunch('codex',value,{home}));
  const diagnosticText=(host:Host)=>selectedLaunches?.[host]?launchDiagnostics(selectedLaunches[host]).text:redactDiagnosticText;
  try{if(codex)requireCodexVersion(codex.version);}
  catch(error){if(error instanceof BridgeError)throw new BridgeError(error.code,diagnosticText('codex')(error.message));throw error;}
  const versionViews=versions.map(({host,version})=>({host,version:diagnosticText(host)(version)}));
  const preflightNotes=versions.filter(({host,version})=>versionCompatibility(host,version).status==='unrecognized').map(({host})=>`${config[commandKey(host)]?'自定义 ':''}${host} 命令的版本输出无法识别；本次安装以必需能力检查结果为准。`);
  const source=pending&&!options.from?{directory:pending.runtimeDirectory,repair:false}:publishSource(home,options.from);
  const sourceManifest=requireRuntimeManifest(source.directory),subset=hosts.length<MARKETPLACE_HOSTS.length;
  const preflightHosts:{agy?:Awaited<ReturnType<typeof preflightAgyPlugin>>;agyBackground?:{version:string}}={};

  let verifiedAgy:PluginSetupPlanV1['verifiedAgy'];
  if(subset){
    if(!hostEnabled(installationConfig,'agy'))throw insufficientHosts(hosts,'disabled');
    if(hosts.length)requireSubsetSupport(sourceManifest.files);
    const control=await (services.agy??nativeAgyPlugin)(installationConfig,controlHome??home,undefined,home);
    if(!hosts.length)throw await onlyGemini(control);
    if(!control)throw insufficientHosts(hosts,'unavailable');
    if(pending?.agyDirectory){
      const changed=path.relative(pending.agyDirectory,control.directory)!=='';

      const sync=state.agySync;
      const writing=state.agyInstalled&&state.agyDirectory&&path.relative(state.agyDirectory,pending.agyDirectory)===''&&
        sync?.attempted&&sync.buildId===pending.buildId&&sync.id&&(pending.agyWriteId===undefined||pending.agyWriteId===sync.id);
      if(changed||pending.agyDirectoryPresent&&!writing&&agyPluginDirectoryAbsent(control.directory)){
        const zh=`上次安装选定的 Gemini 插件目录是 ${pending.agyDirectory}，当前检测到 ${control.directory}。${changed?'目录已变更':'原目录已不存在'}，已保留未完成的计划。请恢复原目录和环境后重新运行 nxbridge setup。`;
        throw Object.assign(new BridgeError('launch_home_changed',zh),{status_text:{zh}});
      }
    }
    verifiedAgy={directory:control.directory,plugin:await planAgyPlugin({home,state,services,installationConfig,preflight:preflightHosts,notes:preflightNotes},
      source.directory,sourceManifest.files,controlHome,{hosts,control})};
    for(const host of MARKETPLACE_HOSTS)if(!hosts.includes(host)&&retainedHomes[host])
      preflightNotes.push(`本次找不到 ${HOST_METADATA[host].label}，保留了原插件缓存和设置。恢复程序后再运行 nxbridge setup 即可同步。`);
  }
  assertMarketplace(home,existsSync(statePath)?state:undefined);
  const preflightFailure=(host:Host,capability:string,error:unknown)=>{const version=versions.find(value=>value.host===host)!.version,compatibility=versionCompatibility(host,version);return new BridgeError('preflight_failed',diagnosticText(host)(`${host} ${version} 的必需能力 ${capability} 未通过；${compatibility.notice}\n${describeError(error)}`));};
  let effective:Record<string,any>={},requirements:any;
  if(codex){
    const control=await services.control(installationConfig).catch(error=>{throw preflightFailure('codex','App Server initialize',error);});
    try{const reads=await Promise.all([control.request('config/read',{includeLayers:true,cwd:process.cwd()}),control.request('configRequirements/read',{})]).catch(error=>{throw preflightFailure('codex','config/read 或 configRequirements/read',error);});effective=reads[0].config??{};requirements=reads[1].requirements;
      const userLayer=reads[0].layers?.find((layer:any)=>layer.name?.type==='user'&&typeof layer.name.file==='string');
      if(!input.codexDirectory&&userLayer)services.codexDirectory=path.dirname(userLayer.name.file);
      if(installationConfig.codexCommand&&!installationConfig.codexHome&&!input.codexDirectory&&!userLayer&&!chooseUserProfile(home,'codex',process.cwd()).profile)throw new BridgeError('launch_home_unknown','无法确认自定义 Codex 命令使用的配置目录；请用 --codex-home 指定。');
    }finally{await control.close();}
  }
  const namespace=sourceManifest.files[pluginSetupEntry]?'nxbridge':'claude';
  const configFile=codex?path.join(services.codexDirectory,'config.toml'):undefined;
  const readCodexConfig=()=>{
    const config=configFile&&existsSync(configFile)?parse(readFileSync(configFile,'utf8')) as Record<string,any>:{};
    if(config.mcp_servers?.[namespace])throw new BridgeError('namespace_conflict',`用户已配置名为 ${namespace} 的 MCP 服务，不能覆盖。请先处理命名冲突。`);
    return config;
  };
  const current=readCodexConfig();
  let shim=planShim(home,{directories:options.binDirectory?[options.binDirectory]:services.binDirectories,pathValue:services.pathValue,entry:services.entry});

  for(const file of state.managedFiles??[])if(existsSync(file.file)&&readFileSync(file.file,'utf8')!==file.content)throw new BridgeError('managed_file_modified',`${file.file} 被改动过，未覆盖；确认不需要这些改动后删除该文件，再重新执行 setup。`);
  const inventories=await collectHostProbes(versions.map(async({host,version})=>{
    const readInventory=async(args:string[])=>{let raw:string|undefined;try{raw=await services.run(host,args);return items(raw);}catch(error){const launch=selectedLaunches?.[host];throw preflightFailure(host,args.join(' '),raw===undefined?error:hostControlFailure(host,[...(launch?.executable.prefix??[]),...args],{code:0,stdout:raw,detail:describeError(error)},launch?.env,launch?.envKeys));}};
    const marketplaces=await readInventory(['plugin','marketplace','list','--json']),plugins=await readInventory(pluginInventoryArgs(host));
    if(host==='claude'&&!input.claudeDirectory&&!installationConfig.claudeHome&&!chooseUserProfile(home,'claude',process.cwd()).profile){const installed=plugins.find(value=>ownedPlugin(value)&&typeof value.installPath==='string');if(installed)services.claudeDirectory=path.resolve(installed.installPath,'../../../../..');else if(config.claudeCommand)throw new BridgeError('launch_home_unknown','还不能确认自定义 Claude 命令使用的配置目录；请用它正常打开一次 Claude 窗口让 nxbridge 记录，或用 --claude-home 指定。');}
    const existing=marketplaces.find(value=>value.name===MARKETPLACE);
    if(existing){
      const source=marketplaceSource(existing);
      if(typeof source!=='string'||!sameDirectory(source,root))throw new BridgeError('marketplace_conflict',`${host} 已有其他来源的 ${MARKETPLACE}，未覆盖。`);
    }
    return{host,version:version.trim(),marketplace:!!existing,installed:pluginPresent(plugins),plugins:plugins.filter(ownedPlugin)};
  }));
  const background=claude?await probeClaudeBackground(args=>services.run('claude',args),installationConfig):undefined;
  const namespacePolicyNote='Codex 策略限制了直接工具命名，保留原配置，由原生 MCP 策略决定工具名称。';
  let direct=!!codex&&requirements?.featureRequirements?.non_prefixed_mcp_tool_names!==false&&effective.features?.code_mode_only_strict_3p_tools!==true&&current.features?.code_mode_only_strict_3p_tools!==true;
  if(codex&&!direct)preflightNotes.push(namespacePolicyNote);
  for(const host of hosts){
    const oldHome=retainedHomes[host],nextHome=services[`${host}Directory`];
    if(oldHome&&!sameDirectory(oldHome,nextHome))
      throw new BridgeError('launch_home_changed',`${host} 的配置目录和安装时不同。为避免改乱另一套配置，请先执行 uninstall 卸载原安装，再对新目录执行 setup。`);
  }
  if(codex)await codexPublicationVersion(home,services.codexDirectory,inventories.find(value=>value.host==='codex')!.plugins);
  const launches=Object.fromEntries(hosts.map(host=>{
    const configHome=host==='codex'?services.codexDirectory:services.claudeDirectory,version=inventories.find(value=>value.host===host)!.version,versionProbe=versionViews.find(value=>value.host===host)!.version;
    if(input.run)return[host,{method:'injected-test-services',configHome,versionProbe}];
    const launch=selectedLaunches![host]!,selectedConfigHome=launch.configHome;
    return[host,{...launchMetadata({...launch,configHome}),purpose:'installation-control',...(!sameDirectory(selectedConfigHome,configHome)?{selectedConfigHome}:{}),versionProbe,versionVerification:'probe-only',...(launch.profile?{capturedVersionDiffers:launch.profile.version.trim()!==version}:{})}];
  }));

  type RuntimeSelection=(ReturnType<typeof launchMetadata>&{purpose:string})|(ReturnType<typeof launchSelectionFailure>&{code:string});
  let claudeEnv:NodeJS.ProcessEnv|undefined;
  const runtimeLaunches=Object.fromEntries(hosts.map((host):[Host,RuntimeSelection]=>{
    try{
      const launch=selectHostLaunch(host,config,{home});
      if(host==='claude')claudeEnv=launch.env;
      return[host,{...launchMetadata(launch),purpose:'runtime-default'}];
    }
    catch(error){return[host,{...launchSelectionFailure(error),code:error instanceof BridgeError?error.code:'launch_selection_failed'}];}
  }));
  const runtimeNotes=[...preflightNotes,...Object.entries(runtimeLaunches).flatMap(([host,launch])=>{
    if(!('error' in launch))return launch.notes;
    if(launch.missingHome||launch.entry?.key.endsWith('.home'))return['安装不受影响。'+launch.error];
    const key=config[commandKey(host as Host)]?'command':config[host==='codex'?'codexBinary':'claudeBinary']?'binary':config[homeKey(host as Host)]?'home':undefined;
    const name=config[commandKey(host as Host)]?.[0]??config[host==='codex'?'codexBinary':'claudeBinary']??host;
    const label=HOST_METADATA[host as Host].label;
    const causes:Record<string,string>={launch_profile_missing:'记录的程序已不存在，同一安装渠道里也没有新版本',launch_command_missing:`找不到程序 ${name}`,cli_missing:`找不到程序 ${name}`,launch_command_invalid:'设置的启动命令格式无效',invalid_config:'原生配置无法解析',launch_image_ambiguous:'同一版本有多份程序，报出的版本或架构不一致'};
    const cause=causes[launch.code]??`默认启动入口无法解析（${launch.code}）`;
    const remedy=key?`检查你设置的 hosts.${host}.${key}（运行 nxbridge config get hosts.${host}.${key} 查看）并改正。`:`运行 nxbridge config set hosts.${host}.binary <程序完整路径>。`;
    return[`安装不受影响，但修好之前，nxbridge 没法在后台启动 ${label}：${cause}。${remedy}`];
  })];
  const claudeAutonomy=background?.mode==='native'||background?.mode==='child'?claudeLaunchPrerequisite(services.claudeDirectory,process.cwd(),claudeEnv):undefined;
  const requiredCapabilities={passed:true,...Object.fromEntries(hosts.map(host=>[host,HOST_INSTALLATION[host].checks])),
    ...(preflightHosts.agy?.validated?{agy:HOST_INSTALLATION.agy.checks}:preflightHosts.agyBackground?{agy:['--version']}:{})};
  const preflight={...preflightHosts,requiredCapabilities,claudeBackground:background,...(claudeAutonomy?{claudeAutonomy}:{}),compatibility:{hosts:Object.fromEntries(versions.map(({host,version},index)=>[host,{...versionCompatibility(host,version),reported:versionViews[index]!.version}])),platform:platformCompatibility()},notice:'必需的只读能力检查通过；不调用模型，不证明已有窗口已加载插件或完整会话协议可用。'};
  const binPlan={directory:shim.directory,reason:shim.reason,command:shim.command,...(shim.notice?{notice:shim.notice}:{})};
  const agy=options.dryRun&&(verifiedAgy?verifiedAgy.plugin:await planAgyPlugin({home,state,services,installationConfig,preflight,notes:runtimeNotes},
    source.directory,sourceManifest.files,controlHome));
  const actions=[`把 ${source.directory} 复制到 nxbridge 私有目录；保留当前版和上一版，仍在被运行中进程使用的旧版稍后再清理`,`准备 ${root} 下的插件文件`,`同步 ${hosts.map(host=>HOST_METADATA[host].label).join("、")} 的插件，保留已有启用状态`,shim.directory?`安装自有命令 ${shim.files[0]!.file}`:shim.notice!,...(codex?[direct?`将 Codex 中本插件的工具命名空间设为 ${namespace}`:'保留 Codex 命名空间配置']:[]),`平滑重启 broker；现有会话和 App Server 不受影响`];
  if(needsTokenRepair)actions.unshift('修复损坏的本地 IPC 令牌并重新连接协调器');
  if(agy){
    if(agy.denied)runtimeNotes.push(agySetupDenied(agy.directory));
    else{
      const unavailable=!agy.listed&&agyPluginIssue(state,agy.unlisted?'unlisted':'absent');
      if(unavailable&&unavailable!=='unlisted')runtimeNotes.push(agyPluginText(unavailable,agySetupCommand(home,state)).zh);
      else actions.push('通过 Antigravity CLI 同步 Gemini 的 nxbridge 插件，保留启用状态');
    }
  }
  if(options.dryRun){assertRuntimeLedgerCompatibility(home,verifyPublish(source.directory));return{dryRun:true,actions,bin:binPlan,launches,runtimeLaunches,notes:runtimeNotes,preflight,claudeBackground:background,versions:versionViews,notice:'仅预览，没有写入文件、配置或停止进程。'};}
  const previousRuntime=activeRuntime(home),previousManifest=previousRuntime?runtimeManifest(previousRuntime.directory):undefined;
  if(pending&&!options.from&&sourceManifest.buildId!==pending.buildId)throw new BridgeError('setup_recovery_conflict',`${pending.runtimeDirectory} 的发布版本已改变，未切换中断前选定的运行时。请恢复原版本后再运行一次同样的命令。`);

  if(controlHome){
    if(!input.run)services.run=(host,args)=>runCli(host,args,{config:installationConfig,home,timeout:30000,launch:selectedLaunches[host]});
    if(!input.control)services.control=value=>configClient(value,home,selectedLaunches.codex);
  }
  const install=async()=>{

    if(process.platform==='win32'&&!input.run)await windowsHookIdentityHelper(home,30000,true);
    const candidate=await stageRuntime(home,source.directory,sourceManifest);


    if(verifiedAgy&&candidate.reused&&!sameDirectory(candidate.directory,source.directory)&&verifyPublish(source.directory).buildId!==candidate.buildId)
      throw new BridgeError('runtime_drift','Gemini 预检所用的发布来源已变化，未切换当前版本。');
    const replacesRuntime=previousRuntime!==undefined&&previousRuntime.buildId!==candidate.buildId;
    if(pending&&sameDirectory(source.directory,pending.runtimeDirectory))candidate.source=pending.source;
    const notes:string[]=[...recoveryNotes,...runtimeNotes,...(source.repair?['原来的安装来源已经不在了，这次用私有目录里已安装的版本做修复；要升级，请用 --from 指定新的 publish 目录。']:[])];
    const entryChanged=(names:string[])=>!!previousRuntime&&runtimeEntriesChanged(previousManifest,candidate,names);
    const applyPlugins=await pluginInstaller({home,candidate,state,services,config,installationConfig,preflight,inventories,recoveredCaches,entryChanged,notes,verifiedAgy});
    let repairedToken=false;
    if(needsTokenRepair){
      if(process.platform==='win32')try{await services.backgroundPreflight(home);}catch{throw brokerUpdateError('bootstrap_context_unavailable');}
      const startup=await reserveBrokerStartup(home,await processIdentity(process.pid));
      try{repairedToken=await repairIpcToken(home,startup,options.repairLegacy===true);}finally{await startup();}
    }
    const plannedHomes:MarketHomes=Object.fromEntries(hosts.map(host=>[host,services[`${host}Directory`]]));

    state.hostHomes={...retainedHomes,...plannedHomes};
    shim=planShim(home,{directories:options.binDirectory?[options.binDirectory]:services.binDirectories,pathValue:services.pathValue,entry:candidate.entry,runtime:pointerDetails(home,candidate)});
    state.pendingSetup={runtimeDirectory:candidate.directory,buildId:candidate.buildId,source:candidate.source,binDirectory:shim.directory,
      commands:options.commands,hostHomes:plannedHomes,requestedHomes:options.hostHomes,
      ...(verifiedAgy?{agyDirectory:verifiedAgy.directory,agyDirectoryPresent:existsSync(verifiedAgy.directory)?true:undefined,agyWriteId:null}:{})};

    if(state.agyInstalled||state.agySync||state.claudeInstalled)await withSetupRecoveryLock(home,async()=>{

      const current=readJson<SetupState>(statePath);
      if(current.disabled!==state.disabled||current.agyDirectory!==state.agyDirectory||
        !isDeepStrictEqual(current.pendingSetup,pending))throw pluginChanged();
      state.agySync=current.agySync;
      state.agyPluginStatus=current.agyPluginStatus;
      state.agyPluginVerified=current.agyPluginVerified;
      atomicJson(statePath,state);
    });
    else atomicJson(statePath,state);
    services.checkpoint?.('plan');
    if(options.commands||options.hostHomes)writeConfiguration(home,(['codex','claude'] as const).flatMap(host=>[...(options.commands?.[host]!==undefined?[{key:`hosts.${host}.command`,value:options.commands[host]??undefined}]:[]),...(options.hostHomes?.[host]?[{key:`hosts.${host}.home`,value:path.resolve(options.hostHomes[host]!)}]:[])]),'setup');
    if(repairedToken)notes.push('已重新生成损坏的本地 IPC 令牌。');
    const {updates,reloadRequired,codexPluginChanged,codexManifestGuidance}=await applyPlugins();

    let hookTrustRequired:boolean|undefined;
    const hookClient=codex?await services.control(installationConfig).catch(()=>undefined):undefined;
    if(hookClient)try{
      const result=await hookClient.request('hooks/list',{cwds:[process.cwd()]},{timeout:12000});
      const hooks=(result.data??[]).flatMap((item:any)=>item.hooks??[]).filter((hook:any)=>hook.pluginId===`nxbridge@${MARKETPLACE}`);
      if(hooks.some((hook:any)=>['untrusted','modified'].includes(hook.trustStatus)))hookTrustRequired=true;
      else if(hooks.length&&hooks.every((hook:any)=>['trusted','managed'].includes(hook.trustStatus)))hookTrustRequired=false;
    }catch{                                     }
    finally{await hookClient.close();}

    const latest=readCodexConfig();
    if(direct&&latest.features?.code_mode_only_strict_3p_tools===true){
      direct=false;notes.push(namespacePolicyNote);
    }
    if(direct&&configFile){
      const changes=namespaceChanges(latest,state.changes,namespace),edits=[];
      state.changes=[];
      for(const change of changes){
        const value=latest.features?.[change.keyPath.slice('features.'.length)]??null;
        const write=!equal(value,change.after);
        if(write)edits.push({keyPath:change.keyPath,value:change.after,mergeStrategy:'replace'});
        state.changes.push(write&&!equal(value,change.before)?{...change,replacing:value}:change);
      }
      atomicJson(statePath,state);
      services.checkpoint?.('namespace-state');
      if(edits.length){const client=await services.control({...loadConfig(home),codexHome:services.codexDirectory,...(claude?{claudeHome:services.claudeDirectory}:{})});try{await client.request('config/batchWrite',{edits,filePath:configFile},{mutation:true});}finally{await client.close();}}

      if(state.changes.some(change=>change.replacing!==undefined)){
        state.changes=changes;atomicJson(statePath,state);
      }
    }
    const newFiles=[...shim.launcher,...shim.files],obsolete=(state.managedFiles??[]).filter(file=>!newFiles.some(value=>sameDirectory(value.file,file.file)));
    const receipt=installationReceipt(home,candidate.buildId,root,hosts,state.cacheDirectories??[],notes);

    const entryRefreshHomes=entryChanged(['mcp-entry.mjs'])?[...new Set((state.cacheDirectories??[]).filter(value=>value.host==='codex').map(value=>path.resolve(value.directory,'../../../../..')))]:[];
    const startup=await reserveBrokerStartup(home,await processIdentity(process.pid),performance.now()+setupStartupWaitMs);
    let brokerUpdate:BrokerUpdate;
    try{

      const current=readJson<SetupState>(statePath);
      if(current.disabled!==state.disabled||JSON.stringify(current.pendingSetup)!==JSON.stringify(state.pendingSetup)||!isDeepStrictEqual(activeRuntime(home),previousRuntime))
        throw new BridgeError('setup_changed','等待协调器期间安装目标已改变，本次未切换运行入口；请重新运行同样的命令。');
      assertRuntimeLedgerCompatibility(home,candidate.manifest);
      const hasPriorLedger=!!lstatSync(path.join(home,'nxbridge.db'),{throwIfNoEntry:false});
      const previous=readBrokerUpgradePending(home),repairLegacy=options.repairLegacy===true||previous?.repairLegacy===true;
      if(previous||replacesRuntime||hasPriorLedger&&(repairLegacy||!previousRuntime)){

        state.brokerUpgradePending={buildId:candidate.buildId,
          createdAt:pendingBuildSince(candidate.buildId,previous),repairLegacy};
        atomicJson(statePath,state);
      }else delete state.brokerUpgradePending;
      const upgrading=state.brokerUpgradePending;

      clearUpgradeRetry(home);
      await commitActivation(home,state,newFiles,receipt,services.checkpoint,entryRefreshHomes);
      const cleaned=removeManagedFiles(obsolete,home);notes.push(...cleaned.notes);state.managedFiles=[...newFiles,...cleaned.remaining];delete state.pendingSetup;atomicJson(statePath,state);
      services.checkpoint?.('obsolete-state');
      if(shim.notice)notes.push(shim.notice);
      notes.push(...updateInstalledWrappers(home).notes);
      brokerUpdate=await updateBroker(home,candidate.manifest,services.broker,process.platform==='win32'&&!needsTokenRepair?()=>services.backgroundPreflight(home):undefined,
        services.progress??(message=>process.stderr.write(message+'\n')),{repairLegacy,shutdown:services.shutdown,startup,
          ...(upgrading?{pending:upgrading,onLegacyCleared:()=>{
            if(activeRuntime(home)?.buildId!==upgrading.buildId)throw new BridgeError('broker_changed','已发布的协调器入口发生变化，保留启动限制。');
            clearBrokerUpgradePending(home,upgrading.buildId,upgrading.createdAt);
          }}:{})});
      if(brokerUpdate.restarted){
        const completed=readJson<SetupState>(statePath);
        const deferred=completed.pendingReloadGuidance;
        if(deferred?.buildId===candidate.buildId){

          for(const host of hosts)deferred.reloadRequired[host]=false;
          if(!deferred.reloadRequired.codex)deferred.codexPluginChanged=false;
          if(!deferred.reloadRequired.claude&&!deferred.reloadRequired.codex)delete completed.pendingReloadGuidance;
          atomicJson(statePath,completed);
        }
      }
    }finally{await startup();}
    let waiting:'busy'|'unconfirmed'|'recheck'|undefined;
    if(brokerUpdate.brokerUpgradePending||brokerUpdate.brokerUpgradeUnconfirmed){
      const scheduled=brokerUpdate.failure?undefined:(services.resumeUpgrade??scheduleBrokerUpgradeResume)(home,id=>pendingBrokerRuntime(home,id));
      waiting=state.brokerUpgradePending&&sameBrokerUpgrade(state.brokerUpgradePending,scheduled)
        ?brokerUpdate.brokerUpgradePending?'busy':'unconfirmed':'recheck';
    }
    if(brokerUpdate.legacyStopped?.length)notes.push('已确认退出的旧协调器为 '+brokerUpdate.legacyStopped.map(value=>value.pid).join('、')+'。');

    const runtimes=brokerUpdate.restarted?await pruneRuntimes(home,false,candidate.identityRevision):{removed:[],protected:[],notes:[]};
    notes.push(...runtimes.notes);
    if(process.platform==='win32'&&!waiting&&!brokerUpdate.windowsIndependent&&!brokerUpdate.failure&&!readBrokerUpgradePending(home))
      notes.push('已安装。多组配对所需的独立后台还没启动：请在普通 PowerShell 运行 nxbridge bootstrap。');
    let codexTargets:CodexUpdateTargets|undefined;
    if(reloadRequired.codex&&!waiting)try{
      const status=await services.broker<{peers:{id:string;host:Host;name:string;owner:string;kind:string;enabled?:boolean;sessionId?:string}[];endpoints:{peerId:string;active:boolean;pendingContext?:boolean;configHome?:string}[];capabilities?:{codexHookAutoRefresh?:boolean}}>('status',{}, {home,start:false});
      const configHomes=(state.cacheDirectories??[]).filter(value=>value.host==='codex').map(value=>path.resolve(value.directory,'../../../../..'));
      const affected=status.peers.filter(peer=>peer.host==='codex'&&['root','fork'].includes(peer.kind)&&peer.enabled!==false&&status.endpoints.some(endpoint=>endpoint.peerId===peer.id&&endpoint.active&&!endpoint.pendingContext&&(!endpoint.configHome||configHomes.some(configHome=>sameDirectory(configHome,endpoint.configHome!)))));
      const auto=status.capabilities?.codexHookAutoRefresh,configOf=(id:string)=>{const homes=status.endpoints.filter(endpoint=>endpoint.peerId===id&&endpoint.active).map(endpoint=>endpoint.configHome);return homes[0]&&homes.every(home=>home&&sameDirectory(home,homes[0]!))?homes[0]:undefined;};
      codexTargets={...(typeof auto==='boolean'?{autoRestartAvailable:auto}:{}),owned:affected.filter(peer=>peer.owner==='nxbridge').map(({id,name})=>({id,name})),user:affected.filter(peer=>peer.owner==='user').map(({id,name,sessionId})=>({name,...(sessionId?{sessionId}:{}),...(configOf(id)?{configHome:configOf(id)}:{})}))};
    }catch{                                    }

    const failure=brokerUpdate.failure,serviceFailed=!brokerUpdate.restarted&&failure!==undefined;
    const servingBuild=brokerUpdate.servingGeneration?.buildId;

    const serviceNotSwitched:ServiceNotSwitched|undefined=serviceFailed?{reason:failure.message,...(failure.nextStep?{nextStep:failure.nextStep}:{}),
      serving:!servingBuild?'unknown':servingBuild!==candidate.buildId?'old':brokerUpdate.originalServing?'unchanged':'new',
      ...(brokerUpdate.traceLog&&!brokerUpdate.traceError?{log:brokerUpdate.traceLog}:{})}:undefined;
    if(brokerUpdate.restarted&&codexManifestGuidance)notes[codexManifestGuidance.index]=codexManifestGuidance.confirmed;
    const guidance=updateGuidance(reloadRequired,hookTrustRequired,codexTargets,codexPluginChanged,serviceNotSwitched,waiting,hosts);
    const reconnecting=brokerUpdate.handoff.held+(brokerUpdate.handoff.pendingRoutes??0);
    if(reconnecting&&(brokerUpdate.restarted||serviceNotSwitched?.serving==='new'&&failure?.phase==='wait_ready'))
      guidance.notice+=`交接时有 ${reconnecting} 个会话还在重新连接，nxbridge 会自动处理。`;
    if(claudeAutonomy?.message){guidance.next.push(claudeAutonomy.message);guidance.notice+=' 新建后台 Claude 还有以下原生前置条件。';}
    return{installed:true,marketplace:root,command:shim.command,bin:binPlan,runtime:activeRuntime(home),retainedRuntimes:runtimes,launches,runtimeLaunches,versions:versionViews,preflight,compatibility:preflight.compatibility,updates,reloadRequired,hookTrustRequired:hookTrustRequired??null,brokerRestarted:brokerUpdate.restarted,...(waiting==='busy'?{brokerUpgradePending:true}:waiting?{brokerUpgradeUnconfirmed:true}:{}),...(serviceNotSwitched&&failure&&!waiting?{brokerUpdateFailure:{phase:failure.phase,...(failure.code?{code:failure.code}:{}),message:failure.message,...(brokerUpdate.traceLog?{log:brokerUpdate.traceLog}:{}),...(brokerUpdate.traceError?{logError:brokerUpdate.traceError}:{})}}:{}),servingGeneration:brokerUpdate.servingGeneration,handoff:brokerUpdate.handoff,...(brokerUpdate.legacyStopped?.length?{legacyStopped:brokerUpdate.legacyStopped}:{}),...(brokerUpdate.retryCommand&&!serviceNotSwitched?{retryCommand:brokerUpdate.retryCommand}:{}),...(codex?{toolMode:direct?'direct-namespace':'policy-controlled-mcp'}:{}),notes,...guidance};
  };
  return controlHome?withWindowsIdentityHome(home,install):install();
}

function requireSubsetSupport(files:RuntimeCandidate['manifest']['files']){
  if(files[subsetEntry]&&files[pluginSetupEntry]&&files['plugins/agy/plugin.json'])return;
  const zh='这个发布包需要同时安装 Claude 和 Codex。请进入支持任意两种宿主的新版发布目录，运行 node nxbridge.mjs update --from .';
  throw Object.assign(new BridgeError('setup_host_subset_unsupported',zh),{status_text:{zh}});
}



async function pluginInstaller(plan:PluginSetupPlanV1):ReturnType<typeof planPluginSetupV1>{
  const {candidate}=plan,entry=plan.verifiedAgy?subsetEntry:pluginSetupEntry;

  if(plan.verifiedAgy&&candidate.reused)requireSubsetSupport(candidate.manifest.files);
  if(!candidate.manifest.files[entry])return planPluginSetupV1(plan);
  const {planPluginSetupV1:prepare}=await import(pathToFileURL(path.join(candidate.directory,entry)).href);
  const apply=typeof prepare==='function'?await prepare(plan):undefined;
  if(typeof apply!=='function')throw new BridgeError('publish_invalid','候选发布包缺少兼容的插件安装入口，未切换当前版本。');
  return apply;
}



interface PluginSetupPlanV1 {
  home:string;
  candidate:RuntimeCandidate;
  state:SetupState;
  services:Pick<SetupServices,'run'|'codexDirectory'|'claudeDirectory'|'nativeProcesses'|'checkpoint'|'agy'>;
  config:BridgeConfig;
  installationConfig:BridgeConfig;
  preflight:{claudeBackground?:ClaudeBackgroundCapability;agy?:Awaited<ReturnType<typeof preflightAgyPlugin>>;agyBackground?:{version:string}};
  verifiedAgy?:{directory:string;plugin:Awaited<ReturnType<typeof planAgyPlugin>>};
  inventories:{host:Host;version:string;marketplace:boolean;installed:boolean;plugins:any[]}[];
  recoveredCaches:string[];
  entryChanged:(names:string[])=>boolean;
  notes:string[];
}

const agySetupCommand=(home:string,state:AgySyncState)=>state.agyPrivateUnavailable?undefined:agyPluginInstallCommand(home);
const agySetupDenied=(directory:string,pending?:AgySyncState['agySync'])=>
  pending&&!pending.attempted&&(pending.failures??0)<agyInstallLimit?agyPluginAccessText(directory).zh:
    '没有权限读取 '+directory.replace(/[\x00-\x1f\x7f]/g,' ')+'，无法核验 Gemini 的 nxbridge 插件，已保留原目录。请恢复读取权限后重新运行 nxbridge setup。';

async function planAgyPlugin(plan:Pick<PluginSetupPlanV1,'home'|'state'|'services'|'installationConfig'|'preflight'|'notes'>,
  directory:string,files:RuntimeCandidate['manifest']['files'],controlHome=plan.home,
  required?:{hosts:Host[];control:AgyPluginControl}){
  const {home,state,services,installationConfig}=plan;
  if(!files['plugins/agy/plugin.json']||!hostEnabled(installationConfig,'agy'))return;
  const agy=required?.control??await (services.agy??nativeAgyPlugin)(installationConfig,controlHome,undefined,home);
  if(!agy)return;
  const requiredBy=required?.hosts;
  if(state.agyDirectory&&path.relative(state.agyDirectory,agy.directory)!=='')
    throw new BridgeError('launch_home_changed','Gemini 插件目录与原安装记录不同，未更换安装位置。');
  try{
    const control={...agy,previouslyInstalled:!!state.agyInstalled&&!!state.agyDirectory};
    const checked=await preflightAgyPlugin(control,home,directory);
    if(requiredBy&&checked.enabled===false)throw insufficientHosts(requiredBy,'plugin_disabled');
    plan.preflight.agy=checked;
    return {...(agy.forInstall?.()??agy),previouslyInstalled:control.previouslyInstalled,
      listed:checked.installed,unlisted:checked.unlisted,denied:false as const};
  }catch(error){
    if(error instanceof BridgeError&&error.code==='agy_plugin_access_denied'){
      if(requiredBy)throw insufficientHosts(requiredBy,'unverified');
      return {directory:agy.directory,denied:true as const};
    }

    if(!(error instanceof BridgeError)||!['agy_plugin_invalid','agy_plugin_unverified'].includes(error.code))throw error;
    if(requiredBy){
      if('enabled' in error&&error.enabled===false)throw insufficientHosts(requiredBy,'plugin_disabled');
      if(!agyPluginDirectoryAbsent(agy.directory))throw insufficientHosts(requiredBy,'unverified');
      plan.preflight.agyBackground={version:agy.version};
      plan.notes.push(error.message+' 本次不改动 Gemini 插件。后台可通过 ACP 连接，未确认前台窗口能使用插件。');
    }else plan.notes.push(error.message+' 本次未改动 Gemini 插件。');
  }
}


export async function planPluginSetupV1(plan:PluginSetupPlanV1){
  const codexInitiallyInstalled=plan.inventories.find(value=>value.host==='codex')?.installed??false;
  const agy=plan.verifiedAgy?plan.verifiedAgy.plugin:await planAgyPlugin(plan,plan.candidate.directory,plan.candidate.manifest.files);
  return ()=>setupPlugins(plan,codexInitiallyInstalled,agy);
}

async function setupPlugins(plan:PluginSetupPlanV1,codexInitiallyInstalled:boolean,agy:Awaited<ReturnType<typeof planAgyPlugin>>){
  const {home,candidate,state,services,config,preflight:{claudeBackground:background},inventories,recoveredCaches,entryChanged,notes}=plan;
  const root=path.join(home,'marketplace'),statePath=path.join(home,'setup-state.json'),launcher=path.join(home,'bin','nxbridge.cjs');
  const repairedCodexCaches=new Set<string>();
  const inventory=inventories.find(value=>value.host==='codex');
  await preparePlugins(home,{packageRoot:candidate.directory,launcher,hosts:inventories.map(item=>item.host),codexVersion:inventory?async payload=>{
    inventory.plugins=items(await services.run('codex',pluginInventoryArgs('codex'))).filter(ownedPlugin);inventory.installed=pluginPresent(inventory.plugins);
    return await codexPublicationVersion(home,services.codexDirectory,inventory.plugins,{directory:payload,repaired:repairedCodexCaches,checkpoint:services.checkpoint})??readJson<{version:string}>(codexManifest(payload)).version;
  }:undefined});state.disabled=false;state.marketplace=root;atomicJson(statePath,state);
  services.checkpoint?.('prepared');
  const updates:unknown[]=[],reloadRequired={claude:false,codex:false};

  let codexPluginChanged=false;
  let codexManifestGuidance:{index:number;confirmed:string}|undefined;
  const rememberReloadGuidance=()=>{
    const saved=state.pendingReloadGuidance?.buildId===candidate.buildId?state.pendingReloadGuidance:undefined;
    const needed={claude:reloadRequired.claude||saved?.reloadRequired.claude||false,codex:reloadRequired.codex||saved?.reloadRequired.codex||false};
    if(needed.claude||needed.codex)state.pendingReloadGuidance={buildId:candidate.buildId,reloadRequired:needed,codexPluginChanged:codexPluginChanged||saved?.codexPluginChanged||false};
    else delete state.pendingReloadGuidance;
  };
  if(background){saveClaudeBackground(home,config,background);if(background.notice)notes.push(background.notice);}
  for(const inventory of inventories){
    const {host}=inventory,marketKey=host==='claude'?'claudeMarketplace':'codexMarketplace',installedKey=host==='claude'?'claudeInstalled':'codexInstalled';

    if(host==='codex'){inventory.plugins=items(await services.run(host,pluginInventoryArgs(host))).filter(ownedPlugin);inventory.installed=pluginPresent(inventory.plugins);}
    const beforeHomes=[host==='codex'?services.codexDirectory:services.claudeDirectory,...inventory.plugins.filter(value=>typeof value.installPath==='string').map(value=>path.resolve(value.installPath,'../../../../..'))];
    const beforeDirectories=[...new Set(beforeHomes.flatMap(directory=>installedCacheDirectories(directory,host)))].filter(directory=>inventory.plugins.some(value=>value.installed!==false&&(typeof value.installPath==='string'?sameDirectory(value.installPath,directory):path.basename(directory)===value.version)));
    const payload=host==='codex'?codexPayload(root):path.join(root,'plugins',host),preparedFiles=pluginFileHashes(payload,host);

    const filesChanged=!beforeDirectories.length||beforeDirectories.some(directory=>!isDeepStrictEqual(pluginFileHashes(directory,host),preparedFiles));
    if(host==='codex')codexPluginChanged=filesChanged;
    reloadRequired[host]=entryChanged(host==='codex'?['mcp-entry.mjs']:['mod-entry.mjs','mcp-entry.mjs'])||filesChanged;
    const targetVersion=readJson<{version:string}>(path.join(payload,host==='codex'?'.codex-plugin':'.claude-plugin','plugin.json')).version;
    const retainedCaches=[...recoveredCaches],installCodex=async()=>{
      const homes=[services.codexDirectory,...inventory.plugins.filter(value=>typeof value.installPath==='string').map(value=>path.resolve(value.installPath,'../../../../..'))];
      const previousVersion=readJson<{version:string}>(codexManifest(path.join(root,'plugins','codex'))).version;
      const result=await withRetainedCodexCaches(home,homes,targetVersion,async()=>{

        const noHosts=await services.nativeProcesses().then(value=>value.length===0,()=>false);
        const latest=items(await services.run('codex',pluginInventoryArgs('codex'))).filter(ownedPlugin).filter(value=>value.installed!==false);
        if(codexInitiallyInstalled&&!latest.length)return false;
        if(latest.length&&(!noHosts||latest.some(value=>value.enabled!==true)||latest.every(value=>value.version===targetVersion)))return false;
        publishCodexVersion(root,targetVersion);
        await services.run('codex',['plugin','add',`nxbridge@${MARKETPLACE}`,'--json']);return true;
      },inventory.installed?directory=>{
        notes.push(`Codex 缓存 ${directory} 归属无法核验，跳过可能覆盖它的原生 add，只同步已确认归属的活动缓存。`);
        return false;
      }:undefined).catch(async error=>{

        try{
          const installed=items(await services.run('codex',pluginInventoryArgs('codex'))).filter(ownedPlugin);
          publishCodexVersion(root,await codexPublicationVersion(home,services.codexDirectory,installed,{directory:payload,repaired:repairedCodexCaches,checkpoint:services.checkpoint})??previousVersion);
        }catch(verification){throw new BridgeError('plugin_registration_unverified',`Codex 登记未完成，且无法核验活动缓存版本；安装与恢复记录均已保留，请重新运行 nxbridge update。登记错误：${describeError(error)}；核验错误：${describeError(verification)}`);}
        throw error;
      });
      retainedCaches.push(...result.restored);
      if(!result.value){notes.push('本次只同步文件，保留 Codex 当前启用状态和正在使用的缓存路径。');return false;}
      if(result.restored.length)notes.push('已恢复旧版 Codex 插件缓存的原字节，升级前开始的轮次可继续使用；官方 add 执行期间仍有短暂路径切换窗口，下一轮任务会自动选择新版。');
      if(result.unretained.length)notes.push('local、同版本或更高版本的 Codex 缓存不能在原路径并存，否则会遮住目标版本；这些路径沿用官方替换行为，下一轮任务刷新。');
      return true;
    };
    if(!inventory.marketplace){await services.run(host,['plugin','marketplace','add',root,...(host==='codex'?['--json']:[])]);}

    rememberReloadGuidance();state[marketKey]=true;atomicJson(statePath,state);
    services.checkpoint?.('market:'+host);
    let mode='official-install';
    if(!inventory.installed){if(host==='codex'){if(!await installCodex())mode='file-sync-fallback';}else await services.run(host,['plugin','install',`nxbridge@${MARKETPLACE}`]);}
    else if(host==='claude'){
      try{await services.run(host,['plugin','update',`nxbridge@${MARKETPLACE}`,'--json']);mode='official-update';}
      catch(error){notes.push(`Claude 官方更新未完成，将检查现有自有缓存：${describeError(error)}`);mode='file-sync-fallback';}
    }else{
      const records=inventory.plugins.filter(value=>value.installed!==false),versionChanged=records.some(value=>value.version!==targetVersion);

      let noKnownHosts=false,hostsUnknown=false;
      if(versionChanged&&records.every(value=>value.enabled===true))try{noKnownHosts=(await services.nativeProcesses()).length===0;}catch{hostsUnknown=true;                       }
      if(versionChanged&&records.every(value=>value.enabled===true)&&noKnownHosts){
        mode=await installCodex()?'official-update':'file-sync-fallback';
      }else{
        mode='file-sync-fallback';
        if(versionChanged){
          const enabled=records.every(value=>value.enabled===true),fact=enabled?(hostsUnknown
            ?'无法核验本次安装已登记的 Codex 进程，只同步了插件文件；原生清单版本可能仍显示旧版，不影响使用'
            :'本次安装已登记的 Codex 进程仍在运行，为不打断它只同步了插件文件；原生清单版本可能仍显示旧版，不影响使用')
            :'Codex 插件保持原有禁用或未确认的启用状态，只同步文件；原生清单版本可能仍显示旧版';
          codexManifestGuidance={index:notes.length,confirmed:fact+(enabled?'，之后这些进程退出时再执行一次 nxbridge update 即可刷新。':'，启用后重新运行 update 可刷新。')};
          notes.push(fact+'。');
        }
      }
    }
    const installed=items(await services.run(host,pluginInventoryArgs(host))).filter(ownedPlugin);
    if(!pluginPresent(installed))throw new BridgeError('plugin_registration_missing',`${host} 未报告 nxbridge 安装成功，保留安装记录以便修复。`);

    if(host==='codex'){publishCodexVersion(root,(await codexPublicationVersion(home,services.codexDirectory,installed,{directory:payload,repaired:repairedCodexCaches,checkpoint:services.checkpoint}))!);reloadRequired.codex||=repairedCodexCaches.size>0;codexPluginChanged||=repairedCodexCaches.size>0;}
    const homes=[host==='claude'?services.claudeDirectory:services.codexDirectory,...installed.filter(value=>typeof value.installPath==='string').map(value=>path.resolve(value.installPath,'../../../../..'))];
    let directories=[...new Set(homes.flatMap(directory=>installedCacheDirectories(directory,host)))];
    if(!directories.length)throw new BridgeError('installed_cache_missing',`${host} 没有可核验的 nxbridge 插件缓存；安装记录保留，可重新执行 setup 修复。`);
    const activeDirectories=host==='codex'?directories.filter(directory=>installed.some(value=>value.installed!==false&&(typeof value.installPath==='string'?sameDirectory(value.installPath,directory):path.basename(directory)===value.version))):directories;
    if(!activeDirectories.length)throw new BridgeError('installed_cache_missing',`${host} 没有可核验的活动插件缓存，保留旧目录以便修复。`);
    if(host==='codex'){

      directories=directories.filter(directory=>activeDirectories.includes(directory)||cacheBelongsTo(directory,'codex',home));
      const pruned=await pruneRetainedCodexCaches(home,directories,activeDirectories,retainedCaches,services.nativeProcesses);notes.push(...pruned.notes);directories=directories.filter(directory=>!pruned.removed.includes(directory));
    }
    for(const directory of activeDirectories){
      rememberReloadGuidance();atomicJson(statePath,state);
      await commitCache(home,host,path.resolve(directory,'../../../../..'),payload,directory,services.checkpoint);
    }
    if(mode==='file-sync-fallback')notes.push(`${host} 使用自有缓存文件同步；未卸载再安装，保留已有启用状态，不修改 hooks 信任记录。`);
    const observedAt=new Date().toISOString(),cacheInventory=activeDirectories.map(directory=>({host,directory,nativeVersion:installed.find(value=>typeof value.installPath==='string'?sameDirectory(value.installPath,directory):path.basename(directory)===value.version)?.version??null,observedAt}));
    updates.push({host,mode,paths:activeDirectories,contentChanged:reloadRequired[host],cacheVersions:cacheInventory.map(value=>({...value,cacheVersion:targetVersion,nativeInventoryLag:value.nativeVersion!==null&&value.nativeVersion!==targetVersion})),...(host==='codex'?{retainedCaches:directories.filter(directory=>!activeDirectories.includes(directory))}:{})});state[installedKey]=true;state.cacheInventory=[...(state.cacheInventory??[]).filter(value=>value.host!==host),...cacheInventory];state.cacheDirectories=[...(state.cacheDirectories??[]).filter(value=>value.host!==host),...directories.map(directory=>({host,directory}))];atomicJson(statePath,state);
    services.checkpoint?.('cache-state:'+host);
  }
  const hasGemini=!!candidate.manifest.files['plugins/agy/plugin.json'];
  if(hasGemini&&hostEnabled(plan.installationConfig,'agy')){
    const unavailable=state.agyPrivateUnavailable;
    try{
      preparePrivateAgyPlugin(home,candidate.directory);
      delete state.agyPrivateUnavailable;
    }catch(error){
      state.agyPrivateUnavailable=true;
      notes.push(error instanceof BridgeError&&error.code==='agy_plugin_conflict'
        ?'Gemini 的私有插件副本目录内有其他文件，已原样保留。本次没有生成手动安装命令。'
        :'这次没能更新 Gemini 的私有插件副本，已跳过手动安装命令。下次运行 nxbridge setup 时会重新准备。');
    }

    if(unavailable!==state.agyPrivateUnavailable)atomicJson(statePath,state);
  }
  if(!agy||agy.denied){
    if(state.agyDirectory&&hasGemini){

      if(state.agySync)state.agySync={...state.agySync,id:randomUUID(),buildId:candidate.buildId};
      else if(agy&&state.agyInstalled&&state.agyPluginVerified&&state.agyPluginStatus!=='removed')
        deferAgyPlugin(state,state.agyDirectory,candidate.buildId,false);
      if(state.agySync){
        if(agy&&(state.agySync.failures??0)<agyInstallLimit)state.agySync.denied=true;
        atomicJson(statePath,state);
      }
    }
    if(agy){
      updates.push({host:'agy',mode:'deferred',reason:'denied',paths:[agy.directory],contentChanged:false});
      notes.push(agySetupDenied(agy.directory,state.agySync));
    }else{
      const issue=agyPluginIssue(state);
      if(issue&&hostEnabled(plan.installationConfig,'agy'))notes.push(agyPluginText(issue,agySetupCommand(home,state)).zh);
    }
  }else{

    const update=await withSetupRecoveryLock(home,async()=>{
      const current=readJson<SetupState>(statePath);
      if(current.disabled||JSON.stringify(current.pendingSetup)!==JSON.stringify(state.pendingSetup)||
        !sameAgySetup(current,state))throw pluginChanged();
      deferAgyPlugin(state,agy.directory,candidate.buildId,agy.listed,agy.unlisted);

      if(state.pendingSetup?.agyDirectoryPresent&&state.agySync?.id&&!state.agySync.attempted)state.pendingSetup.agyWriteId=state.agySync.id;
      atomicJson(statePath,state);
      const ticket=new AgyPluginTicket(home,state,()=>hostEnabled(plan.installationConfig,'agy')&&
        state.pendingSetup?.runtimeDirectory===candidate.directory&&state.pendingSetup?.buildId===candidate.buildId);
      return installAgyPlugin(agy,home,candidate.directory,ticket);
    });
    updates.push(update);
    if(update.mode==='deferred'){
      if(update.reason==='denied')notes.push(agySetupDenied(agy.directory,state.agySync));
      else if(update.reason==='retry')notes.push('Gemini 的 nxbridge 插件这次没装好，协调器会自动重试。');
      else if(update.reason!=='busy')notes.push(agyPluginText(update.reason,agySetupCommand(home,state)).zh);
      else if(update.enabled!==false)notes.push('Gemini 插件目录正在使用，协调器会在目录释放后自动完成更新。');
    }
    if(update.enabled===false)notes.push(agyPluginText('disabled').zh);
  }

  const deferred=state.pendingReloadGuidance;
  if(deferred?.buildId===candidate.buildId){
    for(const {host} of inventories)reloadRequired[host]||=deferred.reloadRequired[host];
    if(inventory)codexPluginChanged||=deferred.codexPluginChanged;
  }
  if(repairedCodexCaches.size)notes.push('已补齐并修复本次安装可核验的 Codex 插件缓存：'+[...repairedCodexCaches].join('、')+'。已打开的 Codex 会话请按下方步骤重新加载。');
  return{updates,reloadRequired,codexPluginChanged,codexManifestGuidance};
}

function uninstallRetryCommand(home:string,entry:string,purge:boolean|undefined):string{
  const windows=process.platform==='win32',quote=(value:string)=>"'"+value.replaceAll("'",windows?"''":"'\\''")+"'";
  const command=[quote(process.execPath),quote(entry),'uninstall',...(purge?['--purge']:[])].join(' ');
  return windows?'$env:NXBRIDGE_HOME='+quote(home)+'; & '+command:'NXBRIDGE_HOME='+quote(home)+' '+command;
}

export async function uninstall(home=bridgeHome(),options:{dryRun?:boolean;purge?:boolean}={},input:Partial<SetupServices>={}):Promise<unknown>{
  await recoverRetainedCaches(home,options.dryRun);
  const recoveryNotes=await recoverSetup(home,options.dryRun);
  const filename=path.join(home,'setup-state.json'),recorded=existsSync(filename);
  const selfInstalled=ownsRuntime(home,PACKAGE_ROOT),sourcePath=existsSync(PACKAGE_ROOT)?realpathSync.native(PACKAGE_ROOT):path.resolve(PACKAGE_ROOT);
  const installedRuntime=activeRuntime(home),recordedSource=installedRuntime?.source;
  const state:SetupState=recorded?readJson(filename):freshState(home),root=path.join(home,'marketplace'),notes:string[]=[...recoveryNotes],failures:string[]=[],actions:string[]=[];
  const config=loadConfig(home);
  for(const host of MARKETPLACE_HOSTS)if(state.hostHomes?.[host])config[homeKey(host)]=state.hostHomes[host];
  const services=servicesFor(home,{...(state.hostHomes?{codexDirectory:state.hostHomes.codex,claudeDirectory:state.hostHomes.claude}:{}),...input},config);
  const ownedRoot=ownedMarketplace(root,home,recorded?state:undefined);
  if(!recorded)state.managedFiles=recoverManagedFiles(home,services.pathValue);
  if(ownedRoot){
    for(const host of MARKETPLACE_HOSTS){

      if(state.hostHomes&&!state.hostHomes[host]&&!state[`${host}Installed`]&&!state[`${host}Marketplace`])continue;
      try{
        const [marketplaces,plugins]=await Promise.all([services.run(host,['plugin','marketplace','list','--json']),services.run(host,pluginInventoryArgs(host))]);
        const existing=items(marketplaces).find(value=>value.name===MARKETPLACE),source=marketplaceSource(existing);
        if(existing&&(typeof source!=='string'||!sameDirectory(source,root))){failures.push(`${host} 的同名市场已改变来源，保留当前安装。`);continue;}
        state[host==='claude'?'claudeInstalled':'codexInstalled']=pluginPresent(items(plugins));
        state[host==='claude'?'claudeMarketplace':'codexMarketplace']=!!existing;
        const homes=[host==='claude'?services.claudeDirectory:services.codexDirectory,...items(plugins).filter(ownedPlugin).filter(value=>typeof value.installPath==='string').map(value=>path.resolve(value.installPath,'../../../../..'))];
        const directories=[...new Set(homes.flatMap(directory=>installedCacheDirectories(directory,host)))];
        state.cacheDirectories=[...(state.cacheDirectories??[]).filter(value=>value.host!==host),...directories.map(directory=>({host,directory}))];
      }catch(error){notes.push(`${host} 安装清单读取失败，按已有记录处理：${describeError(error)}`);}
    }
  }
  for(const host of ['claude','codex'] as const){
    if(state[host==='claude'?'claudeInstalled':'codexInstalled'])actions.push(`卸载 ${host} 的 nxbridge 插件`);
    if(state[host==='claude'?'claudeMarketplace':'codexMarketplace'])actions.push(`移除 ${host} 的自有 ${MARKETPLACE} 市场`);
  }
  for(const cache of state.cacheDirectories??[])if(cacheBelongsTo(cache.directory,cache.host,home))actions.push(`删除 ${cache.host} 的自有缓存 ${cache.directory}`);
  if(state.agyInstalled)actions.push('卸载 Gemini 的 nxbridge 插件');
  actions.push('停止 broker，仅回收可核验的自有后台运行时','恢复本次安装管理的命名空间配置，保留用户改动','移除未改动的自有命令与 shell wrapper');
  actions.push('删除已无活 broker 引用的自有版本目录');
  if(ownedRoot)actions.push(`删除自有插件目录 ${root}`);
  if(options.purge)actions.push(`清除 ${home} 中的 nxbridge 私有数据，并保留防止旧窗口重启协调器的停用标记和锁文件`);
  if(options.dryRun)return{dryRun:true,purge:options.purge??false,actions,notes,failures,notice:'仅预览；没有写入配置、删除文件或停止进程。'};
  const startup=options.purge&&existsSync(home)?await reserveBrokerStartup(home,await processIdentity(process.pid)):undefined;
  try{
  const save=()=>atomicJson(filename,state);
  if(recorded||ownedRoot||existsSync(path.join(home,'run','token'))){
    state.disabled=true;delete state.pendingSetup;
    if(state.agySync||recorded)await withSetupRecoveryLock(home,async()=>{
      const latest=readJson<SetupState>(filename);
      state.agySync=latest.agySync;
      state.agyPluginStatus=latest.agyPluginStatus;
      state.agyPluginVerified=latest.agyPluginVerified;
      save();
    });
    else save();
  }
  let contacted=false,stopped=true,shutdown:{notes:string[];nativeRetirementNotes?:unknown}|undefined;
  let ledgerIssue:OfflineLedgerIssue|undefined;
  try{
    const identity=await services.broker<{pid:number;runtime?:{generation:string}}>('ping',{}, {home,start:false});
    contacted=true;
    if(!Number.isSafeInteger(identity?.pid)||identity.pid<=0||!identity.runtime?.generation)
      throw new BridgeError('broker_generation_unknown','无法核验原协调器代次。');
    const {pid,runtime:{generation}}=identity;
    shutdown=await services.broker('shutdown',{releaseOwned:true,reason:'uninstall',expectedBroker:{pid,generation}},{home,start:false,mutation:true,timeout:60000});
    const end=Date.now()+15000;
    for(;;){
      const state=await ownedProcessState({pid,startedAt:generation,generationFormat});
      if(state==='dead')break;
      if(state==='unknown'||Date.now()>=end)throw new BridgeError('broker_shutdown_unconfirmed','原协调器尚未确认退出。');
      await delay(50);
    }
  }catch(error){if(contacted||!['ENOENT','ECONNREFUSED'].includes((error as NodeJS.ErrnoException)?.code??'')){stopped=false;failures.push('停止 broker 失败：'+describeError(error));}}
  if(stopped&&existsSync(home))try{
    await withBrokerOwnerGuard(home,async()=>{
      const legacy=await inspectLegacyBrokers(home,{resources:options.purge,ledgerMustBeClosed:options.purge});
      if(legacy.verified.length||legacy.unverified.length)throw new BridgeError('broker_legacy_unverified','旧协调器尚未确认退出，请运行 nxbridge repair 核验。');
      await startup?.assertCurrent();
      const fallback=await releaseOwnedOfflineStatus(home,config,{purge:options.purge});
      ledgerIssue=fallback.ledgerIssue;
      if(shutdown){
        notes.push(...unresolvedShutdownNotes(shutdown.notes,shutdown.nativeRetirementNotes,fallback.settledClaude));
        shutdown=undefined;
      }
      notes.push(...fallback.notes);if(fallback.pending)stopped=false;
    });
  }catch(error){stopped=false;failures.push('自有进程离线回收未完成：'+describeError(error));}
  if(shutdown)notes.push(...shutdown.notes);

  const absent=new Set<Host>();
  const retainedEntry=selfInstalled?CLI_PATH:installedRuntime?pendingBrokerRuntime(home,installedRuntime.buildId)?.entry:undefined;
  for(const host of ['codex','claude'] as const){
    if(failures.some(value=>value.startsWith(host+' 的同名市场')))continue;
    const installed=host==='claude'?'claudeInstalled':'codexInstalled',market=host==='claude'?'claudeMarketplace':'codexMarketplace';
    for(const [key,args] of [[installed,['plugin',host==='claude'?'uninstall':'remove',`nxbridge@${MARKETPLACE}`]],[market,['plugin','marketplace','remove',MARKETPLACE]]] as const){
      if(!state[key]||key===market&&state[installed])continue;
      try{await services.run(host,[...args]);}
      catch(error){
        if(missingHost(error)){
          absent.add(host);state[installed]=false;state[market]=false;save();
          notes.push(`找不到 ${host} 命令，已跳过原生卸载。重新安装 ${host} 后可能需要手动移除插件和市场。`);
          break;
        }
        if(!alreadyGone(error)){failures.push(`${host} ${args.join(' ')}：${describeError(error)}`);continue;}
      }
      state[key]=false;save();
    }
  }
  if(state.agyInstalled)try{
    await withSetupRecoveryLock(home,async()=>{
      const current=readJson<SetupState>(filename);
      if(!current.disabled||current.pendingSetup||!sameAgySetup(current,state))throw pluginChanged();
      const agy=await (services.agy??nativeAgyPlugin)(config,home);
      await uninstallAgyPlugin(agy,home,state.agyDirectory?{directory:state.agyDirectory,configured:agy?.directory??configuredAgyDirectory(config)}:undefined);
      state.agyInstalled=false;delete state.agyDirectory;delete state.agySync;delete state.agyPluginStatus;delete state.agyPluginVerified;save();
    });
  }catch(error){failures.push('卸载 Gemini 的 nxbridge 插件失败：'+describeError(error));}
  if(!state.agyInstalled&&recorded)try{
    removeAgyDirectory(privateAgyPlugin(home),home,false);
  }catch(error){failures.push('清理 Gemini 插件私有副本失败：'+describeError(error));}
  if(absent.has('codex')&&state.changes.length)notes.push('找不到 Codex 命令，保留原有命名空间配置。');
  else if(!state.codexInstalled&&state.changes.length){
    try{
      const configFile=path.join(services.codexDirectory,'config.toml'),current=existsSync(configFile)?parse(readFileSync(configFile,'utf8')) as Record<string,any>:{},edits=[];
      for(const [name,field] of namespaceFields){
        const keyPath='features.'+name,change=state.changes.find(item=>item.keyPath===keyPath);
        if(!change)continue;
        const value=current.features?.[name]??null;
        const restored=namespaceBaseline(value,field,object(current.mcp_servers),change);
        if(!equal(restored,change.before))notes.push(`${keyPath} 已被用户修改，保留用户改动。`);
        if(equal(value,restored))continue;

        if(typeof restored==='boolean')edits.push({keyPath,value:null,mergeStrategy:'replace'});
        edits.push({keyPath,value:restored,mergeStrategy:'replace'});
      }
      if(edits.length){const client=await services.control({...loadConfig(home),codexHome:services.codexDirectory});try{await client.request('config/batchWrite',{edits,filePath:configFile},{mutation:true});}finally{await client.close();}}
      state.changes=[];save();
    }catch(error){if(missingHost(error))notes.push('找不到 Codex 命令，保留原有命名空间配置。');else failures.push('恢复命名空间配置失败：'+describeError(error));}
  }
  const remainingCaches:NonNullable<SetupState['cacheDirectories']>=[];
  for(const cache of state.cacheDirectories??[]){
    if(!existsSync(cache.directory))continue;
    const installed=cache.host==='claude'?state.claudeInstalled:state.codexInstalled;
    if(installed||failures.some(value=>value.startsWith(cache.host+' 的同名市场'))||!cacheBelongsTo(cache.directory,cache.host,home)){remainingCaches.push(cache);notes.push(`保留未卸载或归属无法核验的 ${cache.host} 缓存 ${cache.directory}。`);continue;}
    try{rmSync(cache.directory,{recursive:true,force:true});}catch(error){remainingCaches.push(cache);failures.push(`删除 ${cache.host} 自有缓存失败：${describeError(error)}`);}
  }
  state.cacheDirectories=remainingCaches;
  let wrappers:ReturnType<typeof removeInstalledWrappers>={removed:[],notes:[],remaining:[]};
  try{wrappers=removeInstalledWrappers(home);notes.push(...wrappers.notes);}catch(error){wrappers.notes.push('shell wrapper 记录无法读取，保留现有文件。');failures.push('清理 shell wrapper 失败：'+describeError(error));}
  const allRemoved=!state.claudeInstalled&&!state.codexInstalled&&!state.agyInstalled&&!state.claudeMarketplace&&!state.codexMarketplace;
  if(!allRemoved&&(recorded||ownedRoot))save();
  let managed={removed:[] as string[],notes:[] as string[],remaining:state.managedFiles??[]};
  if(allRemoved){managed=removeManagedFiles(state.managedFiles??[],home);state.managedFiles=managed.remaining;notes.push(...managed.notes);if(recorded||ownedRoot)save();if(ownedRoot)try{rmSync(root,{recursive:true,force:true});}catch(error){failures.push('删除自有插件目录失败：'+describeError(error));}const agyHooks=agyHookDirectory(home);if(existsSync(agyHooks))try{rmSync(agyHooks,{recursive:true,force:true});}catch(error){failures.push('删除 AGY 钩子目录失败：'+describeError(error));}}
  const processes=await pruneProcessOwnership(home,options.purge??false);notes.push(...processes.notes);
  const cleanupPending=!stopped||processes.pending;
  if(allRemoved&&!cleanupPending)try{
    const cleanup=await pruneRuntimes(home,true);notes.push(...cleanup.notes);
    if(cleanup.protected.length)failures.push('仍有活 broker 引用旧运行代码，版本目录暂时保留。');
    else if(existsSync(path.join(home,'install-manifest.json')))rmSync(path.join(home,'install-manifest.json'));
  }catch(error){failures.push('清理自有运行代码失败：'+describeError(error));}
  let purged=false;
  if(options.purge){
    let runtimePending=true;
    try{runtimePending=(await Promise.all(managedRuntimes(home).map(record=>managedRuntimeState(home,record.value)))).some(state=>state!=='dead');}catch(error){notes.push('托管运行时记录无法核验，保留私有目录：'+describeError(error));}

    const retained=[...managed.remaining.map(value=>value.file),...remainingCaches.map(value=>value.directory),...wrappers.remaining];
    const atRisk=retained.some(file=>{
      if(inside(home,file))return true;
      try{return inside(realpathSync.native(home),realpathSync.native(file));}catch{return true;}
    });
    if(cleanupPending||failures.length||!allRemoved||atRisk||runtimePending)
      failures.push(ledgerIssue?'还有未完成的清理，私有目录暂不删除。':'还有未完成的清理或仍在运行的进程，私有目录暂不删除；处理后可重新执行 uninstall --purge。');
    else if(!recorded&&!ownedRoot||path.dirname(path.resolve(home))===path.resolve(home)||sameDirectory(home,homedir())||sameDirectory(home,process.cwd())||inside(home,PACKAGE_ROOT)&&!selfInstalled)failures.push('无法确认该目录是 nxbridge 独立使用的私有目录，未删除。');
    else{
      const target=realpathSync.native(home),source=sourcePath,cwd=realpathSync.native(process.cwd());
      if(sameDirectory(target,homedir())||sameDirectory(target,cwd)||sameDirectory(target,source)||inside(target,source)&&!selfInstalled||inside(target,cwd))failures.push('私有目录实际指向工作目录或用户目录，未删除。');
      else if(startup)try{await purgeInstallation(target,startup);purged=true;}catch(error){failures.push('清除私有数据失败：'+describeError(error));}
    }
  }
  const purgeEntry=!selfInstalled&&existsSync(CLI_PATH)?CLI_PATH:recordedSource&&existsSync(path.join(recordedSource,'nxbridge.mjs'))?path.join(recordedSource,'nxbridge.mjs'):undefined;
  const purgeStep=purgeEntry?`运行 node "${purgeEntry}" uninstall --purge`:'在发布包目录里运行 node nxbridge.mjs uninstall --purge';
  const retryUninstall=options.purge?purgeStep:purgeEntry?`运行 node "${purgeEntry}" uninstall`:'在发布包目录里运行 node nxbridge.mjs uninstall';
  const retryEntry=retainedEntry??purgeEntry;
  const compatibleRetry=ledgerIssue!=='schema_newer'&&ledgerIssue!=='schema_outdated';
  const retryCommand=cleanupPending&&compatibleRetry&&retryEntry&&lstatSync(retryEntry,{throwIfNoEntry:false})?.isFile()?uninstallRetryCommand(home,retryEntry,options.purge):undefined;
  const ledger=path.join(home,'nxbridge.db');

  const retryShell=process.platform==='win32'?'（在 PowerShell 里）':'';
  const ledgerRetry=retryCommand?`再运行下面这条卸载命令${retryShell}：\n${retryCommand}`:'再用可读取这个记录库的 nxbridge 版本继续卸载。';
  let ledgerNotice:string|undefined;
  switch(ledgerIssue){
    case 'corrupt':{
      const preserved=retryCommand?'这个文件原样保留，再次卸载要用的程序也还在。':'这个文件原样保留。';
      ledgerNotice=`卸载要先读取 nxbridge 的记录库 ${ledger}，但这个文件已经损坏、读不出来，nxbridge 无法确认它启动过的后台成员是否都已停止，所以卸载停在了这一步。${preserved}如果你有这个文件损坏前的备份，先把它换回去，${ledgerRetry}\n没有备份的话，请保留这个文件，到 nxbridge 的 GitHub 仓库提交问题，由维护者协助恢复。`;
      break;
    }
    case 'busy':ledgerNotice=`卸载暂时读不了 nxbridge 的记录库 ${ledger}，这个文件正被占用。`+(retryCommand
      ?`请稍等一会儿，再运行下面这条卸载命令${retryShell}；如果你正用数据库工具打开着这个文件，请先关掉它：\n${retryCommand}`
      :'如果你正用数据库工具打开着这个文件，请先关掉它，再继续卸载。');break;
    case 'schema_newer':ledgerNotice=`卸载暂时读不了 nxbridge 的记录库 ${ledger}。这个记录库来自较新版本，请使用能读取它的较新版本继续卸载。`;break;
    case 'schema_outdated':ledgerNotice=`卸载暂时读不了 nxbridge 的记录库 ${ledger}。请按下方的版本提示处理记录库，再用能读取它的版本继续卸载。`;break;
    case 'access':ledgerNotice=`卸载暂时读不了 nxbridge 的记录库 ${ledger}。请按下方的错误说明，恢复对这个文件和所在文件夹的读写权限，${ledgerRetry}`;break;
    case 'unavailable':ledgerNotice=`卸载暂时读不了 nxbridge 的记录库 ${ledger}。请按下方的错误说明处理，${ledgerRetry}`;break;
  }
  const removed=allRemoved&&failures.length===0&&!cleanupPending;
  const preservedNotice=ledgerNotice??(removed
    ?`nxbridge 的配置、配对账本和消息记录已保留在 ${home}；nxbridge 命令已移除。如需一并清除私有数据（会保留防止旧窗口重启的停用标记和锁文件），请${purgeStep}。`
    :cleanupPending&&retryCommand?`卸载还没全部完成，配置、配对信息和消息记录都还保留在 ${home}。请运行下面这条命令${retryShell}再卸载一次：\n${retryCommand}`
    :cleanupPending?`卸载还没全部完成，配置、配对信息和消息记录都还保留在 ${home}。请${retryUninstall}。`
    :`卸载没有全部完成，配置、配对账本和消息记录都还在 ${home}；处理完上面的失败项后，请${retryUninstall}。`);
  return{removed,wrappers,files:managed.removed,processes,purged,notes,failures,...(cleanupPending?{cleanupPending,...(retryCommand?{retryCommand}:{})}:{}),
    notice:options.purge&&purged?'已清除 nxbridge 私有数据。停用标记和锁文件会阻止旧窗口竞争启动，两端原生会话历史仍在。':preservedNotice};
  }finally{await startup?.();}
}
