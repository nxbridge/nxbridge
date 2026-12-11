import type {ProfileSources} from '../profiles/frozen-profile.js';
import type {ProviderPause} from '../health/provider-pause.js';
export {providerPauseWaiting,type ProviderPause} from '../health/provider-pause.js';

export interface AgyTurnFailure {
  code:string;
  httpStatus?:number;
  model?:string;
  profileSource?:ProfileSources['model'];
  partial:boolean;
  phase?:'open'|'turn';
  at:number;
  retryAfterMs?:number;
  turnId?:string;
}

const TRANSIENT_DELAYS=[60000,300000,900000] as const;
export function providerPauseFor(failure:AgyTurnFailure,fingerprint:string,previous?:ProviderPause):ProviderPause|undefined{
  const {code,httpStatus,partial,at}=failure;
  let kind:ProviderPause['kind'];
  if(code==='agy_model_not_found')kind='model_unavailable';
  else if(code==='agy_login_required')kind='auth_required';
  else if(code==='agy_spend_cap')kind='spend_cap';
  else if(code==='agy_quota')kind='quota';
  else if(code==='agy_turn_no_output'||code==='agy_session_not_found_after_reconfig')kind='unconfirmed';
  else if(code==='agy_provider_error'||code==='agy_permission_denied'||code==='agy_unavailable')kind='provider_error';
  else return;
  const attempts=previous?.configFingerprint===fingerprint?previous.attempts+1:1;
  const timed=!partial&&kind!=='model_unavailable'&&kind!=='unconfirmed'&&
    code!=='agy_permission_denied';

  const delay=timed?(kind==='auth_required'?TRANSIENT_DELAYS[Math.min(attempts-1,2)]:
    kind==='spend_cap'?(failure.phase==='open'?900000:undefined):
    kind==='quota'?(failure.retryAfterMs===undefined?120000:failure.retryAfterMs+
      Math.max(2000,Math.min(15000,failure.retryAfterMs*0.1))):
    httpStatus===404?(attempts===1?60000:undefined):TRANSIENT_DELAYS[attempts-1]):undefined;
  return{version:1,scope:'member',kind,attempts,...(delay!==undefined?{resumeAt:at+delay}:{}),
    configFingerprint:fingerprint,observedAt:at,failureTurnId:failure.turnId,model:failure.model};
}
