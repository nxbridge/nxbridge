import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { BridgeError } from '../shared/errors.js';
import { readJson, sameDirectory } from '../shared/files.js';
import { remainingTime } from '../shared/time-budget.js';
import { cacheBelongsTo, installedCacheDirectories, managedMarker, ownsMarketplace } from '../install/installation.js';
import type { OwnedProcessRecord } from './owned-processes.js';
import { ownedProcessState } from './process-stop.js';
import { codexArguments, processAncestors, processDescendants, processIdentity, type ProcessIdentity } from './process.js';
import { psEnvironment } from './posix/posix-process.js';
import {captureMcpGroups,cleanupMcpGroups,readMcpIdentities,recheckMcpGroups,type McpGroupProof} from './posix/mcp-groups.js';
import {matchesMcpCommand,type McpCommand,type McpCommandContext} from './mcp-command.js';
import {readWindowsProcessArguments} from './windows/windows-hook-identity.js';
export type {McpCommand,McpCommandContext} from './mcp-command.js';

const execute = promisify(execFile);
const generation = (identity: Pick<ProcessIdentity, 'pid' | 'startedAt'>) => identity.pid + ':' + identity.startedAt;
const ended = (identity: ProcessIdentity) => ['Z', 'X'].includes(identity.state ?? '');
const unavailable = () => new BridgeError('runtime_workload_unverified', '无法核验原运行时内所有可能被回收的进程，未停止原会话。');

async function posixChildren(pids: number[], deadline: number): Promise<ProcessIdentity[]> {
  let stdout: string;
  try {
    ({ stdout } = await execute(process.platform === 'darwin' ? '/usr/bin/pgrep' : 'pgrep', ['-P', pids.join(',')], {
      encoding: 'utf8', env: psEnvironment(), timeout: remainingTime(deadline, 2000), maxBuffer: 65536,
    }));
  } catch (error) {
    const result = error as { code?: number; killed?: boolean; stdout?: string };
    if (result.code === 1 && !result.killed && !result.stdout?.trim()) return [];
    throw error;
  }
  const children = stdout.trim().split(/\s+/).map(Number);
  if (children.some(pid => !Number.isSafeInteger(pid) || pid <= 0) || children.length > 128) throw unavailable();
  const identities = process.platform==='darwin'?await readMcpIdentities(children):await Promise.all(children.map(async pid => {
    try { return await processIdentity(pid); }
    catch (error) { if ((error as BridgeError).code === 'process_missing') return undefined; throw error; }
  }));
  return identities.flatMap(child => child && !ended(child) && pids.includes(child.parentPid) ? [child] : []);
}

export interface RuntimeWorkload {
  native: ProcessIdentity;
  owners: OwnedProcessRecord[];
  infrastructure?: (candidate: ProcessIdentity,scope:RuntimeWorkloadScope) => boolean | Promise<boolean>;
}
export interface RuntimeWorkloadScope {inWindowsJob:boolean;nativeChain:readonly ProcessIdentity[];windowsJobMembers:readonly ProcessIdentity[];inContainer:boolean;containerMembers:readonly ProcessIdentity[];processes?:readonly ProcessIdentity[]}

function jobConsole(candidate:ProcessIdentity,inWindowsJob:boolean):boolean{
  const system=process.env.SystemRoot;
  return process.platform==='win32'&&inWindowsJob&&!!system&&!!candidate.image&&sameDirectory(candidate.image,path.join(system,'System32','conhost.exe'))&&/^\d+$/.test(candidate.startedAt);
}
const consoleParent=(candidate:ProcessIdentity,parent:ProcessIdentity)=>parent.pid===candidate.parentPid&&/^\d+$/.test(parent.startedAt)&&BigInt(candidate.startedAt)>=BigInt(parent.startedAt);

                                              
export function ownedWindowsConsoleInfrastructure(candidate:ProcessIdentity,scope:{inWindowsJob:boolean;nativeChain:readonly ProcessIdentity[]}):boolean {
  return jobConsole(candidate,scope.inWindowsJob)&&scope.nativeChain.some(parent=>consoleParent(candidate,parent));
}

                                   
export async function assertRuntimeWorkloadIdle(workload: RuntimeWorkload): Promise<void> {
  const stale = await inspectRuntimeWorkload(workload);
  if (stale && await inspectRuntimeWorkload(workload))
    throw new BridgeError('runtime_workload_active', '原运行时的进程在核验期间发生变化，稍后再试。');
}

