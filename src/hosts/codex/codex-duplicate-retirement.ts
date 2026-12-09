import { currentUnixSocketProof, linuxLoopbackListenerInode, linuxOwnsOnlyLoopbackConnection, linuxUnixListenerInode, proveUnixCodexSocket } from '../../ipc/unix-socket.js';
import type { RpcClient } from '../../ipc/rpc.js';
import { isCurrentLinuxBoot, ownedContainerComplete, ownedProcesses, ownedRecordPredatesBoot } from '../../process/owned-processes.js';
import { assertRuntimeWorkloadIdle, codexNativeHelperInfrastructure, createMcpWorkload, mcpCommands, nxbridgeMcpCommands, nxbridgeRuntimeInfrastructure, ownedWindowsConsoleInfrastructure } from '../../process/runtime-workload.js';
import { BridgeError } from '../../shared/errors.js';
import { sameDirectory } from '../../shared/files.js';
import { managedRuntimeNativeState, pendingManagedRuntimeEvidence, runtimeFor, type ManagedRuntime } from '../managed-runtimes.js';
import { codexEvidenceTimeout, readCodexThread } from './codex-evidence.js';
import { verifyCodexNativeGeneration, verifyDedicatedCodexArguments } from './codex-isolation.js';
import { codexRecycleRuntimeGeneration, stopCodexRecycleOld } from './codex-recycle.js';
import { codexMcpCommandContext } from './codex-restart.js';
import { assertCodexWorkIdle, assertNoPendingCodexWork, durable, loadedCodexThreads } from './codex-runtime-work.js';
import { sessionFile } from './codex-session-profile.js';

interface DuplicateRetirement {
  home:string;
  cwd:string;
  keeper:ManagedRuntime;
  duplicate:ManagedRuntime;
  guard:()=>void;
  connect:(endpoint:string,signal:AbortSignal)=>Promise<{rpc:RpcClient;clientPort?:number}>;
}

const unverified=()=>new BridgeError('runtime_duplicate_unverified','重复后台缺少完整的进程归属或原会话证据，已保留后台。');
const inUse=()=>new BridgeError('runtime_duplicate_in_use','重复后台仍有加载的会话或未核验的工作，已保留后台。');
const endpointUnverified=()=>new BridgeError('runtime_duplicate_endpoint_unverified','无法把核验连接绑定到该后台原生代次，已保留重复后台。');

export function supportsDuplicateCodexStop(runtime:ManagedRuntime,platform=process.platform):boolean{
  return platform==='linux'&&runtime.authenticatedLoopback===true&&/^ws:\/\/127\.0\.0\.1:\d+$/.test(runtime.endpoint);
}

export function supportsDuplicateCodexKeeper(runtime:ManagedRuntime,platform=process.platform):boolean{
  return supportsDuplicateCodexStop(runtime,platform)||platform==='linux'&&runtime.endpoint.startsWith('unix://');
}

async function pinListener(home:string,runtime:ManagedRuntime){
  if(!supportsDuplicateCodexKeeper(runtime))throw endpointUnverified();
  const native=await verifyCodexNativeGeneration(runtime,home);
  await verifyDedicatedCodexArguments(runtime.endpoint,native);
  const unix=runtime.endpoint.startsWith('unix://')?await proveUnixCodexSocket(runtime.endpoint.slice(7),native):undefined;
  const listener=()=>unix?currentUnixSocketProof(unix)?linuxUnixListenerInode(unix.resolved,native.pid):undefined:linuxLoopbackListenerInode(runtime.endpoint,native.pid);
  const inode=listener();if(!inode)throw endpointUnverified();
  return{native,check:()=>{if(listener()!==inode)throw endpointUnverified();}};
}

export async function assertIdleDuplicateCodexThread(rpc:RpcClient,configHome:string,sessionId:string,deadline:number):Promise<void>{
  if((await loadedCodexThreads(rpc,deadline)).size)throw inUse();
  const thread=await readCodexThread(rpc,sessionId,{deadline,requireSummary:true});
  if(thread.status?.type!=='notLoaded')throw inUse();
  assertCodexWorkIdle(thread,true);
  const file=sessionFile(configHome,sessionId);
  if(!file||!thread.path||!sameDirectory(file,thread.path))throw unverified();
  await durable(thread,deadline);
  await assertNoPendingCodexWork(rpc,sessionId,{allowUnloaded:true,deadline});
}


