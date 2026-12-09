import {imageScopeOf,parseImageScope,type ImageReceiverEvidence} from '../../media/read-grant.js';
import type {Peer} from '../../types.js';

type RejectedImageScope = {scopeRevision: string; rejectedAt: number; status: number};
export type ImageReceiverPauses = {sessionId: string; rejected: RejectedImageScope[]};
export const imagePauseKey=(peer:Peer)=>'roomImageRejections:'+peer.id;

export function imageRejections(peer:Peer,state:ImageReceiverPauses|undefined):RejectedImageScope[]{
  return state&&state.sessionId===peer.sessionId?state.rejected:[];
}


export function imageWakePaused(rejected:readonly RejectedImageScope[],evidence:ImageReceiverEvidence):boolean{
  const [session,generation,,model,provider]=imageScopeOf(evidence);
  return rejected.some(({scopeRevision})=>{
    const previous=parseImageScope(scopeRevision);
    return previous?.[0]===session&&previous[1]===generation&&previous[3]===model&&previous[4]===provider;
  });
}