async function inspectRuntimeWorkload({ native, owners, infrastructure }: RuntimeWorkload): Promise<boolean> {
  const containers = new Map<string, OwnedProcessRecord>();
  for (const owner of owners) if (owner.windowsJob || owner.posixGroup) {
    const key = JSON.stringify([generation(owner.identity), owner.windowsJob, !!owner.posixGroup]), previous = containers.get(key);
    if (previous?.native && owner.native && generation(previous.native) !== generation(owner.native)) throw unavailable();
    if (!previous || !previous.native) containers.set(key, owner);
  }
  if (!owners.length || containers.size > 1 || owners.some(owner => owner.releasedToUser)) throw unavailable();
  const container = containers.values().next().value, structural = new Set([generation(native)]), roots = [native];
  if (!container && !owners.some(owner => generation(owner.identity) === generation(native))) throw unavailable();
  if (container) {
    const chain = await processAncestors(native.pid, 32);
    const leader = chain.findIndex(process => generation(process) === generation(container.identity));
    if (chain[0] && generation(chain[0]) === generation(native) && leader >= 0) {
      for (const process of chain.slice(0, leader + 1)) {
        if (ended(process)) throw unavailable();
        structural.add(generation(process));
        if (process.pid !== native.pid) roots.push(process);
      }
    } else if (container.posixGroup && container.native && generation(container.native) === generation(native)) {
                                            
      const current = await processIdentity(container.identity.pid);
      if (generation(current) !== generation(container.identity) || ended(current)) throw unavailable();
      structural.add(generation(current));roots.push(current);
    } else if (container.windowsJob) {
                                            
      if (await ownedProcessState(container.identity) !== 'dead') throw unavailable();
    } else throw unavailable();
  }
  const scope = new Map(roots.map(process => [generation(process), process])),jobMembers=new Set<string>(),containerMembers=new Map<string,ProcessIdentity>();
  const collect = (processes: ProcessIdentity[]) => {
    for (const process of processes) if (!ended(process)) scope.set(generation(process), process);
  };
  if (container) {
    try {
      const members = await processDescendants(container.identity, container);
      if (generation(native) !== generation(container.identity) && !members.some(member => generation(member) === generation(native))) throw unavailable();
      collect(members);
      for(const member of [container.identity,...members])if(!ended(member))containerMembers.set(generation(member),member);
      if(container.windowsJob)for(const member of members)jobMembers.add(generation(member));
    } catch {
      throw unavailable();
    }
  }
  for (const owner of owners) {
    if (structural.has(generation(owner.identity))) continue;
    const state = await ownedProcessState(owner.identity);
    if (state === 'unknown') throw unavailable();
    if (state === 'alive') {
      const current = await processIdentity(owner.identity.pid);
      if (generation(current) !== generation(owner.identity)) throw unavailable();
      collect([current]);
    }
  }
  const windowsJobMembers=[...scope.values()].filter(process=>jobMembers.has(generation(process)));
  let stale = false;
  const inspect = async (processes: ProcessIdentity[]) => {
    for (const candidate of processes) {
      if (structural.has(generation(candidate))) continue;
      let failure: {error: unknown} | undefined;
      try { if (await infrastructure?.(candidate,{inWindowsJob:jobMembers.has(generation(candidate)),nativeChain:roots,windowsJobMembers,inContainer:containerMembers.has(generation(candidate)),containerMembers:[...containerMembers.values()],processes})) continue; }
      catch (error) { failure = {error}; }
      if (await ownedProcessState(candidate) === 'dead') {
                                                
        stale = true;
        continue;
      }
      if (failure) throw failure.error;
      const image = candidate.image ? path.basename(candidate.image) : candidate.name;
      const name = /^[\w.+-]{1,64}$/.test(image) ? `，程序 ${image}` : '';
      throw Object.assign(new BridgeError('runtime_workload_active', `原运行时还有无法证明可安全回收的进程（PID ${candidate.pid}），其父进程为 ${candidate.parentPid}${name}。等待它结束后再试。`),{restartBlocker:{pid:candidate.pid,procStart:candidate.startedAt,...(image?{image}:{})}});
    }
  };
  if (process.platform !== 'win32') {
    const deadline = performance.now() + 5000, seen = new Set<number>();
    let frontier = [...scope.values()].map(process => process.pid);
    while (frontier.length) {
      for (const pid of frontier) seen.add(pid);
      if (seen.size > 128) throw unavailable();
      const children = await posixChildren(frontier, deadline);
      if(container?.posixGroup&&children.some(child=>!scope.has(generation(child)))){
                                                        
        const current=await processDescendants(container.identity,container);
        for(const member of current)if(!ended(member))containerMembers.set(generation(member),member);
        collect(current);
      }
      collect(children);
      frontier = children.flatMap(child => seen.has(child.pid) ? [] : [child.pid]);
    }
  }
                                                     
  await inspect([...scope.values()]);
  if (await ownedProcessState(native) !== 'alive') throw unavailable();
  return stale;
}