export async function retireIdleCodexDuplicate({home,cwd,keeper,duplicate,guard,connect}:DuplicateRetirement):Promise<void>{
  if(keeper.id===duplicate.id||keeper.endpoint===duplicate.endpoint||!keeper.pid||!keeper.procStart||!duplicate.pid||!duplicate.procStart||keeper.pid===duplicate.pid
    ||!keeper.peerId||keeper.peerId!==duplicate.peerId||!keeper.sessionId||keeper.sessionId!==duplicate.sessionId
    ||!keeper.configHome||!duplicate.configHome||!sameDirectory(keeper.configHome,duplicate.configHome)
    ||keeper.kind!=='owned'||keeper.state!=='ready'||duplicate.kind!=='owned'||duplicate.state!=='ready'||!duplicate.dedicated
    ||pendingManagedRuntimeEvidence(duplicate)||Object.keys(duplicate.childControlChecks?.pending??{}).length)throw unverified();
  guard();
  const sessionId=keeper.sessionId,configHome=duplicate.configHome,observationMs=15000,deadline=performance.now()+observationMs;
  const receipts=()=>{
    const {records,notes}=ownedProcesses(home);
    const scope=records.filter(record=>record.proof.launchId===duplicate.id||record.identity.pid===duplicate.pid&&record.identity.startedAt===duplicate.procStart||
      record.native&&record.native.pid===duplicate.pid&&record.native.startedAt===duplicate.procStart);
    const containers=scope.filter(record=>record.windowsJob||record.posixGroup),[container]=containers;
    if(notes.length||scope.some(record=>record.proof.kind!=='spawn'||record.proof.launchId!==duplicate.id||record.releasedToUser||ownedRecordPredatesBoot(record))
      ||containers.length!==1||!container||container.role!=='codex-runtime'||container.peerId!==duplicate.peerId
      ||!container.configHome||!sameDirectory(container.configHome,configHome)||ownedContainerComplete(container)
      ||!container.native||container.native.pid!==duplicate.pid||container.native.startedAt!==duplicate.procStart
      ||!(process.platform==='win32'?container.windowsJob&&container.windowsHolder:container.posixGroup&&container.posixControl)
      ||process.platform==='linux'&&!isCurrentLinuxBoot(container.bootId)&&!isCurrentLinuxBoot(duplicate.bootId)
      ||container.identity.pid===keeper.pid||container.windowsHolder?.pid===keeper.pid)throw unverified();
    if(records.some(record=>record.proof.launchId!==duplicate.id&&(record.windowsJob&&record.windowsJob===container.windowsJob||
      record.posixGroup&&container.posixGroup&&record.identity.pid===container.identity.pid&&record.identity.startedAt===container.identity.startedAt)))throw unverified();
    return scope;
  };
  const snapshot=(runtime:ManagedRuntime)=>JSON.stringify(runtime);
  const savedKeeper=snapshot(keeper),savedDuplicate=snapshot(duplicate),owners=receipts(),savedOwners=JSON.stringify(owners);
  const current=()=>{
    guard();
    if(JSON.stringify(runtimeFor(home,{id:keeper.id})?.value)!==savedKeeper||JSON.stringify(runtimeFor(home,{id:duplicate.id})?.value)!==savedDuplicate
      ||runtimeFor(home,{endpoint:duplicate.endpoint})?.value.id!==duplicate.id||JSON.stringify(receipts())!==savedOwners)throw unverified();
  };
  current();
  if(!supportsDuplicateCodexStop(duplicate))throw endpointUnverified();
  if((await Promise.all([keeper,duplicate].map(runtime=>managedRuntimeNativeState(home,runtime)))).some(state=>state!=='alive'))throw unverified();
  const [keptListener,target]=await Promise.all([pinListener(home,keeper),pinListener(home,duplicate)]),native=target.native;
  const listeners=()=>{keptListener.check();target.check();};
  current();
  listeners();
  const {rpc,clientPort}=await connect(duplicate.endpoint,AbortSignal.timeout(codexEvidenceTimeout(deadline,observationMs)));
  try{
    const connection=()=>{
      listeners();
      if(rpc.closed||!clientPort||!linuxOwnsOnlyLoopbackConnection(duplicate.endpoint,native.pid,clientPort))throw endpointUnverified();
    };
    const inspect=()=>assertIdleDuplicateCodexThread(rpc,configHome,sessionId,deadline);
    connection();
    await inspect();
    const {config}=await rpc.request('config/read',{cwd},{timeout:codexEvidenceTimeout(deadline,3000)});
    const context=await codexMcpCommandContext(home,duplicate,native,cwd);
    const mcp=createMcpWorkload(native,[...mcpCommands(config?.mcp_servers),...nxbridgeMcpCommands(home,'codex',configHome)],context,
      async candidate=>await codexNativeHelperInfrastructure(native,candidate)||await nxbridgeRuntimeInfrastructure(home,candidate));
    const prepareSignal=async()=>{
      current();connection();
      await assertRuntimeWorkloadIdle({native,owners,infrastructure:async(candidate,scope)=>scope.inContainer&&
        (ownedWindowsConsoleInfrastructure(candidate,scope)||await mcp.infrastructure(candidate,scope))});
      await inspect();
      const [kept,candidate]=await Promise.all([verifyCodexNativeGeneration(keeper,home),verifyCodexNativeGeneration(duplicate,home)]);
      if(kept.image!==keptListener.native.image||candidate.image!==native.image)throw unverified();
      if((await loadedCodexThreads(rpc,deadline)).size)throw inUse();
      connection();
    };
    const remaining=codexEvidenceTimeout(deadline,observationMs);
    await stopCodexRecycleOld(home,codexRecycleRuntimeGeneration(duplicate),Date.now()+remaining,()=>{current();connection();},false,prepareSignal);
  }finally{await rpc.close();}
}
