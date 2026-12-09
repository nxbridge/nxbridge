import type { ManagedRuntime, RuntimeRecord } from '../../hosts/managed-runtimes.js';
import { pendingManagedRuntimeEvidence } from '../../hosts/managed-runtimes.js';
import type { ProcessState } from '../../process/process-stop.js';
import { sameDirectory } from '../../shared/files.js';
import type { Endpoint, Peer } from '../../types.js';

const nativeEndpoint=(endpoint:Endpoint)=>endpoint.native??endpoint;

export function referencesCodexDuplicate(endpoint:Endpoint,runtime:ManagedRuntime):boolean{
  const native=nativeEndpoint(endpoint);
  return !!(endpoint.active||endpoint.pendingContext)&&(endpoint.runtimeId===runtime.id||endpoint.address===runtime.endpoint||
    native.pid===runtime.pid&&native.procStart===runtime.procStart);
}


export function boundCodexRuntime(peer:Peer,endpoints:readonly Endpoint[],records:readonly RuntimeRecord[]):{endpoint:Endpoint;keeper:ManagedRuntime}|undefined{
  if(peer.host!=='codex'||peer.owner!=='nxbridge'||!peer.sessionId||!['root','fork'].includes(peer.kind))return;
  const active=endpoints.filter(endpoint=>endpoint.peerId===peer.id&&endpoint.active&&endpoint.mode==='app-server');
  const [endpoint]=active;
  if(active.length!==1||!endpoint||endpoint.daemon||endpoint.pendingContext||endpoint.processKind==='foreground'||endpoint.nativeSession?.interactive)return;
  const native=nativeEndpoint(endpoint);
  if(!endpoint.runtimeId||!native.pid||!native.procStart)return;
  const keeper=records.find(({value})=>value.id===endpoint.runtimeId)?.value;
  if(!keeper||keeper.kind!=='owned'||keeper.state!=='ready'||keeper.peerId!==peer.id||keeper.sessionId&&keeper.sessionId!==peer.sessionId
    ||keeper.endpoint!==endpoint.address||keeper.pid!==native.pid||keeper.procStart!==native.procStart||
    endpoint.configHome&&(!keeper.configHome||!sameDirectory(keeper.configHome,endpoint.configHome))||
    records.some(({value})=>value.id!==keeper.id&&!value.nativeExited&&value.endpoint===keeper.endpoint))return;
  return{endpoint,keeper};
}

export function planDuplicateCodexRetirement(peer:Peer,endpoints:readonly Endpoint[],records:readonly RuntimeRecord[],states:ReadonlyMap<string,ProcessState>):
  {endpoint:Endpoint;keeper:ManagedRuntime;duplicates:ManagedRuntime[]}|undefined{
  const bound=boundCodexRuntime(peer,endpoints,records);
  if(!bound||!bound.keeper.configHome||bound.keeper.sessionId!==peer.sessionId||states.get(bound.keeper.id)!=='alive')return;
  const {endpoint,keeper}=bound;
  const matchesSession=(runtime:ManagedRuntime)=>runtime.kind==='owned'&&runtime.state==='ready'&&runtime.peerId===peer.id&&runtime.sessionId===peer.sessionId&&
    !!runtime.pid&&!!runtime.procStart&&!!runtime.configHome&&states.get(runtime.id)==='alive';
  const duplicates=records.map(({value})=>value).filter(runtime=>runtime.id!==keeper.id&&matchesSession(runtime)&&runtime.dedicated&&runtime.endpoint!==keeper.endpoint&&
    runtime.pid!==keeper.pid&&sameDirectory(runtime.configHome!,keeper.configHome!)&&!pendingManagedRuntimeEvidence(runtime)&&
    !Object.keys(runtime.childControlChecks?.pending??{}).length&&!endpoints.some(route=>referencesCodexDuplicate(route,runtime)));
  if(duplicates.length)return{endpoint,keeper,duplicates};
}
