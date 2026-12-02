import type {Peer} from '../../types.js';
import type {CodexRuntimeRoute} from './codex-lineage.js';
export interface CodexOpenRestart {peer_id:string;pair_id:string;session_id:string;runtime:CodexRuntimeRoute}
export function codexOpenRestartEligible(peer:Pick<Peer,'state'|'pauseReason'>):boolean{
  return peer.state==='ready'||peer.state==='paused'&&peer.pauseReason==='interrupted';
}