export function mcpCommands(servers: unknown): McpCommand[] {
  return Object.values(servers && typeof servers === 'object' ? servers : {}).flatMap(server =>
    server?.enabled !== false && typeof server?.command === 'string'
    && (server.args === undefined || Array.isArray(server.args) && server.args.every((arg: unknown) => typeof arg === 'string'))
      ? [{ command: server.command, args: server.args as string[] | undefined,...(typeof server.cwd==='string'?{cwd:server.cwd}:{}),...(server.env&&typeof server.env==='object'&&!Array.isArray(server.env)&&Object.values(server.env).every(value=>typeof value==='string')?{env:server.env as Record<string,string>}:{}) }] : []);
}

                                   
export function pluginMcpCommands(inventory:unknown,configHome:string):McpCommand[]{
  const object=inventory&&typeof inventory==='object'?inventory as Record<string,unknown>:{};
  const plugins=Array.isArray(inventory)?inventory:Array.isArray(object.installed)?object.installed:Array.isArray(object.plugins)?object.plugins:[];
  const component=(value:unknown):value is string=>typeof value==='string'&&!!value&&value!=='.'&&value!=='..'&&path.basename(value)===value&&!/[\\/]/.test(value);
  return plugins.flatMap((plugin:any)=>{
    if(plugin?.installed===false||plugin?.enabled!==true)return[];
    const name=plugin.name,marketplace=plugin.marketplaceName,version=plugin.version;
    const root=typeof plugin.installPath==='string'&&path.isAbsolute(plugin.installPath)?plugin.installPath:
      component(name)&&component(marketplace)&&component(version)?path.join(configHome,'plugins','cache',marketplace,name,version):undefined;
    if(!root)return[];
    try{
      const manifest=readJson<{name?:string;mcpServers?:unknown}>(path.join(root,'.codex-plugin','plugin.json'));
      if(typeof name!=='string'||manifest.name!==name)return[];
      const declarations:unknown[]=[];
      const load=(file:string)=>{try{const content=readJson<{mcpServers?:unknown}>(path.resolve(root,file));declarations.push(content.mcpServers??content);}catch{                        }};
      load('.mcp.json');
      if(typeof manifest.mcpServers==='string')load(manifest.mcpServers);
      else if(Array.isArray(manifest.mcpServers)){for(const value of manifest.mcpServers)if(typeof value==='string')load(value);}
      else if(manifest.mcpServers&&typeof manifest.mcpServers==='object')declarations.push(manifest.mcpServers);
      const expand=(value:string)=>value.replace(/\$\{(?:CODEX|CLAUDE)_PLUGIN_ROOT\}/g,root);
      return declarations.flatMap(mcpCommands).map(command=>({...command,command:expand(command.command),args:command.args?.map(expand),
        ...(command.cwd?{cwd:expand(command.cwd)}:{}),...(command.env?{env:Object.fromEntries(Object.entries(command.env).map(([key,value])=>[key,expand(value)]))}:{})}));
    }catch{return[];}
  });
}

                                           
export async function nativeMcpPath(native:ProcessIdentity):Promise<string|undefined>{
  if(process.platform!=='linux')return;
  let value:string|undefined;
  try{value=readFileSync('/proc/'+native.pid+'/environ','utf8').split('\0').find(entry=>entry.startsWith('PATH='))?.slice(5);}
  catch{return;}
  if(await ownedProcessState(native)!=='alive')throw unavailable();
  return value;
}

