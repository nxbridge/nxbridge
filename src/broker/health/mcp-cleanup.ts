import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {ownedProcessState} from '../../process/process-stop.js';
import {isDeepStrictEqual} from 'node:util';

export interface McpCleanupProcess {pid:number;procStart:string;image?:string}
export interface McpCleanupRecord {version:1;sessionId:string;at:number;survivors:McpCleanupProcess[]}
const key=(peer:Pick<Peer,'id'>)=>'codexMcpCleanup:'+peer.id;

                                       
function save(store:Store,peer:Pick<Peer,'id'|'sessionId'>,survivors:McpCleanupProcess[]):void{
  store.setSetting(key(peer),survivors.length?{version:1,sessionId:peer.sessionId!,at:Date.now(),survivors}:null);
}

export function recordMcpCleanup(store:Store,peer:Pick<Peer,'id'|'sessionId'>,survivors:McpCleanupProcess[]):void{
  const previous=readMcpCleanup(store,peer)?.survivors??[];
  save(store,peer,[...new Map([...previous,...survivors].map(process=>[process.pid+':'+process.procStart,process])).values()]);
}

export function readMcpCleanup(store:Store,peer:Pick<Peer,'id'|'sessionId'>):McpCleanupRecord|undefined{
  const record=store.setting<McpCleanupRecord>(key(peer));
  return record?.version===1&&record.sessionId===peer.sessionId?record:undefined;
}

export async function refreshMcpCleanup(store:Store,peer:Pick<Peer,'id'|'sessionId'>,signal?:AbortSignal):Promise<boolean>{
  const before=readMcpCleanup(store,peer);if(!before)return false;
  const states=await Promise.all(before.survivors.map(process=>ownedProcessState({pid:process.pid,startedAt:process.procStart})));
  if(signal?.aborted)return false;
                                    
  const current=readMcpCleanup(store,peer);if(!isDeepStrictEqual(current,before))return false;
  const currentPeer=store.getPeer(peer.id);
  if(!currentPeer||currentPeer.sessionId!==before.sessionId){save(store,peer,[]);return true;}
  const survivors=before.survivors.filter((_process,index)=>states[index]!=='dead');
  if(survivors.length===before.survivors.length)return false;
  save(store,peer,survivors);return true;
}