export function nxbridgeMcpCommands(home: string, host: 'claude' | 'codex', configHome: string): McpCommand[] {
  const marketplace = path.join(home, 'marketplace'), roots = installedCacheDirectories(configHome, host).filter(directory => cacheBelongsTo(directory, host, home));
  if (ownsMarketplace(marketplace, home)) roots.push(path.join(marketplace, 'plugins', host));
  return roots.flatMap(root => {
    try {
      const configured = readJson<{mcpServers?: Record<string,unknown>}>(path.join(root, '.mcp.json'));
      return mcpCommands(configured.mcpServers).flatMap(command => {
        const args = command.args?.map(arg => arg.replace(/\$\{(?:CLAUDE|CODEX)_PLUGIN_ROOT\}/g, root));
        return args?.[1] === 'mcp' && args[2] === '--host' && args[3] === host ? [{ ...command, args }] : [];
      });
    } catch { return []; }
  });
}

export async function nxbridgeRuntimeInfrastructure(home: string, candidate: ProcessIdentity): Promise<boolean> {
  const filename = path.join(home, 'run', `runtime-${candidate.pid}-${candidate.startedAt.replace(/[^\w-]/g, '_')}.json`);
  let record: {owner?:string;pid?:number;generation?:string;entry?:string};
  try { record = readJson<typeof record>(filename); }
  catch { return false; }
  if (record.owner !== managedMarker(home) || record.pid !== candidate.pid || record.generation !== candidate.startedAt || !record.entry) return false;
  const argv = await codexArguments(candidate);
  const index = argv.findIndex(arg => path.isAbsolute(arg) && (sameDirectory(arg, record.entry!)
    || path.basename(arg) === 'mcp-entry.mjs' && sameDirectory(path.dirname(arg), path.dirname(record.entry!))));
  return index > 0 && argv[index + 1] === 'mcp' && argv[index + 2] === '--host' && ['codex','claude'].includes(argv[index + 3] ?? '');
}

                                         
export async function configuredMcpInfrastructure(native: ProcessIdentity, commands: readonly McpCommand[], candidate: ProcessIdentity,context:McpCommandContext={}): Promise<boolean> {
  if (candidate.parentPid !== native.pid || !candidate.image || !commands.length) return false;
  const observed = process.platform==='win32'?await readWindowsProcessArguments(candidate):await codexArguments(candidate);
  if (!observed.length) return false;
  return commands.some(command=>matchesMcpCommand(candidate,observed,command,context));
}

                                               
export async function codexNativeHelperInfrastructure(native:ProcessIdentity,candidate:ProcessIdentity,readArguments=codexArguments):Promise<boolean>{
  const name=process.platform==='win32'?'codex-code-mode-host.exe':'codex-code-mode-host';
  if(candidate.parentPid!==native.pid||!native.image||!candidate.image||!generationOrdered(native,candidate))return false;
  let image:string,nativeImage:string;
  try{image=realpathSync.native(candidate.image);nativeImage=realpathSync.native(native.image);}catch{return false;}
  if((process.platform==='win32'?path.basename(image).toLowerCase():path.basename(image))!==name||!sameDirectory(path.dirname(image),path.dirname(nativeImage)))return false;
  const args=await readArguments(candidate);
  return args.length===3&&args[1]==='--listen'&&args[2]==='grpc+stdio://';
}

                                                      
export async function verifyMcpRoot(native:ProcessIdentity,root:ProcessIdentity,verify:(candidate:ProcessIdentity)=>Promise<boolean>,io={identity:processIdentity,state:ownedProcessState}):Promise<boolean>{
  try{
    const accepted=await verify(root);if(accepted||root.image)return accepted;
    const candidate=await io.identity(root.pid);
    if(generation(candidate)!==generation(root)||candidate.parentPid!==root.parentPid||candidate.parentPid!==native.pid)throw unavailable();
    return await verify(candidate);
  }catch(error){
                                              
    if(await io.state(root)==='dead')return false;
    throw error;
  }
}

                                                  
export function createMcpWorkload(native:ProcessIdentity,commands:readonly McpCommand[],context:McpCommandContext={},additionalRootProof?:(root:ProcessIdentity)=>Promise<boolean>){
  const proofs=new Map<string,Promise<boolean>>();
  const groups=new Map<string,McpGroupProof>();
  const alive=async(identities:ProcessIdentity[])=>{
    const unique=[...new Map(identities.map(identity=>[generation(identity),identity])).values()];
    if(process.platform==='darwin'){
      const current=new Set((await readMcpIdentities(unique.map(identity=>identity.pid))).map(generation));
      return unique.every(identity=>current.has(generation(identity)));
    }
    return(await Promise.all(unique.map(ownedProcessState))).every(state=>state==='alive');
  };
  const rootVerified=(root:ProcessIdentity)=>{
    const key=generation(root);let proof=proofs.get(key);
    if(!proof){proof=verifyMcpRoot(native,root,async candidate=>!!await additionalRootProof?.(candidate)||await configuredMcpInfrastructure(native,commands,candidate,context));proofs.set(key,proof);void proof.then(accepted=>{if(!accepted)proofs.delete(key);},()=>proofs.delete(key));}
    return proof;
  };
  let observed:RuntimeWorkloadScope['processes'],capture:Promise<void>|undefined;
  const prepareGroups=(scope:RuntimeWorkloadScope)=>{
    if(scope.processes!==observed){
      observed=scope.processes;
      capture=(async()=>{
        const roots=(scope.processes??[]).filter(candidate=>candidate.parentPid===native.pid&&!scope.containerMembers.some(member=>generation(member)===generation(candidate)));
        const accepted=await Promise.all(roots.map(async root=>await rootVerified(root)?root:undefined));
        for(const proof of await captureMcpGroups(native,accepted.filter((root):root is ProcessIdentity=>!!root),[...groups.values()]))groups.set(generation(proof.root),proof);
      })();
    }
    return capture;
  };
  const ancestry=(candidate:ProcessIdentity,scope:RuntimeWorkloadScope):ProcessIdentity[]=>{
    const members=new Map(scope.processes!.map(member=>[member.pid,member])),chain:ProcessIdentity[]=[];
    let current=members.get(candidate.pid);
    if(!current||generation(current)!==generation(candidate))return[];
    while(current&&!chain.some(member=>member.pid===current!.pid)){
      chain.push(current);if(generation(current)===generation(native))break;
      const parent=members.get(current.parentPid);if(parent&&!generationOrdered(parent,current))return[];current=parent;
    }
    return chain;
  };
  const infrastructure=async(candidate:ProcessIdentity,scope:RuntimeWorkloadScope):Promise<boolean>=>{
    if(!scope.inContainer){
      if(process.platform==='win32')return false;
      const chain=scope.processes?ancestry(candidate,scope):await processAncestors(candidate.pid,32),index=chain.findIndex(parent=>generation(parent)===generation(native));
      if(!chain[0]||generation(chain[0])!==generation(candidate)||index<=0)return false;
      const root=chain[index-1]!;
                                               
      if(scope.containerMembers.some(member=>generation(member)===generation(root))||!await rootVerified(root))return false;
      if(scope.processes)await prepareGroups(scope);
      const key=generation(root);let proof=groups.get(key);
      if(!proof||!proof.members.some(member=>generation(member)===generation(candidate))){[proof]=await captureMcpGroups(native,[root],[...groups.values()]);groups.set(key,proof!);}
      if(!proof)return false;
      return proof.members.some(member=>generation(member)===generation(candidate))&&await alive([root,candidate]);
    }
    const members=new Map(scope.containerMembers.map(member=>[member.pid,member])),chain:ProcessIdentity[]=[];
    let current=candidate;
    while(current.parentPid!==native.pid){
      if(chain.some(member=>member.pid===current.pid))return false;
      chain.push(current);
      const parent=members.get(current.parentPid);if(!parent||!generationOrdered(parent,current))return false;
      current=parent;
    }
    if(!generationOrdered(native,current))return false;
    chain.push(current);
    if(!await rootVerified(current))return false;
    return alive(chain);
  };
  return{infrastructure,recheck:async()=>{
    for(const proof of await recheckMcpGroups([...groups.values()]))groups.set(generation(proof.root),proof);
  },cleanup:()=>cleanupMcpGroups([...groups.values()])};
}

function generationOrdered(parent:ProcessIdentity,child:ProcessIdentity):boolean{
  return /^\d+$/.test(parent.startedAt)&&/^\d+$/.test(child.startedAt)?BigInt(child.startedAt)>=BigInt(parent.startedAt):
    Date.parse(child.startedAt+' UTC')>=Date.parse(parent.startedAt+' UTC');
}
